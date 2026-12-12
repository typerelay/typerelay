import { SignupNotification } from '../model/index.js';

export class SignupNotifications {
	static unknownOutcome = 'Final delivery attempt expired. Delivery outcome unknown.';
	static maxAttempts = 10;
	static retryDelay = 5 * 60000;
	static messageId(account) { return `<typerelay-signup-${String(account).replace(/[^a-zA-Z0-9._-]/g, '-')}@typerelay.com>`; }
	static date(value = new Date()) {
		const date = new Date(value);
		const months = ['Jan.', 'Feb.', 'Mar.', 'Apr.', 'May', 'Jun.', 'Jul.', 'Aug.', 'Sep.', 'Oct.', 'Nov.', 'Dec.'];
		const day = date.getDate();
		const suffix = day % 100 >= 11 && day % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[day % 10] || 'th');
		return `${months[date.getMonth()]} ${day}${suffix} ${date.getFullYear()}`;
	}
	static async create(user, account, session) {
		const [notification] = await SignupNotification.create([{ account: account._id, user: user._id, email: user.email, name: user.name || '', message_id: SignupNotifications.messageId(account._id) }], { session });
		return notification;
	}
	static message(notification) {
		const date = SignupNotifications.date(notification.createdAt);
		return { to: 'hi@typerelay.com', replyTo: notification.email, messageId: notification.message_id, subject: `Type Relay signup: ${notification.email} - Date ${date}`, text: ['New Type Relay signup', `Name: ${notification.name || 'Not provided'}`, `Email: ${notification.email}`, `Account ID: ${notification.account}`, `Date: ${date}`].join('\n') };
	}
	static async deliver(id, sendMail, now = new Date()) {
		const notification = await SignupNotification.findOneAndUpdate({ _id: id, status: 'pending', attempts: { $lt: SignupNotifications.maxAttempts }, $or: [{ next_attempt_at: null }, { next_attempt_at: { $lte: now } }] }, { $inc: { attempts: 1 }, $set: { last_attempt_at: now, next_attempt_at: new Date(+now + SignupNotifications.retryDelay), last_error: '', failed_at: null } }, { returnDocument: 'after' }).lean();
		if (!notification) return null;
		const claim = { _id: notification._id, attempts: notification.attempts, $or: [{ status: 'pending' }, { status: 'failed', last_error: SignupNotifications.unknownOutcome }] };
		try {
			await sendMail(SignupNotifications.message(notification));
		} catch (error) {
			const failed = notification.attempts >= SignupNotifications.maxAttempts;
			await SignupNotification.updateOne(claim, { $set: { status: failed ? 'failed' : 'pending', failed_at: failed ? new Date() : null, ...(failed && { next_attempt_at: null }), last_error: String(error.message || error).slice(0, 500) } });
			throw error;
		}
		const sentAt = new Date();
		// Any confirmed delivery of this immutable message settles even a newer failed attempt.
		const result = await SignupNotification.updateOne({ _id: notification._id, message_id: notification.message_id, status: { $ne: 'sent' } }, { $set: { status: 'sent', sent_at: sentAt, next_attempt_at: null, failed_at: null, last_error: '' } });
		return result.matchedCount ? { status: 'sent', sent_at: sentAt } : null;
	}
	static async reconcile(sendMail, fixedTime) {
		const now = fixedTime ?? new Date();
		const exhausted = await SignupNotification.updateMany({ status: 'pending', attempts: { $gte: SignupNotifications.maxAttempts }, next_attempt_at: { $lte: now } }, { $set: { status: 'failed', failed_at: now, next_attempt_at: null, last_error: SignupNotifications.unknownOutcome } });
		const records = await SignupNotification.find({ status: 'pending', attempts: { $lt: SignupNotifications.maxAttempts }, $or: [{ next_attempt_at: null }, { next_attempt_at: { $lte: now } }] }).select('_id').limit(25).lean();
		let sent = 0; let retrying = 0; let failed = exhausted.modifiedCount;
		for (const record of records) {
			try { if (await SignupNotifications.deliver(record._id, sendMail, fixedTime)) sent++; }
			catch { const current = await SignupNotification.findById(record._id).select('status').lean(); if (current?.status === 'failed') failed++; else retrying++; }
		}
		return { checked: records.length + exhausted.modifiedCount, sent, retrying, failed };
	}
}

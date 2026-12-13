import { Libraries } from './libraries.js';
import { createHmac, randomUUID } from 'node:crypto';
import { AdminSettings } from './admin_settings.js';
import { AccountAccess } from './account_access.js';
import { Member, Group, User, Ticket, Account, Device, Integration, IntegrationToken, Library } from '../model/index.js';
import { Support } from './support.js';
import { Auth } from './auth.js';
import { Billing } from './billing.js';
import { Security } from './security.js';

export class Team {
	static get invitationFields() { return { email: 1, expires: 1, delivery_unconfirmed: { $not: [Billing.invitationReserved] } }; }
	static profileFields = 'name email avatar_style last_login';
	static async list(ctx) {
		const members = await Member.find({ account: ctx.account }).lean();
		const users = await User.find({ _id: { $in: members.map(member => member.user) } }).select(Team.profileFields).lean();
		const profiles = new Map(users.map(user => [String(user._id), user]));
		return { invitations: Support.admin(ctx) ? await Ticket.find({ account: ctx.account, kind: 'invite', expires: { $gt: new Date() } }).select(Team.invitationFields).lean() : [], members: members.map(member => ({ ...member, profile: profiles.get(String(member.user)) })), groups: (await Group.find({ account: ctx.account }).lean()).map(group => ({ revision: 0, ...group })) };
	}
	static async adminWrite(ctx, action) {
		return AccountAccess.write(ctx.account, async session => {
			const actor = await Support.context(ctx.user, ctx.account, session);
			Support.assert(Support.admin(actor), 'Admin required', 403);
			return action(session);
		});
	}
	static async invite(ctx, email) {
		Support.assert(Support.admin(ctx), 'Admin required', 403);
		await Security.assertConfirmed(ctx.user, 'adding team members');
		email = Support.text(email, 254).toLowerCase();
		Support.assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 'Invalid email');
		const { token, invitation, claim } = await Team.adminWrite(ctx, async session => {
			const user = await Support.transactionRead(User.findOne({ email }).select('_id').lean(), session);
			Support.assert(!user || !await Support.transactionRead(Member.exists({ account: ctx.account, user: user._id }), session), 'User is already a member of this account', 409);
			const filter = { account: ctx.account, kind: 'invite', email };
			const now = new Date();
			const active = await Support.transactionRead(Ticket.find({ ...filter, expires: { $gt: now } }).sort({ _id: -1 }).select('hash data expires').lean(), session);
			const invitation = active[0]?._id || new Ticket()._id;
			// Concurrent resends deliver the same link while the reservation is active.
			const token = createHmac('sha256', process.env.JWT_SECRET).update('team-invite:' + invitation).digest('base64url');
			await Ticket.deleteMany({ ...filter, _id: { $ne: invitation } }, { session });
			const hash = Support.hash(token);
			// Keep every unexpired legacy link on the one revocable seat reservation.
			const previous = active.flatMap(ticket => [{ hash: ticket.hash, expires: ticket.expires }, ...(ticket.data?.previous_links || [])]).filter(link => link.hash !== hash && link.expires > now);
			const data = { previous_links: previous };
			const claim = active.every(ticket => ticket.data?.pending_sends != null) && randomUUID();
			if (claim) {
				const sends = active[0]?.data?.pending_sends;
				data.pending_sends = Array.isArray(sends) ? sends.filter(send => send.until > now) : [];
				data.pending_sends.push({ id: claim, until: new Date(+now + Billing.sendTimeout) });
			}
			const fields = { ...filter, hash, data, expires: new Date(+now + Billing.inviteLifetime) };
			await Ticket.updateOne({ _id: invitation }, { $set: fields }, { session, upsert: true });
			await Billing.assertSeatCapacity(ctx, 0, session);
			return { token, invitation, claim };
		});
		try {
			const [inviter, account] = await Promise.all([User.findById(ctx.user).select('name').lean(), Account.findById(ctx.account).select('name').lean()]);
			await AdminSettings.send('invite', email, { url: Auth.origin + '/?invite=' + token, inviterName: inviter?.name || 'Your team', tenantName: account?.name || 'your team' });
		} catch (error) {
			// Release only this attempt. Another resend may still be delivering the same link.
			if (claim) await Ticket.updateOne({ _id: invitation, 'data.pending_sends.id': claim }, { $pull: { 'data.pending_sends': { id: claim } } });
			throw error;
		}
		// A late acknowledgment cannot reclaim a seat that another invitation may now hold.
		if (claim) await Ticket.updateOne({ _id: invitation, 'data.pending_sends': { $elemMatch: { id: claim, until: { $gt: new Date() } } } }, { $unset: { 'data.pending_sends': '' } });
		return { invited: email, invitation: String(invitation) };
	}
	static async add(ctx, body) {
		Support.assert(Support.admin(ctx), 'Admin required', 403);
		Billing.assertTeam(ctx);
		Support.assert(typeof body.send_welcome_email === 'boolean', 'Choose whether to send an email');
		await Security.assertConfirmed(ctx.user, 'adding team members');
		const email = Security.email(body.email);
		const result = await Team.adminWrite(ctx, async session => {
			const filter = { account: ctx.account, kind: 'invite', email };
			const revoked = await Support.transactionRead(Ticket.find(filter).select('_id').lean(), session);
			if (revoked.length) await Ticket.deleteMany(filter, { session });
			await Billing.assertSeatCapacity(ctx, 1, session);
			let user = await User.findOneAndUpdate({ email, 'deletion.requested_at': null }, { $inc: { activity_sequence: 1 } }, { session, returnDocument: 'after' }).select(Team.profileFields).lean();
			Support.assert(user || !await User.exists({ email }).session(session).read('primary'), 'Account deletion requested', 409);
			Support.assert(!user || !await Member.exists({ account: ctx.account, user: user._id }).session(session).read('primary'), 'User is already a member of this account', 409);
			let temporaryPassword;
			if (!user) {
				const name = Support.text(body.name);
				const password = await Security.password(body.password || '');
				temporaryPassword = password.password;
				const [created] = await User.create([{ email, name, password: password.hash }], { session });
				user = { _id: created._id, email: created.email, name: created.name };
			}
			const [member] = await Member.create([{ account: ctx.account, user: user._id, role: 'member' }], { session });
			await Support.change(ctx.account, null, 'membership', session);
			return { revoked_invitations: revoked.map(ticket => String(ticket._id)), member: { ...member.toObject(), profile: user }, created_user: Boolean(temporaryPassword), temporary_password: temporaryPassword };
		});
		if (body.send_welcome_email) {
			try {
				const account = await Account.findById(ctx.account).select('name').lean();
				await AdminSettings.send('team-member-added', result.member.profile.email, { url: Auth.origin + '/login', name: result.member.profile.name, tenantName: account?.name || 'your team' });
			} catch (error) {
				console.error(`Team member email failed: ${error.message}`);
				result.welcome_email_failed = true;
			}
		}
		return result;
	}
	// A user removed from their only team has no current account for a library operation receipt.
	static async join(user, { token, operation_id }, session) {
		Support.assert(typeof operation_id === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(operation_id), 'Stable operation ID required');
		const hash = Support.hash('team-accept:' + user + ':' + operation_id);
		const fingerprint = Support.hash(Support.text(token, 256));
		const receipt = await Support.transactionRead(Ticket.findOne({ hash, kind: 'invite-accepted', expires: { $gt: new Date() } }).lean(), session);
		if (receipt) {
			Support.assert(receipt.data.fingerprint === fingerprint, 'Operation ID already used with different content', 409);
			Support.assert(await Support.transactionRead(Member.exists({ user, account: receipt.account }), session), 'Account access denied', 403);
			return { account: String(receipt.account) };
		}
		const result = await Team.accept({ user }, token, session);
		await Ticket.create([{ hash, kind: 'invite-accepted', account: result.account, data: { fingerprint }, expires: new Date(Date.now() + 7 * 86400000) }], { session });
		return result;
	}
	static async accept(ctx, token, session) {
		const user = await User.findById(ctx.user).session(session).read('primary').lean();
		Support.assert(user && !user.deletion?.requested_at, 'Account deletion requested', 409);
		const ticket = await Ticket.findOneAndDelete(Auth.invitationFilter(user.email, token), { session }).lean();
		Support.assert(ticket, 'Invitation invalid, expired, or for another email');
		const account = await Account.findById(ticket.account).session(session).read('primary').lean();
		AccountAccess.assert(account);
		await User.updateOne({ _id: ctx.user }, { $inc: { activity_sequence: 1 } }, { session });
		await Billing.assertSeatCapacity({ account: String(ticket.account), entitlements: Billing.entitlements(account) }, 1, session);
		await Member.updateOne({ account: ticket.account, user: ctx.user }, { $setOnInsert: { role: 'member' } }, { upsert: true, session });
		await Support.change(ticket.account, null, 'membership', session);
		return { account: String(ticket.account) };
	}
	// Group membership and admin grants can change readers without changing the library's grant lists.
	static async changeAudience(account, groups, session) {
		if (groups && !groups.length) return;
		await Library.updateMany({ account, shared: true, state: { $ne: 'purged' }, ...(groups && { groups: { $in: groups } }) }, { $inc: { audience_version: 1, revision: 1 } }, { session });
	}
	static async member(ctx, id, body, session) {
		const target = await Member.findOne({ _id: Support.id(id), account: ctx.account }).session(session).read('primary').lean();
		Support.assert(target && target.role !== 'owner' && Support.admin(ctx) && (ctx.role === 'owner' || (target.role === 'member' && !body.role)), 'Cannot change this member', 403);
		let removed;
		if (body.role) {
			Billing.assertTeam(ctx);
			Support.assert(['admin', 'member'].includes(body.role) && ctx.role === 'owner', 'Only owners appoint admins', 403);
			await Member.updateOne({ _id: target._id }, { $set: { role: body.role } }, { session });
			if (target.role !== body.role && body.role === 'admin') await Libraries.checkReaders(ctx, session, null, { users: [String(target.user)], role: target.role });
			if (target.role !== body.role) await Team.changeAudience(ctx.account, null, session);
		} else {
			await Member.deleteOne({ _id: target._id }, { session });
			const membership = { account: ctx.account, users: target.user };
			const groups = await Support.transactionRead(Group.find(membership).select('revision').lean(), session);
			removed = { user: target.user, groups: groups.map(group => ({ id: group._id, revision: (group.revision || 0) + 1 })) };
			await Group.updateMany(membership, { $pull: { users: target.user }, $inc: { revision: 1 } }, { session });
			await Library.updateMany({ account: ctx.account, members: target.user }, { $pull: { members: target.user }, $inc: { revision: 1 } }, { session });
			await Team.changeAudience(ctx.account, target.role === 'admin' ? null : groups.map(group => group._id), session);
			await Device.updateMany({ account: ctx.account, user: target.user }, { $set: { revoked: true } }, { session });
			const grants = await Integration.find({ account: ctx.account, user: target.user, revoked: false }).select('_id').session(session).read('primary').lean();
			await Integration.updateMany({ _id: { $in: grants.map(grant => grant._id) } }, { $set: { revoked: true } }, { session }); await IntegrationToken.deleteMany({ grant: { $in: grants.map(grant => grant._id) } }, { session });
		}
		await Support.change(ctx.account, null, 'membership', session);
		return { member: id, role: body.role || null, removed };
	}
	static async group(ctx, id, body, session) {
		Support.assert(Support.admin(ctx), 'Admin required', 403);
		Billing.assertTeam(ctx);
		const filter = { _id: id ? Support.id(id) : new Account()._id, account: ctx.account };
		const changed = 'Group changed. Refresh and review it again.';
		if (id) {
			Support.assert(Number.isSafeInteger(body.base_revision) && body.base_revision >= 0, changed, 409);
			filter.revision = body.base_revision || { $in: [null, 0] };
		}
		if (body.deleted) {
			Support.assert(id, 'Group ID required');
			Support.assert((await Group.deleteOne(filter, { session })).deletedCount, changed, 409);
			await Library.updateMany({ account: ctx.account, groups: id }, { $pull: { groups: id }, $inc: { revision: 1 } }, { session });
		} else {
			Support.assert(Array.isArray(body.users) && body.users.length <= 1000, 'Invalid group members');
			const users = [...new Set(body.users.map(Support.id))];
			Support.assert(await Member.countDocuments({ account: ctx.account, user: { $in: users } }).session(session).read('primary') === users.length, 'Member not in account');
			const previous = id && await Support.transactionRead(Group.findOne(filter).select('users').lean(), session);
			const group = await Group.findOneAndUpdate(filter, { $set: { name: Support.text(body.name), users }, $inc: { revision: 1 } }, { upsert: !id, returnDocument: 'after', session }).lean();
			Support.assert(group, changed, 409);
			if (previous) {
				const prior = new Set(previous.users.map(String));
				const added = users.filter(user => !prior.has(user));
				if (added.length) await Libraries.checkReaders(ctx, session, null, { users: added, group: id });
				if (added.length || prior.size !== users.length) await Team.changeAudience(ctx.account, [id], session);
			}
			await Support.change(ctx.account, null, 'membership', session);
			return { group };
		}
		await Support.change(ctx.account, null, 'membership', session);
		return { deleted: id };
	}
}

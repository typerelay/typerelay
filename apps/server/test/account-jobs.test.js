import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mongoose, User, Member, Account, AdminAudit, SignupNotification } from '../model/index.js';
import { AdminAccounts } from '../services/admin_accounts.js';
import { AdminSettings } from '../services/admin_settings.js';
import { Billing } from '../services/billing.js';
import { Helpmonks } from '../services/helpmonks.js';
import { SignupNotifications } from '../services/signup_notifications.js';

test('admin logs include all of the UTC To date and preserve an explicit timestamp', async t => {
	let range;
	t.mock.method(AdminAudit, 'aggregate', async pipeline => { range = pipeline[1].$match.createdAt; return []; });
	await AdminSettings.logs({ from: '2026-03-08', to: '2026-03-08' });
	assert.deepEqual(range, { $gte: new Date('2026-03-08T00:00:00Z'), $lte: new Date('2026-03-08T23:59:59.999Z') });
	await AdminSettings.logs({ to: '2026-03-08T02:30:00-05:00' });
	assert.deepEqual(range, { $lte: new Date('2026-03-08T07:30:00Z') });
	await assert.rejects(AdminSettings.logs({ to: 'invalid' }), /Invalid date/);
});

test('cleanup counts committed outcomes once after transaction retries and skips aborted outcomes', async t => {
	const users = [{ _id: 'keep' }, { _id: 'delete' }, { _id: 'abort' }];
	t.mock.method(User, 'find', filter => ({ select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => filter._id ? [] : users }));
	t.mock.method(mongoose.connection, 'transaction', async action => {
		const session = { inTransaction: () => false };
		await action(session);
		const result = await action(session);
		if (session.id === 'abort') throw new Error('commit failed');
		return result;
	});
	t.mock.method(User, 'findOneAndUpdate', ({ _id }, update, { session }) => { session.id = _id; return { lean: async () => ({ _id }) }; });
	t.mock.method(Member, 'find', ({ user }) => ({ session() { return this; }, read() { return this; }, lean: async () => user === 'keep' ? [] : [{ role: 'owner', account: user }] }));
	t.mock.method(Member, 'countDocuments', () => ({ session() { return this; }, read: async () => 1 }));
	t.mock.method(Account, 'findById', () => ({ select() { return this; }, lean: async () => ({}) }));
	t.mock.method(User, 'updateOne', async () => {});
	t.mock.method(AdminAccounts, 'markUserDeletion', async () => {});
	t.mock.method(console, 'error', () => {});
	assert.deepEqual(await AdminAccounts.expireUnconfirmed(), { checked: 3, kept: 1, deleted: 1, failed: 1 });
});

test('a slow signup notification does not consume the next notification lease', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const records = [{ _id: 1 }, { _id: 2 }];
	const leases = [];
	t.mock.method(SignupNotification, 'updateMany', async () => ({ modifiedCount: 0 }));
	t.mock.method(SignupNotification, 'find', () => ({ select() { return this; }, limit() { return this; }, lean: async () => records }));
	t.mock.method(SignupNotification, 'findOneAndUpdate', ({ _id }, update) => {
		leases.push(+update.$set.next_attempt_at - Date.now());
		return { lean: async () => ({ _id, attempts: 1 }) };
	});
	t.mock.method(SignupNotification, 'updateOne', async () => ({ matchedCount: 1 }));
	const result = await SignupNotifications.reconcile(async () => t.mock.timers.tick(301000));
	assert.equal(result.sent, 2);
	assert.deepEqual(leases, [SignupNotifications.retryDelay, SignupNotifications.retryDelay]);
});

test('a slow Helpmonks enrollment does not consume the next enrollment lease', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	t.mock.method(Billing, 'hosted', () => true);
	t.mock.method(Helpmonks, 'owner', async () => ({ email: 'owner@example.test' }));
	t.mock.method(Helpmonks, 'enroll', async () => { t.mock.timers.tick(301000); return 'contact'; });
	const leases = [];
	const accountModel = {
		updateMany: async () => ({ modifiedCount: 0 }),
		findOneAndUpdate(filter, update) {
			const next_attempt_at = update.$set['billing.helpmonks_sequence.next_attempt_at'];
			leases.push(+next_attempt_at - Date.now());
			return { lean: async () => ({ _id: leases.length, billing: { helpmonks_sequence: { attempts: 1, next_attempt_at } } }) };
		},
		updateOne: async () => ({ modifiedCount: 1 }),
	};
	const result = await Helpmonks.enrollPendingUsers(undefined, { accountModel, limit: 2, apiUrl: 'https://example.test', hostId: 'a'.repeat(24), sequenceId: 'b'.repeat(24) });
	assert.equal(result.enrolled, 2);
	assert.deepEqual(leases, [Helpmonks.retryDelay, Helpmonks.retryDelay]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Models from '../model/index.js';
import { AdminAccounts } from '../services/admin_accounts.js';

test('account purge correlates safe diagnostics for each leased attempt', async t => {
	const id = '0123456789abcdef01234567';
	const assetsRoot = await mkdtemp(join(tmpdir(), 'typerelay-purge-'));
	t.after(() => rm(assetsRoot, { recursive: true, force: true }));
	const unsafe = Object.assign(new Error('private-message'), { code: 'private-code', name: 'private-name', stack: 'private-stack' });
	const attempts = new Set();
	const scenarios = [
		{ name: 'success', outcome: 'deleted', result: { deleted: id } },
		{ name: 'operation lease still active', outcome: 'pending', result: { pending: true } },
		{ name: 'personal abbreviation remains', stage: 'verification', check: 'PersonalAbbreviation', residual: true, error: { message: 'Account records remain', status: 409 } },
		{ name: 'indirect reference remains', stage: 'verification', check: 'IntegrationToken', residual: true, error: { message: 'Account references remain', status: 409 } },
		{ name: 'verification query throws', stage: 'verification', check: 'MigrationBackup', error: unsafe },
		{ name: 'billing throws', stage: 'external', error: unsafe },
		{ name: 'lease release throws', releaseFailure: true, error: unsafe },
		{ name: 'lease not acquired', unclaimed: true, result: { pending: true } },
	];
	for (const scenario of scenarios) await t.test(scenario.name, async t => {
		const { check, stage, outcome, result, error, residual, unclaimed, releaseFailure } = scenario;
		const account = { _id: id, deletion: { users: [], grants: [] } };
		const query = value => ({ select() { return this; }, lean: async () => value });
		let lock;
		t.mock.method(Models.Account, 'findOneAndUpdate', (_, update) => {
			lock = { _id: id, 'deletion.lease': update.$set['deletion.lease'] };
			return query(unclaimed ? null : account);
		});
		const update = t.mock.method(Models.Account, 'updateOne', async (_, change) => { if (releaseFailure && change.$unset) throw unsafe; });
		const deleteAccount = t.mock.method(Models.Account, 'deleteOne', async () => {});
		t.mock.method(Models.Account, 'findOne', () => query(account));
		t.mock.method(Models.AccountLease, 'exists', async () => outcome === 'pending');
		for (const model of ['Member', 'Integration', 'Device', 'MigrationBackup']) t.mock.method(Models[model], 'find', () => query([]));
		for (const model of ['Library', 'Conflict', 'Operation', 'ApiAudit', 'Group', 'Ticket']) t.mock.method(Models[model], 'distinct', async () => []);
		const verified = [];
		const checks = [...AdminAccounts.owned, 'Ticket', 'IntegrationToken', 'MigrationBackup'];
		for (const model of [...checks, 'AccountLease']) t.mock.method(Models[model], 'deleteMany', async () => {});
		for (const model of checks) t.mock.method(Models[model], 'exists', async () => {
			verified.push(model);
			if (model !== check) return null;
			if (residual) return { _id: 'private-row-id' };
			throw unsafe;
		});
		t.mock.method(AdminAccounts, 'removeDomain', async () => {});
		const logs = [];
		for (const level of ['info', 'error']) t.mock.method(console, level, (...args) => logs.push(args));
		const purge = AdminAccounts.purge(id, { assetsRoot, cancelBilling: async () => { if (stage === 'external') throw unsafe; } });
		if (error === unsafe) await assert.rejects(purge, caught => caught === unsafe);
		else if (error) await assert.rejects(purge, error);
		else assert.deepEqual(await purge, result);
		if (unclaimed) {
			assert.deepEqual(logs, []);
			assert.equal(update.mock.callCount(), 0);
			assert.equal(deleteAccount.mock.callCount(), 0);
			return;
		}

		const attempt = logs[0][0].match(/^Account purge started attempt=([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/)?.[1];
		assert.ok(attempt);
		assert.notEqual(attempt, lock['deletion.lease']);
		assert.ok(!attempts.has(attempt));
		attempts.add(attempt);
		let expected = `Account purge ${outcome} attempt=${attempt}`;
		if (stage) expected = `Account purge failed during ${stage}: attempt=${attempt}${check ? ` check=${check}` : ''}`;
		if (releaseFailure) expected = `Purge lease release failed attempt=${attempt}`;
		assert.deepEqual(logs, [[`Account purge started attempt=${attempt}`], [expected]]);
		assert.deepEqual(update.mock.calls.at(-1).arguments, [lock, { $unset: { 'deletion.lease': '', 'deletion.lease_until': '' } }]);
		const failure = update.mock.calls.filter(call => call.arguments[1].$set?.['deletion.stage'] === 'failed');
		assert.deepEqual(failure.map(call => call.arguments), stage ? [[lock, { $set: { 'deletion.stage': 'failed', 'deletion.error': `Cleanup failed during ${stage}; correct the service configuration and retry.` }, $inc: { admin_revision: 1 } }]] : []);
		const deleted = outcome === 'deleted' || releaseFailure;
		const expectedChecks = deleted ? checks : [];
		assert.deepEqual(verified, check ? checks.slice(0, checks.indexOf(check) + 1) : expectedChecks);
		assert.deepEqual(deleteAccount.mock.calls.map(call => call.arguments), deleted ? [[lock]] : []);
	});
});

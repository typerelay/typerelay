import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Account } from '../model/index.js';
import { AccountAccess } from '../services/account_access.js';
import { WhiteLabel } from '../services/white_label.js';

test('a stale domain replacement or removal cannot release a replacement claim on the same hostname', async t => {
	const account = { _id: 'owner', white_label: WhiteLabel.domainState('portal.example.test') };
	const reviewed = WhiteLabel.domainSettings(account);
	assert.doesNotMatch(JSON.stringify(reviewed), new RegExp(account.white_label.claim_token));
	t.mock.method(WhiteLabel, 'mutation', async (_, action) => action({ ...account, white_label: WhiteLabel.domainState(account.white_label.hostname) }));
	t.mock.method(WhiteLabel, 'releaseHostname', () => assert.fail('replacement released'));
	t.mock.method(WhiteLabel, 'claimed', () => assert.fail('stale replacement checked ownership'));
	for (const version of [undefined, reviewed.domain_version]) {
		await assert.rejects(WhiteLabel.remove(account._id, { version }), error => error.status === 409 && error.code === 'domain_changed');
		await assert.rejects(WhiteLabel.configure(account._id, 'other.example.test', { version }), error => error.status === 409 && error.code === 'domain_changed');
	}
	await assert.rejects(WhiteLabel.configure(account._id, ''), error => error.code === 'hostname_invalid');
});

test('asset removal matches the reviewed URL atomically and rejects a concurrent upload', async t => {
	t.mock.method(WhiteLabel, 'assertTeam', () => {});
	t.mock.method(WhiteLabel, 'account', async () => ({ white_label: { logo: { url: '/old.png' } } }));
	const update = t.mock.method(Account, 'findOneAndUpdate', (filter, change) => {
		assert.equal(filter['white_label.logo.url'], '/old.png');
		assert.equal(change.$set['white_label.logo'], null);
		return { select() { return this; }, async lean() { return null; } };
	});
	for (const url of [undefined, { $ne: '' }, '/old.png']) await assert.rejects(WhiteLabel.deleteAsset('owner', 'logo', url), error => error.status === 409 && error.code === 'asset_changed');
	assert.equal(update.mock.callCount(), 1);
});

test('a failed CREATE recovery defers only the unchanged, unlocked claim and lets the next host run with a limit of one', async t => {
	const now = new Date();
	const first = { _id: 'first', plan: 'team', billing: { status: 'active' }, white_label: { ...WhiteLabel.domainState('first.example.test'), dns_verified_at: new Date(), provider_action: 'creating', next_check_at: new Date(0) } };
	const second = { _id: 'second', plan: 'team', billing: { status: 'active' }, white_label: { ...WhiteLabel.domainState('second.example.test'), state: 'active', cloudflare_hostname_id: 'known', next_check_at: new Date(1) } };
	t.mock.method(WhiteLabel, 'enabled', () => true);
	t.mock.method(AccountAccess, 'run', async (_, action) => action());
	t.mock.method(WhiteLabel, 'mutation', async (id, action) => action(structuredClone(id === first._id ? first : second)));
	t.mock.method(Account, 'find', query => ({
		select() { return this; }, sort() { return this; }, limit(count) { this.count = count; return this; },
		async lean() { return [first, second].filter(row => row.white_label.next_check_at <= query.$or[0]['white_label.next_check_at'].$lte).slice(0, this.count); },
	}));
	const update = t.mock.method(Account, 'updateOne', async (filter, change) => {
		assert.equal(filter._id, first._id);
		assert.equal(filter['white_label.hostname'], first.white_label.hostname);
		assert.equal(filter['white_label.claim_token'], first.white_label.claim_token);
		assert.equal(filter['white_label.provider_action'], 'creating');
		assert.equal(filter['white_label.next_check_at'], first.white_label.next_check_at);
		assert.deepEqual(filter['white_label.operation_token'].$in, ['', null]);
		assert.equal(filter['white_label.operation_until'], null);
		assert.deepEqual(change, { $set: { 'white_label.next_check_at': new Date(+now + WhiteLabel.pendingDelay) } });
		first.white_label.next_check_at = change.$set['white_label.next_check_at'];
	});
	const refresh = t.mock.method(WhiteLabel, 'refresh', async id => assert.equal(id, second._id));
	const options = { now, limit: 1, listHostnames: async () => [] };
	assert.deepEqual(await WhiteLabel.reconcile(options), { checked: 1, updated: 0, failed: 1 });
	assert.deepEqual(await WhiteLabel.reconcile(options), { checked: 1, updated: 1, failed: 0 });
	assert.equal(update.mock.callCount(), 1);
	assert.equal(refresh.mock.callCount(), 1);
	assert.equal(first.white_label.provider_action, 'creating');
});

test('only supported branding fields can be uploaded or removed', async () => {
	for (const method of ['upload', 'deleteAsset']) await assert.rejects(WhiteLabel[method]('owner', 'constructor'), error => error.code === 'asset_unknown');
});

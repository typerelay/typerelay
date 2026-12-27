import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Auth } from '../services/auth.js';
import { Billing } from '../services/billing.js';
import { Support } from '../services/support.js';
import { Device, User, mongoose } from '../model/index.js';

describe('desktop refresh', () => {
	const setup = t => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
		const original = process.env.JWT_SECRET;
		process.env.JWT_SECRET = Support.token();
		t.after(() => { if (original === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = original; });
		const body = { grant_type: 'refresh_token', client_id: 'typerelay-desktop', refresh_token: Support.token(), refresh_request_id: 'a'.repeat(64) };
		const device = { _id: 'desktop', account: 'team', user: 'one', oauth_client: body.client_id, refresh: Support.hash(body.refresh_token), refresh_expires: new Date(Date.now() + 900000), revoked: false };
		const matches = filter => Object.entries(filter).every(([key, value]) => key === '$or' ? value.some(matches) : value?.$gt ? device[key] > value.$gt : device[key] === value);
		t.mock.method(mongoose.connection, 'transaction', run => run({ inTransaction: () => true }));
		t.mock.method(Device, 'findOne', filter => ({ lean() { return this; }, session() { return this; }, read: async () => matches(filter) ? structuredClone(device) : null }));
		t.mock.method(Device, 'updateOne', async (filter, update) => { assert.ok(matches(filter)); Object.assign(device, update.$set, update.$max); });
		t.mock.method(Support, 'context', async (user, account) => ({ user, account }));
		t.mock.method(User, 'exists', async () => true);
		t.mock.method(Billing, 'account', async () => ({}));
		t.mock.method(Billing, 'assertDevice', async () => {});
		return { body, device };
	};

	it('returns the same pair for ten minutes without extending either lifetime', async t => {
		const { body, device } = setup(t);
		const first = await Auth.exchange(body);
		assert.equal(first.expires_in, 900);
		assert.notEqual(first.access_token, first.refresh_token);
		assert.notEqual(first.refresh_token, body.refresh_token);
		assert.equal(device.access, Support.hash(first.access_token));
		assert.equal(device.refresh, Support.hash(first.refresh_token));
		assert.deepEqual(await Auth.exchange(body), first);
		t.mock.timers.tick(599000);
		assert.deepEqual(await Auth.exchange(body), { ...first, expires_in: 301 });
		t.mock.timers.tick(1000);
		await assert.rejects(Auth.exchange(body), /Invalid refresh token/);
		assert.equal(Device.updateOne.mock.callCount(), 1);
	});

	it('requires the original request ID, token, client and both current hashes', async t => {
		const { body, device } = setup(t);
		for (const refresh_request_id of [null, ['a'.repeat(64)], 'A'.repeat(64), 'a'.repeat(63)]) await assert.rejects(Auth.exchange({ ...body, refresh_request_id }), /Invalid refresh request/);
		const first = await Auth.exchange(body);
		for (const change of [{ refresh_request_id: 'b'.repeat(64) }, { refresh_request_id: undefined }, { refresh_token: Support.token() }, { client_id: undefined }, { client_id: 'typerelay-mobile' }]) await assert.rejects(Auth.exchange({ ...body, ...change }), /Invalid refresh token/);
		device.access = Support.hash(Support.token());
		await assert.rejects(Auth.exchange(body), /Invalid refresh token/);
		device.access = Support.hash(first.access_token);
		await Auth.exchange({ ...body, refresh_token: first.refresh_token, refresh_request_id: 'b'.repeat(64) });
		await assert.rejects(Auth.exchange(body), /Invalid refresh token/);
		assert.equal(Device.updateOne.mock.callCount(), 2);
	});

	it('rechecks device validity, account access, SSO and billing before recovery', async t => {
		const { body, device } = setup(t);
		await Auth.exchange(body);
		device.revoked = true;
		await assert.rejects(Auth.exchange(body), /Invalid refresh token/);
		device.revoked = false;
		Support.context.mock.mockImplementationOnce(async () => { throw new Error('Account access denied'); });
		await assert.rejects(Auth.exchange(body), /Account access denied/);
		device.sso_revision = 1;
		await assert.rejects(Auth.exchange(body), /SSO configuration changed/);
		delete device.sso_revision;
		Billing.assertDevice.mock.mockImplementationOnce(async () => { throw new Error('Device limit'); });
		await assert.rejects(Auth.exchange(body), /Device limit/);
		device.refresh_expires = new Date(0);
		await assert.rejects(Auth.exchange(body), /Invalid refresh token/);
		assert.equal(Device.updateOne.mock.callCount(), 1);
	});

	for (const client_id of [undefined, 'typerelay-desktop', 'typerelay-mobile', 'typerelay-browser']) it('retains one-use refresh for ' + (client_id || 'legacy clients'), async t => {
		const { body, device } = setup(t);
		device.oauth_client = body.client_id = client_id;
		if (client_id === 'typerelay-desktop') delete body.refresh_request_id;
		await Auth.exchange(body);
		await assert.rejects(Auth.exchange(body), /Invalid refresh token/);
	});
});

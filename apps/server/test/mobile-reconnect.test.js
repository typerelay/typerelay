import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Auth } from '../services/auth.js';
import { Billing } from '../services/billing.js';
import { Security } from '../services/security.js';
import { Support } from '../services/support.js';
import { Device, Ticket, mongoose } from '../model/index.js';

class Reconnect {
	static async setup(t, overrides = {}) {
		const ctx = { user: 'one', account: 'team', entitlements: { limits: { machines: 1 } } };
		const refresh = Support.token();
		const device = { _id: '1'.repeat(24), user: ctx.user, account: ctx.account, oauth_client: 'typerelay-mobile', client_type: 'mobile', os: 'ios', refresh: Support.hash(refresh), refresh_expires: new Date(Date.now() + 900000), access_expires: new Date(0), revoked: false, ...overrides };
		const devices = [device];
		const query = value => ({ session() { return this; }, read() { return this; }, lean() { return this; }, sort() { return this; }, limit(n) { return query(value.slice(0, n)); }, select() { return this; }, then(resolve) { resolve(value); } });
		const active = () => devices.filter(row => !row.revoked);
		let ticket;
		t.mock.method(mongoose.connection, 'transaction', async run => run({ inTransaction: () => true }));
		t.mock.method(Support, 'context', async () => ctx);
		t.mock.method(Security, 'credential', async () => {});
		t.mock.method(Ticket, 'create', async value => { ticket = value; });
		t.mock.method(Ticket, 'findOne', filter => query(ticket?.hash === filter.hash ? ticket : null));
		t.mock.method(Ticket, 'deleteOne', async () => { ticket = null; });
		t.mock.method(Device, 'countDocuments', () => query(active().length));
		t.mock.method(Device, 'find', () => query(active()));
		t.mock.method(Device, 'findOne', filter => query(devices.find(row => Object.entries(filter).every(([key, value]) => row[key] === value))));
		t.mock.method(Device, 'create', async ([value]) => { devices.push({ ...value, _id: '2'.repeat(24) }); return [devices.at(-1)]; });
		t.mock.method(Device, 'updateOne', async ({ _id }, update) => Object.assign(devices.find(row => row._id === _id), update.$set));
		const verifier = Support.token();
		const body = { account: ctx.account, redirect_uri: 'com.typerelay.mobile://oauth/callback', client_id: 'typerelay-mobile', client_type: 'mobile', os: 'ios', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: Support.token(), reconnect: '1' };
		const callback = new URL(await Auth.authorize(ctx.user, body));
		const exchange = { grant_type: 'authorization_code', client_id: body.client_id, redirect_uri: body.redirect_uri, code: callback.searchParams.get('code'), code_verifier: verifier, reconnect_token: refresh, reconnect_device: device._id };
		return { ctx, body, exchange, device, devices, active };
	}
}

test('mobile reconnect at quota verifies the existing device and keeps the old refresh grant usable', async t => {
	const { ctx, body, exchange, device, devices } = await Reconnect.setup(t);
	const form = Support.render(fileURLToPath(new URL('../views/authorize.pug', import.meta.url)), { request: body, csrf: 'csrf', accounts: [], assetVersion: 'test' });
	assert.match(form, /name="reconnect" value="1"/);
	assert.ok(!form.includes(exchange.reconnect_token));
	await assert.rejects(Auth.authorize(ctx.user, { ...body, reconnect: undefined }), error => error.code === 'plan_limit');
	for (const invalid of [{ reconnect_token: undefined }, { reconnect_token: Support.token() }, { reconnect_device: '3'.repeat(24) }, { code_verifier: Support.token() }]) await assert.rejects(Auth.exchange({ ...exchange, ...invalid }), error => error.status === 401);
	const expiry = device.refresh_expires;
	const tokens = await Auth.exchange(exchange);
	assert.equal(tokens.device, device._id);
	assert.equal(tokens.refresh_token, exchange.reconnect_token);
	assert.equal(device.refresh, Support.hash(exchange.reconnect_token));
	assert.equal(device.refresh_expires, expiry);
	assert.equal(device.access, Support.hash(tokens.access_token));
	assert.equal(devices.length, 1);
	await assert.rejects(Auth.exchange(exchange), /Invalid authorization code/);
});

for (const mismatch of [{ account: 'other' }, { user: 'other' }, { os: 'android' }, { oauth_client: 'typerelay-desktop' }, { client_type: 'browser' }]) test('mobile reconnect refuses a different ' + Object.keys(mismatch)[0], async t => {
	const { exchange, device, devices } = await Reconnect.setup(t, mismatch);
	await assert.rejects(Auth.exchange(exchange), /Could not verify/);
	assert.equal(device.access, undefined);
	assert.equal(devices.length, 1);
});

test('mobile reconnect still applies the current machine allowance', async t => {
	const { exchange, device, devices } = await Reconnect.setup(t);
	devices.unshift({ _id: '3'.repeat(24) });
	await assert.rejects(Auth.exchange(exchange), error => error.code === 'plan_limit');
	assert.equal(device.access, undefined);
});

for (const status of ['expired', 'revoked']) test('fresh PKCE approval replaces a verified ' + status + ' grant under normal enrollment limits', async t => {
	const { exchange, device, active } = await Reconnect.setup(t, status === 'expired' ? { refresh_expires: new Date(0) } : { revoked: true });
	const tokens = await Auth.exchange(exchange);
	assert.equal(tokens.replaced_device, device._id);
	assert.notEqual(tokens.device, device._id);
	assert.notEqual(tokens.refresh_token, exchange.reconnect_token);
	assert.equal(device.revoked, true);
	assert.equal(active().length, 1);
	assert.equal(active()[0].refresh, Support.hash(tokens.refresh_token));
});

test('a revoked mobile connection cannot bypass a full plan', async t => {
	const { exchange, devices } = await Reconnect.setup(t, { revoked: true });
	devices.push({ _id: '3'.repeat(24) });
	await assert.rejects(Auth.exchange(exchange), error => error.code === 'plan_limit');
	assert.equal(devices.length, 2);
});

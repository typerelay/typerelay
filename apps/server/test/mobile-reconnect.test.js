import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Auth } from '../services/auth.js';
import { Billing } from '../services/billing.js';
import { Security } from '../services/security.js';
import { Support } from '../services/support.js';
import { Device, Ticket, User, mongoose } from '../model/index.js';

class Reconnect {
	static async setup(t, overrides = {}, sso) {
		const ctx = { user: 'one', account: 'team', sso_revision: sso?.revision, entitlements: { limits: { machines: 1 } } };
		const refresh = Support.token();
		const device = { _id: '1'.repeat(24), user: ctx.user, account: ctx.account, oauth_client: 'typerelay-mobile', client_type: 'mobile', os: 'ios', refresh: Support.hash(refresh), refresh_expires: new Date(Date.now() + 900000), access_expires: new Date(0), revoked: false, ...overrides };
		const devices = [device];
		const query = value => ({ session() { return this; }, read() { return this; }, lean() { return this; }, sort() { return this; }, limit(n) { return query(value.slice(0, n)); }, select() { return this; }, then(resolve) { resolve(value); } });
		const active = () => devices.filter(row => !row.revoked);
		let ticket;
		t.mock.method(mongoose.connection, 'transaction', async run => run({ inTransaction: () => true }));
		t.mock.method(Support, 'context', async () => ctx);
		t.mock.method(User, 'exists', async () => true);
		t.mock.method(Billing, 'account', async () => ({ sso }));
		t.mock.method(Security, 'ssoActive', account => Boolean(account.sso?.enabled));
		t.mock.method(Security, 'ssoUrls', () => ({}));
		t.mock.method(Ticket, 'create', async value => { ticket = value; });
		t.mock.method(Ticket, 'findOne', filter => query(ticket?.hash === filter.hash ? ticket : null));
		t.mock.method(Ticket, 'deleteOne', async () => { ticket = null; });
		t.mock.method(Device, 'countDocuments', () => query(active().length));
		t.mock.method(Device, 'find', () => query(active()));
		const find = filter => devices.find(row => Object.entries(filter).every(([key, value]) => value?.$gt ? row[key] > value.$gt : row[key] === value));
		t.mock.method(Device, 'findOne', filter => query(structuredClone(find(filter))));
		t.mock.method(Device, 'create', async ([value]) => { devices.push({ ...value, revoked: false, _id: String(devices.length + 1).repeat(24) }); return [devices.at(-1)]; });
		t.mock.method(Device, 'updateOne', async (filter, update) => {
			const row = find(filter);
			if (!row) return { matchedCount: 0 };
			Object.assign(row, update.$set, update.$max);
			for (const key of Object.keys(update.$unset || {})) delete row[key];
			return { matchedCount: 1 };
		});
		const verifier = Support.token();
		const body = { account: ctx.account, redirect_uri: 'com.typerelay.mobile://oauth/callback', client_id: 'typerelay-mobile', client_type: 'mobile', os: 'ios', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: Support.token(), reconnect: '1' };
		const callback = new URL(await Auth.authorize(ctx.user, body));
		const exchange = { grant_type: 'authorization_code', client_id: body.client_id, redirect_uri: body.redirect_uri, code: callback.searchParams.get('code'), code_verifier: verifier, reconnect_token: refresh, reconnect_device: device._id };
		const retry = async () => {
			const callback = new URL(await Auth.authorize(ctx.user, body));
			return Auth.exchange({ ...exchange, code: callback.searchParams.get('code') });
		};
		return { ctx, body, exchange, device, devices, active, retry };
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

for (const use of ['bearer', 'refresh', 'reconnect']) test('a lost replacement response retries at quota until first successful ' + use, async t => {
	const { exchange, retry, device, devices, active } = await Reconnect.setup(t, { refresh_expires: new Date(0) });
	const lost = await Auth.exchange(exchange);
	const next = await retry();
	assert.equal(next.device, lost.device);
	assert.equal(next.replaced_device, device._id);
	assert.notEqual(next.refresh_token, lost.refresh_token);
	assert.equal(devices.length, 2);
	assert.equal(active().length, 1);
	assert.equal(active()[0].pending_replacement_for, device._id);
	await assert.rejects(Auth.bearer(lost.access_token), /expired or revoked/);
	await assert.rejects(Auth.exchange({ grant_type: 'refresh_token', client_id: exchange.client_id, refresh_token: lost.refresh_token }), /Invalid refresh/);
	if (use === 'bearer') await Auth.bearer(next.access_token);
	if (use === 'refresh') await Auth.exchange({ grant_type: 'refresh_token', client_id: exchange.client_id, refresh_token: next.refresh_token });
	if (use === 'reconnect') {
		const originalToken = exchange.reconnect_token;
		exchange.reconnect_device = next.device;
		exchange.reconnect_token = next.refresh_token;
		await retry();
		exchange.reconnect_device = device._id;
		exchange.reconnect_token = originalToken;
	}
	assert.equal(active()[0].pending_replacement_for, undefined);
	await assert.rejects(retry(), error => error.code === 'plan_limit');
	assert.equal(active().length, 1);
});

for (const previous of [undefined, 1]) test('fresh SSO approval replaces an obsolete mobile credential at revision ' + previous, async t => {
	const sso = { enabled: true, enforce: true, revision: 2 };
	const { exchange, device, active, retry } = await Reconnect.setup(t, { sso_revision: previous, access_expires: new Date(Date.now() + 900000) }, sso);
	const tokens = await Auth.exchange(exchange);
	assert.equal(tokens.replaced_device, device._id);
	assert.notEqual(tokens.device, device._id);
	assert.equal(device.revoked, true);
	assert.equal(active()[0].sso_revision, 2);
	await assert.rejects(Auth.exchange({ grant_type: 'refresh_token', client_id: exchange.client_id, refresh_token: exchange.reconnect_token }), /Invalid refresh/);
	const recovered = await retry();
	assert.equal(recovered.device, tokens.device);
	assert.equal((await Auth.bearer(recovered.access_token)).sso_revision, 2);
});

test('stale SSO approval leaves the previous grant unchanged', async t => {
	const sso = { enabled: true, enforce: true, revision: 2 };
	const { exchange, device, devices } = await Reconnect.setup(t, { sso_revision: 1 }, sso);
	sso.revision = 3;
	await assert.rejects(Auth.exchange(exchange), /SSO configuration changed/);
	assert.equal(device.revoked, false);
	assert.equal(devices.length, 1);
});

test('a delayed bearer request cannot claim credentials rotated by a concurrent replacement retry', async t => {
	const { exchange, retry, device, active } = await Reconnect.setup(t, { revoked: true });
	const lost = await Auth.exchange(exchange);
	const check = Billing.assertDevice;
	let rotated;
	t.mock.method(Billing, 'assertDevice', async (ctx, row, session) => {
		await check(ctx, row, session);
		if (!session && !rotated) rotated = await retry();
	});
	await assert.rejects(Auth.bearer(lost.access_token), /expired or revoked/);
	assert.equal(active()[0].pending_replacement_for, device._id);
	assert.equal((await Auth.bearer(rotated.access_token)).device, rotated.device);
	assert.equal(active()[0].pending_replacement_for, undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { AdminSettings } from '../services/admin_settings.js';
import { Billing } from '../services/billing.js';

test('signed Managani identity includes the actual plan and verified account classification', async t => {
	const secret = 'widget-fixture-secret';
	const oldKey = process.env.GIT_ENCRYPTION_KEY;
	process.env.GIT_ENCRYPTION_KEY = '1'.repeat(32);
	t.after(() => { if (oldKey === undefined) delete process.env.GIT_ENCRYPTION_KEY; else process.env.GIT_ENCRYPTION_KEY = oldKey; });
	t.mock.method(AdminSettings, 'customCode', async () => ({ origins: [] }));
	t.mock.method(AdminSettings, 'managani', async mask => {
		assert.equal(mask, false);
		return { enabled: true, base_url: 'https://widget.example.test', site_key: 'site-key', secret: AdminSettings.encrypt(secret) };
	});
	const profile = { _id: 'user-id', name: 'Signed User', email: 'signed@example.test' };
	const now = new Date('2026-11-30T01:00:00.000Z');
	const future = new Date('2026-12-01T01:00:00.000Z');
	const past = new Date('2026-11-29T01:00:00.000Z');
	for (const { storedPlan, effectivePlan, billing, enabled = true, override, expected } of [
		{ storedPlan: 'free', effectivePlan: 'free', billing: { status: 'incomplete' }, expected: { is_paid: false, is_trial: false } },
		{ storedPlan: 'pro', effectivePlan: 'pro', billing: { status: 'active' }, expected: { is_paid: true, is_trial: false } },
		{ storedPlan: 'team', effectivePlan: 'team', billing: { status: 'past_due' }, expected: { is_paid: true, is_trial: false } },
		{ storedPlan: 'free', effectivePlan: 'pro', billing: { status: 'trialing', trial_source: 'no_card', trial_ends_at: future }, expected: { is_paid: false, is_trial: true } },
		{ storedPlan: 'pro', effectivePlan: 'pro', billing: { status: 'trialing', trial_source: 'stripe', trial_ends_at: future }, expected: { is_paid: false, is_trial: true } },
		{ storedPlan: 'free', effectivePlan: 'free', billing: { status: 'trialing', trial_source: 'no_card', trial_ends_at: past }, expected: { is_paid: false, is_trial: false } },
		{ storedPlan: 'free', effectivePlan: 'team', billing: { status: 'incomplete' }, override: 'team', expected: { is_paid: false, is_trial: false } },
		{ storedPlan: 'pro', effectivePlan: 'pro', billing: { status: 'trialing' } },
		{ storedPlan: 'free', effectivePlan: 'team', enabled: false },
	]) {
		const account = { _id: 'account-id', plan: storedPlan, billing, admin_override: { plan: override } };
		const billing_context = Billing.trackingContext(account, { plan: effectivePlan, billing_enabled: enabled }, now);
		const ctx = { account: account._id, role: 'owner', billing_context };
		const res = { locals: { styleNonce: 'fixture-nonce' }, getHeader: () => '', setHeader: () => {} };
		await AdminSettings.application({}, res, profile, ctx);
		const [header, claims, signature] = res.locals.managani.token.split('.');
		assert.equal(signature, createHmac('sha256', secret).update(header + '.' + claims).digest('base64url'));
		const user = JSON.parse(Buffer.from(claims, 'base64url'));
		assert.equal(user.sub, profile._id);
		assert.equal(user.name, profile.name);
		assert.equal(user.email, profile.email);
		assert.equal(user.role, 'admin');
		const metadata = { host_id: account._id, workspace_id: account._id, billing_context: { plan: effectivePlan, workspace_id: account._id } };
		if (expected) {
			const verified = { ...expected, billing_account_id: account._id, billing_verified_at: now.toISOString() };
			Object.assign(metadata, { ...verified, account_plan: effectivePlan });
			Object.assign(metadata.billing_context, verified);
		}
		assert.deepEqual(user.metadata, metadata);
	}
});

test('signed HTML routes emit one contextual pageview and preserve API tracking', t => {
	const track = t.mock.method(AdminSettings, 'track', async () => {});
	const ctx = { user: 'user-id', account: 'account-id' };
	const request = (path, { originalUrl = path, method = 'GET', statusCode = 200, context = ctx, widget = true } = {}) => {
		const res = Object.assign(new EventEmitter(), { statusCode, locals: { managani: widget } });
		let continued = false;
		AdminSettings.middleware({ path, originalUrl, method, route: { path }, ctx: context }, res, () => { continued = true; });
		assert.equal(continued, true);
		res.emit('finish');
	};
	request('/');
	request('/news', { originalUrl: '/news?account=account-id' });
	request('/news', { statusCode: 302 });
	request('/news', { widget: false });
	request('/', { method: 'HEAD' });
	request('/api/v2/libraries');
	request('/api/v2/libraries', { method: 'POST' });
	request('/api/v2/sync', { context: { ...ctx, device: 'device-id' } });
	const expected = [['/', 'workspace'], ['/news', 'news']].map(([page, feature]) => [ctx, 'pageview', { page, method: 'GET', status_code: 200, feature, section: feature, surface: 'in_app', workspace_id: ctx.account }]);
	expected.push([ctx, 'pageview', { page: '/api/v2/libraries', method: 'GET', status_code: 200 }], [ctx, 'user_action', { page: '/api/v2/libraries', method: 'POST', status_code: 200 }]);
	assert.deepEqual(track.mock.calls.map(call => call.arguments), expected);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pug from 'pug';
import { Account, Ticket } from '../model/index.js';
import { Security } from '../services/security.js';
import { Auth } from '../services/auth.js';
import { Billing } from '../services/billing.js';
import { WhiteLabel } from '../services/white_label.js';
import { StripeProvisioner } from '../scripts/provision-stripe.js';
import { hostedServers } from '../public/server-region.js';

test('both hosted regions identify their own sign-in, passkey, and browser OAuth origin', async t => {
	assert.deepEqual(hostedServers, { us: 'https://app.typerelay.com', eu: 'https://app.typerelay.eu' });
	t.mock.method(Ticket, 'create', async () => undefined);
	const prior = Auth.origin;
	t.after(() => { Auth.origin = prior; });
	t.mock.property(process, 'env', { ...process.env, APP_URL: hostedServers.us, TYPERELAY_HOSTED_EDITION: '' });
	for (const origin of Object.values(hostedServers)) {
		process.env.APP_URL = Auth.origin = origin;
		assert.equal(Billing.hosted(), true);
		const req = { hostname: new URL(origin).hostname, session: {} };
		const links = Auth.regionLinks(req);
		const page = pug.renderFile('views/login.pug', { regionLinks: links });
		assert.match(page, /aria-label="Hosting region"/);
		assert.equal((await Security.passkeyOptions(req, false)).rpId, req.hostname);
		const destination = Object.values(hostedServers).find(server => server !== origin);
		assert.deepEqual(links.map(link => [link.name, link.href]), [[origin === hostedServers.us ? 'Sign in to Europe' : 'Sign in to the US', destination + '/login']]);
		assert.doesNotMatch(page, origin === hostedServers.us ? /Sign in to the US/ : /Sign in to Europe/);
		assert.doesNotMatch(page, /SSO sign-in link or account ID|sso-start-form/);
		assert.deepEqual(Auth.regionLinks({ ...req, session: { return_to: '/oauth/authorize?state=pending' } }), links);
		assert.equal(Auth.regionLinks({ ...req, boundAccount: 'custom' }), null);
		assert.equal(Auth.redirect(origin + '/oauth/browser-callback', 'typerelay-browser'), origin + '/oauth/browser-callback');
		assert.throws(() => Auth.redirect(destination + '/oauth/browser-callback', 'typerelay-browser'), /Invalid browser callback URL/);
	}
	process.env.APP_URL = Auth.origin = 'https://custom.example';
	assert.equal(Billing.hosted(), false);
	const signup = pug.renderFile('views/auth.pug', { kind: 'signup', signupEnabled: true, regionLinks: [{ name: 'Europe', href: hostedServers.eu + '/signup' }] });
	assert.match(signup, /id="signup-form"/);
	assert.doesNotMatch(signup, /Hosting region|app\.typerelay\.eu/);
	process.env.NODE_ENV = 'development';
	assert.equal(Auth.regionLinks({ hostname: 'custom.example', session: {} }), null);
	process.env.TYPERELAY_HOSTED_EDITION = 'true';
	assert.deepEqual(Auth.regionLinks({ hostname: 'custom.example', session: {} }).map(link => link.name), ['Sign in to Europe']);
	assert.equal(Auth.regionLinks({ hostname: 'untrusted.example', session: {} }), null);
});

test('US white-label settings reserve TypeRelay EU hostnames', t => {
	t.mock.property(process, 'env', { ...process.env, APP_URL: hostedServers.us });
	for (const hostname of ['typerelay.eu', 'app.typerelay.eu', 'mcp.typerelay.eu']) assert.throws(() => WhiteLabel.normalizeHostname(hostname), error => error.code === 'hostname_reserved');
	assert.equal(WhiteLabel.normalizeHostname('mytyperelay.eu'), 'mytyperelay.eu');
});

test('EU webhook provisioning leaves the existing US endpoint intact', async t => {
	t.mock.property(process, 'env', { ...process.env, APP_URL: hostedServers.eu });
	const us = { id: 'we_us', url: hostedServers.us + '/billing/webhook', metadata: { catalog: Billing.catalogName } };
	const endpoints = [us];
	const updates = [];
	const stripe = { webhookEndpoints: {
		list: async () => ({ data: endpoints }),
		update: async (id, params) => { updates.push(id); return { id, ...params }; },
		create: async params => { const endpoint = { id: 'we_eu', ...params }; endpoints.push(endpoint); return endpoint; },
	} };
	assert.equal((await StripeProvisioner.webhook(stripe)).url, hostedServers.eu + '/billing/webhook');
	assert.equal((await StripeProvisioner.webhook(stripe)).id, 'we_eu');
	assert.deepEqual(updates, ['we_eu']);
	assert.equal(us.url, hostedServers.us + '/billing/webhook');
});


test('webhooks use the Stripe customer reference before account metadata', async t => {
	const queries = [];
	const local = { _id: 'account', billing: { stripe_customer_id: 'cus_eu' } };
	t.mock.method(Account, 'findOne', filter => ({ select: () => ({ lean: async () => { queries.push(filter); return filter['billing.stripe_customer_id'] === 'cus_eu' ? local : null; } }) }));
	const metadata = { catalog: Billing.catalogName, account_id: local._id };
	assert.equal(await Billing.findWebhookAccount({ customer: 'cus_us', metadata }), null);
	assert.equal(await Billing.findWebhookAccount({ customer: 'cus_eu', metadata }), local);
	assert.deepEqual(queries, [{ 'billing.stripe_customer_id': 'cus_us' }, { 'billing.stripe_customer_id': 'cus_eu' }]);
});


test('SSO discovery uses a bound account and preserves trusted OAuth return paths', async t => {
	const id = '0123456789abcdef01234567';
	const account = { _id: id, sso: { enabled: true, enforce: false } };
	t.mock.property(process, 'env', { ...process.env, BILLING_ENABLED: 'false' });
	const lookup = t.mock.method(Security, 'ssoAccount', async () => account);
	const res = {
		render: (view, locals) => ({ view, ...locals, html: pug.renderFile('views/login.pug', locals) }),
		redirect: location => ({ location }),
	};
	const req = { hostname: new URL(Auth.origin).hostname, session: {}, query: { account: id } };
	const generic = await Security.login(req, res);
	assert.doesNotMatch(generic.html, /sso-login-link|sso-start-form/);
	assert.equal(lookup.mock.callCount(), 0);
	const session = { return_to: '/oauth/authorize?state=earlier' };
	await assert.rejects(Security.login({ ...req, session, boundAccount: id }, res, { accountId: 'abcdef0123456789abcdef01', returnTo: '/integrations/authorize?state=other' }), error => error.status === 403);
	assert.equal(session.return_to, '/oauth/authorize?state=earlier');
	const returnTo = '/oauth/authorize?state=retain&code_challenge=challenge';
	const optional = await Security.login({ ...req, boundAccount: id }, res, { returnTo });
	assert.match(optional.html, /auth-methods[\s\S]*id="magic-link-btn"[\s\S]*id="sso-login-link"/);
	assert.equal(new URL(optional.ssoLogin).searchParams.get('return_to'), returnTo);
	account.sso.enforce = true;
	const enforced = await Security.login({ ...req, session: {} }, res, { accountId: id, returnTo });
	assert.equal(new URL(enforced.location).pathname, `/auth/sso/${id}/login`);
	assert.equal(new URL(enforced.location).searchParams.get('return_to'), returnTo);
	const recovery = `/auth/sso/${id}/recovery`;
	const local = await Security.login({ ...req, session: { return_to: recovery }, boundAccount: id }, res);
	assert.match(local.html, /password-login-form/);
	assert.doesNotMatch(local.html, /sso-login-link/);
	assert.equal(Auth.continuation(recovery), recovery);
	assert.throws(() => Auth.continuation(recovery + '?redirect=https://example.test'), /Invalid sign-in continuation/);
});


test('invitation sign-in redirects require an exact local invitation URL', () => {
	const destination = '/?invite=' + 'a'.repeat(43);
	assert.equal(Auth.continuation(destination), destination);
	for (const path of ['https://elsewhere.test' + destination, '//elsewhere.test' + destination, destination + '&redirect=elsewhere', destination + '#extra', '/?invite=']) assert.throws(() => Auth.continuation(path), /Invalid sign-in continuation/);
});

test('branded consent and recovery cannot access a different account', async t => {
	const guard = t.mock.method(Security, 'context', async () => assert.fail('Cross-account consent reached account lookup'));
	const recovery = t.mock.method(Security, 'ssoAccount', async () => assert.fail('Cross-account recovery reached account lookup'));
	const req = { session: { user: 'user' }, boundAccount: '0123456789abcdef01234567', params: { account: 'abcdef0123456789abcdef01' }, body: { account: 'abcdef0123456789abcdef01' } };
	for (const integration of [false, true]) await assert.rejects(Security.authorizeWithSso(req, {}, integration), error => error.status === 403);
	await assert.rejects(Security.ssoRecover(req), error => error.status === 403);
	assert.equal(guard.mock.callCount() + recovery.mock.callCount(), 0);
	assert.equal(Auth.continuation('/integrations/authorize?state=retain'), '/integrations/authorize?state=retain');
});

test('extension workspace links survive sign-in with only the requested account and statistics view', () => {
	const workspace = '/?account=' + 'a'.repeat(24);
	for (const path of [workspace, workspace + '#statistics']) assert.equal(Auth.continuation(Security.loginContinuation(path)), path);
	for (const path of [workspace + '&redirect=elsewhere', workspace + '#unexpected', '/?account=', 'https://elsewhere.test' + workspace]) {
		assert.equal(Security.loginContinuation(path), undefined);
		assert.throws(() => Auth.continuation(path), /Invalid sign-in continuation/);
	}
});

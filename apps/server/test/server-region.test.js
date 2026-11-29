import { test } from 'node:test';
import assert from 'node:assert/strict';
import pug from 'pug';
import { Account, Ticket } from '../model/index.js';
import { Security } from '../services/security.js';
import { Auth } from '../services/auth.js';
import { Billing } from '../services/billing.js';
import { StripeProvisioner } from '../scripts/provision-stripe.js';
import { hostedServers } from '../public/server-region.js';

test('both hosted regions identify their own sign-in, passkey, and browser OAuth origin', async t => {
	t.mock.method(Ticket, 'create', async () => undefined);
	const prior = Auth.origin;
	t.after(() => { Auth.origin = prior; });
	t.mock.property(process, 'env', { ...process.env, APP_URL: hostedServers.us, TYPERELAY_HOSTED_EDITION: '' });
	for (const origin of Object.values(hostedServers)) {
		process.env.APP_URL = Auth.origin = origin;
		assert.equal(Billing.hosted(), true);
		const req = { hostname: new URL(origin).hostname, session: {} };
		const links = Auth.regionLinks(req, '/login');
		const page = pug.renderFile('views/login.pug', { regionLinks: links });
		assert.match(page, /aria-label="Hosting region"/);
		assert.equal((await Security.passkeyOptions(req, false)).rpId, req.hostname);
		assert.equal(links.find(region => region.current).href, origin + '/login');
		assert.equal(links.find(region => !region.current).href, Object.values(hostedServers).find(server => server !== origin) + '/login');
		assert.equal(Auth.regionLinks({ ...req, session: { return_to: '/oauth/authorize?state=pending' } }, '/login'), null);
		assert.equal(Auth.regionLinks({ ...req, boundAccount: 'custom' }, '/login'), null);
		assert.equal(Auth.redirect(origin + '/oauth/browser-callback', 'typerelay-browser'), origin + '/oauth/browser-callback');
		assert.throws(() => Auth.redirect(links.find(region => !region.current).href.replace('/login', '/oauth/browser-callback'), 'typerelay-browser'), /Invalid browser callback URL/);
	}
	process.env.APP_URL = Auth.origin = 'https://custom.example';
	assert.equal(Billing.hosted(), false);
	assert.equal(Auth.regionLinks({ hostname: 'custom.example', session: {} }, '/signup'), null);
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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pug from 'pug';
import { Account, mongoose } from '../model/index.js';
import { AccountAccess } from '../services/account_access.js';
import { Billing } from '../services/billing.js';
import { StripeSchedule } from './stripe-schedule.js';
import { StripeProvisioner } from '../scripts/provision-stripe.js';
import { hostedServers } from '../public/server-region.js';

class Fixture {
	static env(t, region) {
		t.mock.property(process, 'env', { ...process.env, APP_URL: hostedServers[region], BILLING_ENABLED: 'true', WHITE_LABEL_ENABLED: String(region === 'us'), STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_FREE_PRICE_ID: 'price_free', STRIPE_PRO_PRICE_ID: 'price_pro', STRIPE_TEAM_PRICE_ID: 'price_team' });
	}
	static price(plan, currency) {
		return { id: 'price_' + plan, active: true, ...StripeProvisioner.priceParams({ id: 'prod_' + plan }, Billing.plans[plan], currency), recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } };
	}
	static account(t, billing = {}) {
		const account = { _id: 'account', billing: { stripe_customer_id: 'cus_regional', ...billing } };
		t.mock.method(Billing, 'account', async () => account);
		t.mock.method(Billing, 'validateChangeUsage', async () => undefined);
		t.mock.method(AccountAccess, 'acquire', async () => undefined);
		t.mock.method(AccountAccess, 'write', async (_, action) => action({}));
		t.mock.method(Account, 'updateOne', async () => ({ matchedCount: 1 }));
		return account;
	}
}

for (const [region, currency, symbol] of [['us', 'usd', '$'], ['eu', 'eur', '€']]) test(region + ' checkout and subscription prices use their configured currency', async t => {
	Fixture.env(t, region);
	const account = Fixture.account(t);
	const payment = [];
	const stripe = { prices: { retrieve: async () => Fixture.price('team', currency) }, checkout: { sessions: { create: async params => { payment.push(params); return { id: 'cs', url: 'https://checkout.example/region' }; } } } };
	await Billing.checkout(account._id, null, { plan: 'team', seats: 2, currency: 'other' }, { stripe });
	assert.deepEqual(payment[0].line_items, [{ price: 'price_team', quantity: 2 }]);
	assert.equal(payment[0].currency, currency);
	assert.deepEqual(payment[0].adaptive_pricing, { enabled: false });
	assert.deepEqual(payment[0].automatic_tax, { enabled: true });
	const usage = { libraries: 0, snippets: 0, machines: 0, people: 1, invitations: 0 };
	const locals = Billing.locals(account, { role: 'owner' }, usage);
	const page = pug.renderFile('views/ajax/subscription.pug', locals);
	assert.ok(page.includes(symbol + '4/user/month') && page.includes(symbol + '8/user/month') && page.includes(symbol + '0'));
	assert.ok(page.includes('Prices in ' + currency.toUpperCase()));
	stripe.prices.retrieve = async () => Fixture.price('team', currency === 'usd' ? 'eur' : 'usd');
	await assert.rejects(Billing.checkout(account._id, null, { plan: 'team', seats: 2 }, { stripe }), error => error.code === 'billing_mismatch');
	assert.equal(payment.length, 1);
});

for (const region of ['us', 'eu']) test(region + ' Team offers reflect white-label availability', t => {
	Fixture.env(t, region);
	const account = { plan: 'pro', billing: { status: 'active', seat_quantity: 1 } };
	const usage = { libraries: 0, snippets: 0, machines: 0, people: 1, invitations: 0 };
	const locals = Billing.locals(account, { role: 'owner' }, usage);
	const page = pug.renderFile('views/ajax/subscription.pug', locals);
	assert.equal((page.match(/white-label branding, and custom domains/g) || []).length, region === 'us' ? 2 : 0);
	assert.match(page, /No plan user cap/);
	assert.match(page, /Change to Team/);
});

for (const [region, currency] of [['us', 'usd'], ['eu', 'eur']]) test(region + ' plan changes confirm the regional Price in Stripe Portal', async t => {
	Fixture.env(t, region);
	const account = Fixture.account(t, { stripe_subscription_id: 'sub_pro', status: 'active' });
	const subscription = { id: 'sub_pro', customer: 'cus_regional', metadata: Billing.metadata(account, 'pro'), items: { data: [{ id: 'si', price: Fixture.price('pro', currency), quantity: 1 }] } };
	const configurations = [];
	const sessions = [];
	const stripe = {
		prices: { retrieve: async id => Fixture.price(id.replace('price_', ''), currency) },
		subscriptions: { retrieve: async () => subscription },
		billingPortal: {
			configurations: { list: async () => ({ data: configurations }), create: async params => { const configuration = { id: 'portal_change', ...params }; configurations.push(configuration); return configuration; } },
			sessions: { create: async params => { sessions.push(params); return { url: 'https://billing.example/region' }; } },
		},
	};
	account.plan = 'pro';
	const params = { version: Billing.changeVersion(account), plan: 'team', seats: 2 };
	assert.equal((await Billing.change(account._id, params, { stripe })).url, 'https://billing.example/region');
	assert.equal(configurations[0].features.subscription_update.products[0].prices[0], 'price_team');
	assert.deepEqual(sessions[0].flow_data.subscription_update_confirm.items, [{ id: 'si', price: 'price_team', quantity: 2 }]);
	await Billing.change(account._id, params, { stripe });
	assert.equal(configurations.length, 1);
	stripe.prices.retrieve = async () => ({ ...Fixture.price('team', currency), tax_behavior: 'inclusive' });
	await assert.rejects(Billing.change(account._id, params, { stripe }), error => error.code === 'billing_mismatch');
	assert.equal(sessions.length, 2);
});

test('EU validates Free tracking, renewal reductions, and legacy USD subscription events', async t => {
	Fixture.env(t, 'eu');
	t.mock.method(Date, 'now', () => 150000);
	const account = Fixture.account(t, { stripe_subscription_id: 'sub_team', status: 'active', seat_quantity: 3 });
	account.plan = 'team';
	const subscription = { id: 'sub_team', customer: 'cus_regional', status: 'active', metadata: Billing.metadata(account, 'team'), items: { data: [{ price: Fixture.price('team', 'eur'), quantity: 3, current_period_start: 100, current_period_end: 200 }] } };
	const stripe = {
		prices: { retrieve: async id => Fixture.price(id.replace('price_', ''), 'eur') },
		subscriptions: { retrieve: async () => subscription, list: async () => ({ data: [] }), create: async params => { assert.deepEqual(params.items, [{ price: 'price_free', quantity: 1 }]); return { id: 'sub_free_eu' }; } },
		subscriptionSchedules: new StripeSchedule(subscription),
	};
	await Billing.change(account._id, { version: Billing.changeVersion(account), plan: 'pro', seats: 2 }, { stripe });
	const { phases } = await stripe.subscriptionSchedules.retrieve();
	assert.deepEqual(phases[1].items, [{ price: 'price_pro', quantity: 2 }]);
	account.billing.status = 'canceled';
	assert.equal(await Billing.ensureFreeSubscription(account, {}, { stripe }), 'sub_free_eu');
	const historical = { ...Fixture.price('team', 'usd'), id: 'price_original_us_team' };
	subscription.items.data[0].price = historical;
	assert.equal(Billing.planFromSubscription(subscription), 'team');
	account.billing.status = 'active';
	await assert.rejects(Billing.change(account._id, { version: Billing.changeVersion(account), plan: 'pro', seats: 2 }, { stripe }), error => error.code === 'billing_currency_mismatch');
	assert.equal(phases.length, 2);
});

test('a newer paid checkout discards a Free restoration created while it was completing', async t => {
	Fixture.env(t, 'us');
	const account = { _id: 'account', billing: { stripe_customer_id: 'customer' } };
	let attached = null;
	const canceled = [];
	t.mock.method(Account, 'exists', async () => null);
	t.mock.method(Account, 'updateOne', async (filter, update) => {
		if (update.$set) {
			assert.equal(filter.plan, 'free');
			assert.equal(filter['billing.free_restore_from'], 'sub_old_paid');
			assert.equal(filter['deletion.requested_at'], null);
			if (account.plan === 'pro') return { matchedCount: 0 };
			attached = update.$set['billing.stripe_free_subscription_id'];
			return { matchedCount: 1 };
		}
		assert.equal(filter['billing.stripe_free_subscription_id'], 'sub_free_retry');
		return { matchedCount: 0 };
	});
	const restored = { id: 'sub_free_retry', customer: 'customer', status: 'active', items: { data: [{ price: { id: 'price_free' } }] }, metadata: { ...Billing.metadata(account, 'free'), restored_from: 'sub_old_paid' } };
	const stripe = { prices: { retrieve: async () => Fixture.price('free', 'usd') }, subscriptions: {
		list: async () => ({ data: [] }),
		create: async (params, options) => {
			assert.deepEqual(params.metadata, restored.metadata);
			assert.equal(options.idempotencyKey, 'typerelay-free-account-sub_old_paid');
			account.plan = 'pro';
			account.billing.stripe_subscription_id = 'sub_new_paid';
			return restored;
		},
		cancel: async id => canceled.push(id),
		retrieve: async () => restored,
	} };
	assert.equal(await Billing.ensureFreeSubscription(account, null, { stripe, restoredFrom: 'sub_old_paid' }), null);
	assert.equal(attached, null);
	assert.deepEqual(canceled, ['sub_free_retry']);
	await Billing.processWebhook(account, { type: 'customer.subscription.created', data: { object: restored } }, stripe);
	assert.equal(attached, null);
	assert.deepEqual(canceled, ['sub_free_retry', 'sub_free_retry']);
});

test('the EU provisioner adds only missing EUR Prices to the existing products', async t => {
	Fixture.env(t, 'eu');
	const createdPrices = [];
	const products = Object.values(Billing.plans).map(plan => ({ id: 'prod_' + plan.key, default_price: 'usd_' + plan.key, metadata: StripeProvisioner.metadata(plan.key) }));
	const eurPro = { ...Fixture.price('pro', 'eur'), id: 'existing_eur_pro' };
	const stripe = {
		tax: { settings: { retrieve: async () => ({ status: 'active' }) }, registrations: { list: async () => ({ data: [{}] }) } },
		products: { list: async () => ({ data: products }), update: () => assert.fail('EU changed a shared product'), create: () => assert.fail('EU created a shared product') },
		prices: { list: async ({ product }) => ({ data: [Fixture.price(product.slice(5), 'usd'), ...(product === 'prod_pro' ? [eurPro] : [])] }), create: async params => { createdPrices.push(params); return { id: 'new_' + params.metadata.plan_key, ...params }; } },
		billingPortal: { configurations: { list: async () => ({ data: [] }), create: async () => ({ id: 'portal' }) } },
		webhookEndpoints: { list: async () => ({ data: [] }), create: async params => params },
	};
	const result = await StripeProvisioner.run(stripe);
	assert.deepEqual(result.products.map(entry => entry.price.id), ['new_free', 'existing_eur_pro', 'new_team']);
	assert.deepEqual(createdPrices.map(price => [price.currency, price.unit_amount, price.tax_behavior]), [['eur', 0, 'exclusive'], ['eur', 800, 'exclusive']]);
	assert.equal(result.webhook.url, hostedServers.eu + '/billing/webhook');
});

test('checkout retries and cancellation release only completed sessions with terminal subscriptions', async t => {
	Fixture.env(t, 'us');
	const account = Fixture.account(t, { checkout: { session_id: 'cs_old' } });
	const subscription = { id: 'sub_old', status: 'incomplete' };
	const stripe = {
		prices: { retrieve: async () => Fixture.price('team', 'usd') },
		subscriptions: { retrieve: async id => { assert.equal(id, subscription.id); return subscription; } },
		checkout: { sessions: {
			retrieve: async id => ({ id, status: 'complete', subscription: subscription.id }),
			create: async () => ({ id: 'cs_new', url: 'https://checkout.example/new' }),
		} },
	};
	const updates = [];
	Account.updateOne.mock.mockImplementation(async (filter, update) => {
		updates.push(filter);
		if (filter['billing.checkout.session_id'] && account.billing.checkout?.session_id !== filter['billing.checkout.session_id']) return { matchedCount: 0 };
		account.billing.checkout = update.$set['billing.checkout'];
		return { matchedCount: 1 };
	});
	await assert.rejects(Billing.checkout(account._id, null, { plan: 'team' }, { stripe }), error => error.code === 'checkout_pending');
	await assert.rejects(Billing.cancelCheckout(account._id, { stripe, version: Billing.cancellationVersion(account.billing.checkout) }), error => error.code === 'checkout_complete');
	assert.equal(updates.length, 0);
	subscription.status = 'incomplete_expired';
	assert.equal(await Billing.checkout(account._id, null, { plan: 'team' }, { stripe }), 'https://checkout.example/new');
	assert.equal(updates[0]['billing.checkout.session_id'], 'cs_old');
	assert.equal(account.billing.checkout.session_id, 'cs_new');
	subscription.status = 'canceled';
	await Billing.cancelCheckout(account._id, { stripe, version: Billing.cancellationVersion(account.billing.checkout) });
	assert.equal(updates.at(-1)['billing.checkout.session_id'], 'cs_new');
	assert.equal(account.billing.checkout, null);
});

test('delayed terminal webhooks can release only their associated checkout reservation', async t => {
	Fixture.env(t, 'us');
	const account = Fixture.account(t, { checkout: { session_id: 'cs_new' } });
	const old = { id: 'sub_old', customer: account.billing.stripe_customer_id, metadata: Billing.metadata(account, 'team'), status: 'canceled', items: { data: [{ price: Fixture.price('team', 'usd'), quantity: 1 }] } };
	const checkout = { id: 'cs_new', subscription: 'sub_new' };
	const stripe = { checkout: { sessions: { retrieve: async id => { assert.equal(id, checkout.id); return checkout; } } }, subscriptions: { retrieve: async () => old } };
	const deleted = { type: 'customer.subscription.deleted', data: { object: old } };
	await Billing.processWebhook(account, deleted, stripe);
	await Billing.processWebhook(account, { type: 'checkout.session.completed', data: { object: { id: 'cs_old', subscription: old.id } } }, stripe);
	assert.equal(Account.updateOne.mock.callCount(), 0);
	checkout.subscription = old.id;
	await Billing.processWebhook(account, deleted, stripe);
	assert.deepEqual(Account.updateOne.mock.calls.map(call => call.arguments), [[{ _id: account._id, 'billing.checkout.session_id': checkout.id }, { $set: { 'billing.checkout': null } }]]);
});

test('an incomplete or canceled checkout retains the unexpired no-card trial until paid activation', async t => {
	Fixture.env(t, 'us');
	const ends = new Date(Date.now() + 86400000);
	const account = Fixture.account(t, { status: 'trialing', trial_source: 'no_card', trial_ends_at: ends, checkout: { session_id: 'cs' } });
	account.plan = 'free';
	const sub = { id: 'sub', customer: account.billing.stripe_customer_id, metadata: Billing.metadata(account, 'team'), status: 'incomplete', items: { data: [{ price: Fixture.price('team', 'usd'), quantity: 1 }] } };
	const stripe = { checkout: { sessions: { retrieve: async () => ({ subscription: sub.id }) } } };
	await Billing.applySubscription(account, sub, { stripe });
	assert.equal(Account.updateOne.mock.callCount(), 0);
	await Billing.applySubscription(account, { ...sub, status: 'incomplete_expired' }, { stripe });
	assert.equal(Account.updateOne.mock.callCount(), 1);
	account.billing.stripe_subscription_id = sub.id;
	await Billing.processWebhook(account, { type: 'customer.subscription.deleted', data: { object: sub } }, stripe);
	assert.equal(Account.updateOne.mock.calls.at(-1).arguments[1].$unset['billing.stripe_subscription_id'], '');
	assert.ok(Billing.entitlements(account).trial);
	assert.equal(account.billing.trial_ends_at, ends);
	await Billing.applySubscription(account, { ...sub, status: 'active' }, { stripe });
	assert.equal(Billing.entitlements(account).plan, 'team');
	assert.equal(Billing.entitlements(account).trial, false);
});

test('subscription controls follow the billed plan while limits reflect access overrides', t => {
	Fixture.env(t, 'us');
	const usage = { libraries: 0, snippets: 0, machines: 0, people: 1, invitations: 0 };
	const render = (plan, override) => {
		const account = { plan, billing: plan === 'free' ? {} : { status: 'active', stripe_subscription_id: 'sub_paid', seat_quantity: 2 }, admin_override: { plan: override } };
		const locals = Billing.locals(account, { role: 'owner' }, usage);
		assert.equal(locals.entitlements.plan, override);
		assert.equal(locals.plan, plan);
		assert.equal(locals.trialAvailable, false);
		return pug.renderFile('views/ajax/subscription.pug', locals) + pug.renderFile('views/ajax/trial-button.pug', locals);
	};
	const paid = render('pro', 'free');
	assert.match(paid, /data-billing-portal/);
	assert.match(paid, /data-billing-change[^>]*data-plan="pro"/);
	assert.match(paid, /Access set by administrator<\/th><td>Free/);
	assert.doesNotMatch(paid, /data-(checkout-plan|billing-checkout|start-trial)|Upgrade to Pro/);
	assert.doesNotMatch(render('free', 'free'), /data-start-trial/);
	const free = render('free', 'team');
	assert.match(free, /data-checkout-plan="pro"/);
	assert.match(free, /Access set by administrator<\/th><td>Team/);
	assert.doesNotMatch(free, /data-(billing-change|billing-portal|start-trial)/);
});

test('unpaid subscriptions retain their identity and recover through the billing portal', async t => {
	Fixture.env(t, 'us');
	const account = Fixture.account(t, { status: 'unpaid', stripe_subscription_id: 'sub_unpaid' });
	account.plan = 'free';
	const usage = { libraries: 0, snippets: 0, machines: 0, people: 1, invitations: 0 };
	const locals = Billing.locals(account, { role: 'owner' }, usage);
	const page = pug.renderFile('views/ajax/subscription.pug', locals);
	assert.match(page, /data-billing-portal/);
	assert.doesNotMatch(page, /data-(checkout-plan|billing-checkout|start-trial)/);
	assert.match(pug.renderFile('views/ajax/trial-button.pug', locals), /Review payment/);
	await assert.rejects(Billing.checkout(account._id, null, { plan: 'team' }, { stripe: {} }), { code: 'subscription_active' });
	await assert.rejects(Billing.startTrial(account._id), { code: 'trial_unavailable' });
	const subscription = { id: 'sub_unpaid', customer: account.billing.stripe_customer_id, metadata: Billing.metadata(account, 'team'), status: 'active', items: { data: [{ price: Fixture.price('team', 'usd'), quantity: 1 }] } };
	await assert.rejects(Billing.applySubscription(account, { ...subscription, id: 'sub_other' }), { code: 'billing_mismatch' });
	assert.equal(Account.updateOne.mock.callCount(), 0);
	await Billing.processWebhook(account, { type: 'customer.subscription.updated', data: { object: subscription } }, { subscriptions: { retrieve: async id => { assert.equal(id, 'sub_unpaid'); return subscription; } } });
	assert.equal(account.billing.stripe_subscription_id, 'sub_unpaid');
	assert.equal(account.plan, 'team');
});

test('a subscription becoming unpaid before checkout reservation closes the new checkout', async t => {
	Fixture.env(t, 'us');
	const account = Fixture.account(t);
	const expired = [];
	const stripe = { prices: { retrieve: async () => Fixture.price('team', 'usd') }, checkout: { sessions: {
		create: async () => { Object.assign(account.billing, { status: 'unpaid', stripe_subscription_id: 'sub_unpaid' }); return { id: 'cs_late' }; },
		expire: async id => expired.push(id),
	} } };
	await assert.rejects(Billing.checkout(account._id, null, { plan: 'team' }, { stripe }), { code: 'checkout_pending' });
	assert.deepEqual(expired, ['cs_late']);
	assert.equal(Account.updateOne.mock.callCount(), 0);
});

test('reviewed plan, seats and billing revision must still match before a subscription change', async t => {
	Fixture.env(t, 'us');
	const account = Fixture.account(t, { stripe_subscription_id: 'sub_team', status: 'active', seat_quantity: 2, revision: 4 });
	account.plan = 'team';
	const stripe = { subscriptions: { retrieve: async () => assert.fail('stale requests must not reach Stripe') } };
	for (const version of [undefined, Billing.changeVersion({ ...account, plan: 'pro' }), Billing.changeVersion({ ...account, billing: { ...account.billing, seat_quantity: 1 } }), Billing.changeVersion({ ...account, billing: { ...account.billing, revision: 3 } })]) {
		await assert.rejects(Billing.change(account._id, { version, plan: 'pro', seats: 3 }, { stripe }), { code: 'billing_changed', status: 409 });
	}
	account.plan = 'pro';
	const version = Billing.changeVersion(account);
	for (const [plan, quantity] of [['team', 2], ['pro', 4]]) {
		stripe.subscriptions.retrieve = async () => ({ id: 'sub_team', customer: 'cus_regional', metadata: Billing.metadata(account, plan), items: { data: [{ id: 'si', price: Fixture.price(plan, 'usd'), quantity }] } });
		await assert.rejects(Billing.change(account._id, { version, plan: 'pro', seats: 3 }, { stripe }), { code: 'billing_changed', status: 409 });
	}
});

test('checkout defaults only an omitted plan to Pro and rejects invalid plans before account or Stripe access', async t => {
	Fixture.env(t, 'us');
	const account = Fixture.account(t);
	const stripe = { prices: { retrieve: async () => Fixture.price('pro', 'usd') }, checkout: { sessions: { create: async params => ({ id: 'cs', url: params.line_items[0].price }) } } };
	for (const plan of ['other', 'free', '', null, ['team']]) await assert.rejects(Billing.checkout(account._id, null, { plan }, { stripe }), { status: 400, code: 'invalid_plan' });
	assert.equal(Billing.account.mock.callCount(), 0);
	assert.equal(await Billing.checkout(account._id, null, {}, { stripe }), 'price_pro');
});

test('a plan override blocks trial start even when applied during the transaction', async t => {
	Fixture.env(t, 'us');
	const account = Fixture.account(t, { helpmonks_sequence: { status: 'completed' } });
	account.plan = 'free';
	account.admin_override = { plan: 'free' };
	const transaction = t.mock.method(mongoose.connection, 'transaction', async action => action({}));
	const start = () => Billing.startTrial(account._id);
	await assert.rejects(start(), { code: 'trial_unavailable' });
	assert.equal(transaction.mock.callCount(), 0);
	account.admin_override = { limits: { people: 3 } };
	assert.ok(Billing.locals(account, { role: 'owner' }).trialAvailable);
	const write = t.mock.method(Account, 'findOneAndUpdate', filter => {
		assert.equal(filter['admin_override.plan'], null);
		return { lean: async () => null };
	});
	await assert.rejects(start(), { code: 'trial_unavailable' });
	assert.equal(write.mock.callCount(), 1);
});

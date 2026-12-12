import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Account } from '../model/index.js';
import { AccountAccess } from '../services/account_access.js';
import { Billing } from '../services/billing.js';
import { StripeSchedule } from './stripe-schedule.js';

for (const path of ['retry', 'cancel', 'external', 'external-cancel', 'seats', 'price', 'deadline', 'edited', 'edited-cancel', 'removed', 'removed-cancel', 'removed-after-confirmation', 'cancel-end', 'cancel-end-cancel', 'changed-start', 'changed-seats', 'replayed', 'draft-cancel-end', 'expired-edited', 'draft-changed-during-check']) test('interrupted schedule creation: ' + path, async t => {
	let now = 150000;
	t.mock.method(Date, 'now', () => now);
	t.mock.method(Billing, 'enabled', () => true);
	const account = new Account({ plan: 'team', billing: { status: 'active', seat_quantity: 5, stripe_customer_id: 'cus', stripe_subscription_id: 'sub' } });
	const subscription = { id: 'sub', customer: 'cus', status: 'active', schedule: null, metadata: Billing.metadata(account, 'team'), items: { data: [{ price: { id: 'current' }, quantity: 5, current_period_start: 100, current_period_end: 200 }] } };
	const { schedule } = new StripeSchedule(subscription);
	schedule.created = 99;
	t.mock.method(Billing, 'account', async () => account.toObject());
	t.mock.method(Billing, 'planFromSubscription', () => 'team');
	t.mock.method(Billing, 'configuredPrice', async () => ({ id: 'renewal' }));
	t.mock.method(Billing, 'validateChangeUsage', async () => {});
	t.mock.method(AccountAccess, 'acquire', async () => {});
	t.mock.method(AccountAccess, 'write', async (_, action) => action({}));
	t.mock.method(Account, 'updateOne', async (_, update) => {
		for (const [field, value] of Object.entries(update.$set)) account.set(field, value);
		for (const field of Object.keys(update.$unset || {})) account.set(field, undefined);
		return { matchedCount: 1 };
	});
	let key;
	let failEvents = true;
	let updates = 0;
	let releases = 0;
	const stripe = { subscriptions: { retrieve: async () => {
		if (path === 'draft-changed-during-check' && account.billing.scheduled_change?.schedule_id) schedule.end_behavior = 'cancel';
		if (path === 'expired-edited' && account.billing.scheduled_change?.schedule_id) {
			schedule.metadata = { typerelay_change: key };
			now = 200000;
		}
		return subscription;
	} }, subscriptionSchedules: {
		create: async (params, options) => {
			assert.equal(params.from_subscription, 'sub');
			assert.equal(account.billing.scheduled_change.request.key, options.idempotencyKey);
			assert.equal(account.billing.scheduled_change.pending, true);
			if (!key) key = options.idempotencyKey;
			assert.equal(options.idempotencyKey, key);
			subscription.schedule = schedule.id;
			throw new Error('schedule already attached');
		},
		retrieve: async () => schedule,
		update: async (id, params, options) => {
			assert.equal(account.billing.scheduled_change.schedule_id, id);
			assert.equal(options.idempotencyKey, 'configure-' + key);
			assert.equal(params.phases[1].items[0].quantity, 2);
			Object.assign(schedule, structuredClone(params));
			updates++;
			if (path === 'replayed') {
				schedule.phases.pop();
				return params;
			}
			throw new Error('update response lost');
		},
		release: async (id, _, options) => {
			assert.equal(account.billing.scheduled_change.schedule_id, id);
			assert.equal(options.idempotencyKey, 'release-' + key);
			schedule.status = 'released';
			releases++;
			if (path === 'cancel') throw new Error('release response lost');
		},
	}, events: { list: async function* () {
		if (failEvents) throw new Error('event unavailable');
		yield { request: { idempotency_key: path.startsWith('external') ? 'another-operation' : key }, data: { object: schedule } };
	} } };
	const change = () => Billing.change(account._id, { version: Billing.changeVersion(account), plan: 'pro', seats: 2 }, { stripe });
	const cancel = () => Billing.cancelChange(account._id, { stripe, version: Billing.cancellationVersion(account.billing.scheduled_change) });
	await assert.rejects(change(), /event unavailable/);
	assert.equal(account.billing.scheduled_change.schedule_id, undefined);
	failEvents = false;
	if (path === 'retry') {
		await assert.rejects(change(), /update response lost/);
		now = 201000;
		subscription.items.data[0].quantity = 2;
		assert.equal((await change()).scheduled_change.pending, false);
		assert.equal(updates, 1);
		assert.equal(releases, 0);
	} else if (path === 'cancel') {
		await assert.rejects(cancel(), /release response lost/);
		assert.equal((await cancel()).canceled, true);
		assert.equal(releases, 1);
		assert.equal(updates, 0);
	} else if (['removed', 'removed-cancel', 'removed-after-confirmation', 'cancel-end', 'cancel-end-cancel', 'changed-start', 'changed-seats'].includes(path)) {
		await assert.rejects(change(), /update response lost/);
		if (path === 'removed-after-confirmation') assert.equal((await change()).scheduled_change.pending, false);
		if (path.startsWith('removed')) schedule.phases.pop();
		if (path.startsWith('cancel-end')) schedule.end_behavior = 'cancel';
		if (path === 'changed-start') schedule.phases[0].start_date++;
		if (path === 'changed-seats') schedule.phases[0].items[0].quantity++;
		if (path.endsWith('-cancel')) assert.equal((await cancel()).canceled, false);
		else await assert.rejects(change(), error => error.code === 'billing_change_scheduled');
		assert.equal(updates, 1);
		assert.equal(releases, 0);
	} else if (['replayed', 'draft-cancel-end', 'expired-edited', 'draft-changed-during-check'].includes(path)) {
		if (path === 'draft-cancel-end') schedule.end_behavior = 'cancel';
		await assert.rejects(change(), error => error.status === 409);
		assert.equal(updates, path === 'replayed' ? 1 : 0);
		assert.equal(releases, 0);
	} else if (path.startsWith('edited')) {
		schedule.phases.push({ items: [{ price: 'manual', quantity: 9 }] });
		if (path === 'edited-cancel') {
			const result = await cancel();
			assert.equal(result.canceled, false);
			assert.match(result.warning, /Stripe/);
			assert.equal(schedule.phases.at(-1).items[0].quantity, 9);
		} else await assert.rejects(change(), /changed in Stripe/);
		assert.equal(releases + updates, 0);
	} else if (['seats', 'price', 'deadline'].includes(path)) {
		if (path === 'seats') subscription.items.data[0].quantity++;
		if (path === 'price') subscription.items.data[0].price.id = 'another-price';
		if (path === 'deadline') now = 200000;
		await assert.rejects(change(), error => error.code === 'billing_change_expired');
		assert.equal(releases, 1);
		assert.equal(updates, 0);
	} else {
		if (path === 'external-cancel') assert.equal((await cancel()).canceled, false);
		else await assert.rejects(change(), /Another Stripe schedule/);
		assert.equal(updates + releases, 0);
	}
	if (path !== 'retry') assert.equal(account.billing.scheduled_change?.plan, undefined);
});

test('initial Free retry adopts only the owned zero-price subscription after a lost response', async t => {
	t.mock.property(process, 'env', { ...process.env, STRIPE_SECRET_KEY: 'test', STRIPE_FREE_PRICE_ID: 'price_free' });
	t.mock.method(Billing, 'enabled', () => true);
	t.mock.method(Billing, 'configuredPrice', async () => ({ id: 'price_free' }));
	const account = { _id: 'account', billing: { stripe_customer_id: 'customer' } };
	let confirmed;
	t.mock.method(Account, 'updateOne', async (filter, update) => {
		assert.equal(filter['billing.free_restore_from'], 'initial');
		confirmed = update.$set['billing.stripe_free_subscription_id'];
		return { matchedCount: 1 };
	});
	let created;
	let creates = 0;
	const metadata = { ...Billing.metadata(account, 'free'), restored_from: 'initial' };
	const stripe = { subscriptions: {
		list: async () => ({ data: [{ id: 'paid', metadata, items: { data: [{ price: { id: 'price_paid' } }] } }, ...(created ? [created] : [])] }),
		create: async (params, options) => {
			assert.equal(options.idempotencyKey, 'typerelay-free-account-initial');
			assert.deepEqual(params.metadata, metadata);
			creates++;
			created = { id: 'owned', metadata, items: { data: [{ price: { id: 'price_free' } }] } };
			throw new Error('response lost');
		},
	} };
	const attempt = () => Billing.ensureFreeSubscription(account, null, { restoredFrom: 'initial', stripe });
	await assert.rejects(attempt(), /response lost/);
	assert.equal(await attempt(), 'owned');
	assert.equal(confirmed, 'owned');
	assert.equal(creates, 1);
});

for (const [method, field, identity] of [
	['cancelCheckout', 'checkout', id => ({ session_id: id })],
	['cancelChange', 'scheduled_change', id => ({ request: { key: id } })],
	['cancelChange', 'scheduled_change', id => ({ schedule_id: id })],
]) test(`stale or missing ${method} version cannot cancel a replacement by ${Object.keys(identity('old'))[0]}`, async t => {
	const item = id => ({ plan: 'pro', seat_quantity: 2, ...identity(id) });
	t.mock.method(Billing, 'enabled', () => true);
	t.mock.method(Billing, 'account', async () => ({ _id: 'account', billing: { [field]: item('replacement') } }));
	t.mock.method(Billing, 'stripe', () => assert.fail('Stripe reached'));
	t.mock.method(Account, 'updateOne', () => assert.fail('replacement updated'));
	for (const version of [undefined, Billing.cancellationVersion(item('old'))]) await assert.rejects(Billing[method]('account', { version }), error => error.status === 409 && error.code === 'billing_changed');
});

for (const edit of ['unchanged', 'future phase', 'not current', 'cancellation', 'different account', 'other subscription', 'inactive', 'other quantity', 'other price']) test('renewal checks the latest schedule before release: ' + edit, async t => {
	const account = { _id: 'account', plan: 'team', billing: { stripe_customer_id: 'cus', stripe_subscription_id: 'sub', status: 'active', seat_quantity: 5, scheduled_change: { plan: 'pro', price_id: 'new', seat_quantity: 2, schedule_id: 'sched', effective_at: new Date(200000) } } };
	const subscription = { id: 'sub', customer: 'cus', status: 'active', schedule: { id: 'sched' }, metadata: Billing.metadata(account, 'pro'), items: { data: [{ price: { id: 'new' }, quantity: 2 }] } };
	const schedule = { id: 'sched', customer: { id: 'cus' }, subscription: { id: 'sub' }, status: 'active', end_behavior: 'release', current_phase: { start_date: 200 }, phases: [{ start_date: 100 }, { start_date: 200, metadata: { ...subscription.metadata }, items: [{ price: { id: 'new' }, quantity: 2 }] }] };
	if (edit === 'future phase') schedule.phases.push({ start_date: 300, items: [{ price: 'another', quantity: 3 }] });
	if (edit === 'not current') schedule.current_phase.start_date = 100;
	if (edit === 'cancellation') schedule.end_behavior = 'cancel';
	if (edit === 'different account') schedule.phases[1].metadata.account_id = 'another';
	if (edit === 'other subscription') schedule.subscription = 'another';
	if (edit === 'inactive') schedule.status = 'released';
	if (edit === 'other quantity') schedule.phases[1].items[0].quantity++;
	if (edit === 'other price') schedule.phases[1].items[0].price.id = 'another';
	t.mock.method(Billing, 'planFromSubscription', () => 'pro');
	t.mock.method(Billing, 'enabled', () => false);
	const writes = t.mock.method(Account, 'updateOne', async () => ({ matchedCount: 1 }));
	const stripe = { subscriptionSchedules: { retrieve: t.mock.fn(async () => schedule), release: t.mock.fn() } };
	await Billing.applySubscription(account, subscription, { stripe });
	assert.deepEqual(stripe.subscriptionSchedules.retrieve.mock.calls[0].arguments, ['sched']);
	assert.equal(stripe.subscriptionSchedules.release.mock.callCount(), edit === 'unchanged' ? 1 : 0);
	assert.equal(account.billing.seat_quantity, 2);
	assert.deepEqual(writes.mock.calls.at(-1).arguments, [{ _id: 'account', 'billing.scheduled_change.schedule_id': 'sched' }, { $set: { 'billing.scheduled_change': null } }]);
});

import Stripe from 'stripe';
import { hostedServers } from '../public/server-region.js';
import { AccountAccess } from './account_access.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mongoose, Account, Device, Library, Member, Snippet, Ticket, User } from '../model/index.js';
import { Helpmonks } from './helpmonks.js';
import { Support } from './support.js';
import { WhiteLabel } from './white_label.js';

export class Billing {
	static catalogName = 'typerelay_2026';
	static catalogVersion = '2026-10';
	static stripeClient = null;
	static reviewFields = '+billing.scheduled_change.schedule_id +billing.scheduled_change.request +billing.checkout.session_id';
	static plans = {
		free: { key: 'free', name: 'Free', rank: 0, price: 0, seats: 1, limits: { people: 1, snippets: 250, libraries: 1, machines: 1 }, capabilities: { sso: false, api: false, mcp: false, sharing: false, team: false, white_label: false, sync: true, dynamic_extensions: true } },
		pro: { key: 'pro', name: 'Pro', rank: 1, price: 4, seats: 1, limits: { people: 5, snippets: 0, libraries: 0, machines: 0 }, capabilities: { sso: true, api: true, mcp: true, sharing: true, team: true, white_label: false, sync: true, dynamic_extensions: true } },
		team: { key: 'team', name: 'Team', rank: 2, price: 8, seats: 1, limits: { people: 0, snippets: 0, libraries: 0, machines: 0 }, capabilities: { sso: true, api: true, mcp: true, sharing: true, team: true, white_label: true, sync: true, dynamic_extensions: true } },
	};

	static hosted() {
		if (process.env.TYPERELAY_HOSTED_EDITION === 'true') return true;
		try { return Object.values(hostedServers).includes(new URL(process.env.APP_URL || '').origin); } catch { return false; }
	}

	static enabled() { return Billing.hosted() && process.env.BILLING_ENABLED === 'true'; }
	static trialDays() { return 7; }
	static currency(origin = process.env.APP_URL) {
		try { return new URL(origin).origin === hostedServers.eu ? 'eur' : 'usd'; } catch { return 'usd'; }
	}
	static async configuredPrice(stripe, plan) {
		const id = Billing.priceId(plan);
		if (!id) throw Billing.error(503, `${Billing.plans[plan].name} Stripe Price is not configured`, 'billing_unavailable');
		const price = await stripe.prices.retrieve(id);
		const version = price.metadata?.catalog_version;
		const validVersion = version === Billing.catalogVersion || (plan === 'free' && price.currency === 'usd' && version === '2026-09');
		if (!price.active || !validVersion || price.metadata?.catalog !== Billing.catalogName || price.metadata?.plan_key !== plan || !Billing.regionalPrice(price, plan, Billing.currency())) throw Billing.error(503, 'Stripe Price does not match the current Typerelay plan', 'billing_mismatch');
		return price;
	}
	static regionalPrice(price, plan, currency) {
		return price.currency === currency && price.unit_amount === Billing.plans[plan].price * 100 && price.billing_scheme === 'per_unit' && price.tax_behavior === 'exclusive' && price.recurring?.interval === 'month' && price.recurring?.interval_count === 1 && price.recurring?.usage_type === 'licensed';
	}
	static priceId(plan) { return process.env[`STRIPE_${String(plan).toUpperCase()}_PRICE_ID`] || ''; }
	static portalConfig() { return process.env.STRIPE_PORTAL_CONFIG_ID || ''; }

	static stripe() {
		if (!Billing.stripeClient) {
			if (!process.env.STRIPE_SECRET_KEY) throw Billing.error(503, 'Stripe is not configured', 'billing_unavailable');
			Billing.stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2026-08-26.dahlia', maxNetworkRetries: 2, timeout: 15000 });
		}
		return Billing.stripeClient;
	}

	static error(status, message, code = '', details = null) {
		const error = new Error(message);
		error.status = status;
		error.code = code;
		error.details = details;
		return error;
	}

	static entitlements(account, now = new Date()) {
		const base = Billing.baseEntitlements(account, now);
		const override = account?.admin_override;
		const result = override?.plan ? { ...Billing.plans[override.plan], plan: override.plan, billing_enabled: base.billing_enabled, trial: false } : { ...base };
		result.limits = { ...result.limits };
		for (const key of ['people', 'snippets', 'libraries', 'machines']) if (Number.isSafeInteger(override?.limits?.[key]) && override.limits[key] >= 0) result.limits[key] = override.limits[key];
		result.admin_override = Boolean(override?.plan || Object.values(override?.limits || {}).some(value => value !== null && value !== undefined));
		return result;
	}
	static baseEntitlements(account, now = new Date()) {
		if (!Billing.enabled()) return { ...Billing.plans.team, plan: 'team', trial: false, billing_enabled: false, limits: { people: 0, snippets: 0, libraries: 0, machines: 0 } };
		const billing = account?.billing || {};
		const trialEnds = billing.trial_ends_at ? new Date(billing.trial_ends_at) : null;
		const noCardTrial = billing.status === 'trialing' && billing.trial_source === 'no_card' && trialEnds && trialEnds > now;
		if (noCardTrial) return { ...Billing.plans.pro, plan: 'pro', trial: true, billing_enabled: true, trial_ends_at: trialEnds };
		const status = billing.status || 'incomplete';
		const stored = ['active', 'past_due', 'trialing'].includes(status) && ['pro', 'team'].includes(account?.plan) ? account.plan : 'free';
		return { ...Billing.plans[stored], plan: stored, trial: false, billing_enabled: true, trial_ends_at: trialEnds };
	}

	static trackingContext(account, entitlements, now = new Date()) {
		const { plan, billing_enabled } = entitlements;
		const { status, trial_ends_at } = account.billing || {};
		const workspace_id = String(account._id);
		const context = { plan, workspace_id };
		if (!billing_enabled) return context;
		const verified = { ...context, billing_account_id: workspace_id, billing_verified_at: now.toISOString() };
		const hasPaidPlan = ['pro', 'team'].includes(account.plan);
		const isTrial = status === 'trialing' && new Date(trial_ends_at) > now;
		if (isTrial) return { ...verified, is_paid: false, is_trial: true };
		if (hasPaidPlan && ['active', 'past_due'].includes(status)) return { ...verified, is_paid: true, is_trial: false };
		if (plan === 'free' || (!hasPaidPlan && account.admin_override?.plan)) return { ...verified, is_paid: false, is_trial: false };
		return context;
	}

	static trialText(account, now = new Date()) {
		const ends = account?.billing?.trial_ends_at ? new Date(account.billing.trial_ends_at) : null;
		if (!ends || !Number.isFinite(ends.getTime())) return 'Trial';
		const days = Math.max(0, Math.ceil((ends - now) / 86400000));
		return days === 0 ? 'Trial ends today' : `Trial ends in ${days} day${days === 1 ? '' : 's'}`;
	}

	static metadata(account, plan) {
		return { catalog: Billing.catalogName, catalog_version: Billing.catalogVersion, account_id: String(account._id), plan_key: plan };
	}

	static async account(id, session = null, secrets = false) {
		let query = Support.transactionRead(Account.findById(id).session(session || null), session);
		if (secrets) query = query.select(`+billing.external_schedule_id +billing.stripe_customer_id +billing.stripe_subscription_id +billing.stripe_free_subscription_id ${Billing.reviewFields} +white_label.cloudflare_hostname_id +white_label.logo.storage_key +white_label.favicon.storage_key +white_label.login_logo.storage_key`);
		const account = await query.lean();
		if (account) AccountAccess.assert(account);
		return account;
	}

	static assertCapability(ctx, capability, message = '') {
		if (ctx?.entitlements?.capabilities?.[capability]) return;
		throw Billing.error(403, message || `${Billing.plans.team.name} or Pro access required`, 'plan_required', { capability, upgrade_url: '/#settings-subscription' });
	}

	static assertApi(ctx) { Billing.assertCapability(ctx, 'api', 'API and MCP access require Pro or Team'); }
	static assertTeam(ctx, capability = 'team') { Billing.assertCapability(ctx, capability, 'Pro or Team plan required'); }

	static seatCapacity(account, entitlements = Billing.entitlements(account)) {
		if (account?.admin_override?.plan || account?.admin_override?.limits?.people != null || !entitlements.billing_enabled) return entitlements.limits.people;
		if (entitlements.plan === 'free') return 1;
		const purchased = Number(account?.billing?.seat_quantity);
		let capacity = entitlements.trial ? Billing.plans.pro.limits.people : Number.isSafeInteger(purchased) && purchased > 0 ? purchased : 1;
		// Existing Team records predate included_seats; their non-current price retained the five-seat base tier.
		if (entitlements.plan === 'team') capacity = Math.max(capacity, account.billing?.included_seats ?? (account.billing?.price_id && account.billing.price_id !== Billing.priceId('team') ? 5 : 1));
		if (entitlements.limits.people) capacity = Math.min(capacity, entitlements.limits.people);
		if (account?.billing?.checkout?.seat_quantity) capacity = Math.min(capacity, account.billing.checkout.seat_quantity);
		const scheduled = account?.billing?.scheduled_change;
		if (scheduled?.plan && Number.isSafeInteger(scheduled.seat_quantity) && scheduled.seat_quantity > 0) capacity = Math.min(capacity, scheduled.seat_quantity, Billing.plans[scheduled.plan].limits.people || Infinity);
		return capacity;
	}

	static async activeLibraryIds(accountId, session) {
		const libraries = await Support.transactionRead(Library.find({ account: accountId, state: 'active' }).select('_id').session(session || null).lean(), session);
		return libraries.map(library => library._id);
	}

	static snippetCount(accountId, libraryIds, session) {
		return Snippet.countDocuments({ account: accountId, library: { $in: libraryIds }, state: 'active' }).session(session || null);
	}

	// Confirmed invitations have no pending sends. Older counters used a seven-day expiry from the last send.
	static inviteLifetime = 7 * 86400000;
	static sendTimeout = 10 * 60000;
	static invitationReserved = { $switch: {
		branches: [
			{ case: { $isArray: '$data.pending_sends' }, then: { $gt: [{ $max: '$data.pending_sends.until' }, '$$NOW'] } },
			{ case: { $isNumber: '$data.pending_sends' }, then: { $and: [
				{ $gt: ['$data.pending_sends', 0] },
				{ $gt: ['$expires', { $add: ['$$NOW', Billing.inviteLifetime - Billing.sendTimeout] }] },
			] } },
		],
		default: true,
	} };

	static async usage(accountId, session = null) {
		const activeLibraries = await Billing.activeLibraryIds(accountId, session);
		const [snippets, people, invitations, machines] = await Promise.all([
			Billing.snippetCount(accountId, activeLibraries, session),
			Member.countDocuments({ account: accountId }).session(session || null),
			Ticket.countDocuments({ account: accountId, kind: 'invite', $expr: Billing.invitationReserved, expires: { $gt: new Date() } }).session(session || null),
			Device.countDocuments({ account: accountId, revoked: false, client_type: { $ne: 'browser' } }).session(session || null),
		].map(query => Support.transactionRead(query, session)));
		return { libraries: activeLibraries.length, snippets, people, invitations, machines };
	}

	static async memberAllowed(account, member, session = null) {
		if (!member) return false;
		if (member.role === 'owner') return true;
		const entitlements = Billing.entitlements(account);
		if (!entitlements.capabilities.team) return false;
		const capacity = Billing.seatCapacity(account, entitlements);
		if (!capacity) return true;
		// Retained memberships can outlive a paid plan. Keep the owner and earliest members within the effective capacity.
		const position = await Support.transactionRead(Member.countDocuments({ account: account._id, $or: [{ role: 'owner' }, { role: { $ne: 'owner' }, _id: { $lte: member._id } }] }).session(session || null), session);
		return position <= capacity;
	}

	static assertLimit(ctx, resource, current, increase = 1) {
		const limit = ctx?.entitlements?.limits?.[resource] || 0;
		if (!limit || current + increase <= limit) return;
		throw Billing.error(409, `Account allows ${limit} ${resource}`, 'plan_limit', { resource, limit, usage: current, upgrade_url: '/#settings-subscription' });
	}

	static async assertResourceIncrease(ctx, resource, increase, session = null) {
		if (increase <= 0 || !ctx.entitlements?.limits?.[resource]) return;
		const count = resource === 'libraries' ? Library.countDocuments({ account: ctx.account, state: 'active' }).session(session) : Billing.snippetCount(ctx.account, await Billing.activeLibraryIds(ctx.account, session), session);
		Billing.assertLimit(ctx, resource, await Support.transactionRead(count, session), increase);
	}

	static async assertDeviceEnrollment(ctx, session = null, client = 'typerelay-desktop') {
		if (client === 'typerelay-browser') return;
		if (!ctx.entitlements.limits.machines) return;
		const count = await Support.transactionRead(Device.countDocuments({ account: ctx.account, user: ctx.user, revoked: false, client_type: { $ne: 'browser' } }).session(session || null), session);
		Billing.assertLimit(ctx, 'machines', count, 1);
	}

	static async assertDevice(ctx, device, session = null) {
		const limit = ctx.entitlements.limits.machines;
		if (device.client_type === 'browser' || !limit) return;
		const allowed = await Support.transactionRead(Device.find({ account: ctx.account, user: ctx.user, revoked: false, client_type: { $ne: 'browser' } }).sort({ createdAt: 1, _id: 1 }).limit(limit).select('_id').session(session || null).lean(), session);
		if (allowed.some(row => Support.equal(row._id, device._id || device))) return;
		throw Billing.error(403, `Account allows ${limit} connected machine${limit === 1 ? '' : 's'}`, 'plan_limit', { resource: 'machines', limit, upgrade_url: '/#settings-subscription' });
	}

	static async assertSeatCapacity(ctx, increase = 1, session = null) {
		const account = await Billing.account(ctx.account, session);
		const entitlements = Billing.entitlements(account);
		Billing.assertTeam({ ...ctx, entitlements });
		const capacity = Billing.seatCapacity(account, entitlements);
		if (!capacity) return;
		const usage = await Billing.usage(ctx.account, session);
		if (usage.people + usage.invitations + increase <= capacity) return;
		throw Billing.error(409, `Account allows ${capacity} people, including pending invitations`, 'plan_limit', { resource: 'people', limit: capacity, usage: usage.people + usage.invitations, upgrade_url: '/#settings-subscription' });
	}

	static async owner(accountId, session = null) {
		const member = await Support.transactionRead(Member.findOne({ account: accountId, role: 'owner' }).session(session), session).lean();
		return member ? Support.transactionRead(User.findById(member.user).session(session), session).lean() : null;
	}

	static async ensureCustomer(account, user, options = {}) {
		if (account?.billing?.stripe_customer_id) return account.billing.stripe_customer_id;
		if (!user?.email || !user?.name) throw new Error('Account owner email and name are required');
		const stripe = options.stripe || Billing.stripe();
		const params = { id: String(account._id), email: user.email, name: user.name, metadata: { ...Billing.metadata(account, account.plan || 'free'), customer_type: 'typerelay', owner_user_id: String(user._id) } };
		let customer;
		try { customer = await stripe.customers.create(params); } catch (error) {
			if ((error?.code || error?.raw?.code) !== 'resource_already_exists' && !/already exists/i.test(error?.message || '')) throw error;
			customer = await stripe.customers.retrieve(params.id);
		}
		await Account.updateOne({ _id: account._id }, { $set: { 'billing.stripe_customer_id': customer.id } });
		account.billing ||= {};
		account.billing.stripe_customer_id = customer.id;
		return customer.id;
	}

	static isFreeSubscription(subscription) {
		const price = subscription?.items?.data?.[0]?.price;
		return Boolean(price?.id && (price.id === Billing.priceId('free') || (price.metadata?.catalog === Billing.catalogName && price.metadata.plan_key === 'free' && ['usd', 'eur'].includes(price.currency) && Billing.regionalPrice(price, 'free', price.currency))));
	}

	static async ensureFreeSubscription(account, user = null, options = {}) {
		if (account?.deletion?.requested_at || account?.is_active === false) return null;
		if (!Billing.enabled() || !process.env.STRIPE_SECRET_KEY || !Billing.priceId('free')) return null;
		if (!options.restoredFrom && account?.billing?.stripe_customer_id === undefined) account = await Billing.account(account._id || account, null, true);
		if (!account || account.billing?.stripe_free_subscription_id) return account?.billing?.stripe_free_subscription_id || null;
		if (account.billing?.stripe_subscription_id && ['active', 'trialing', 'past_due'].includes(account.billing.status)) return null;
		if (!account.billing?.stripe_customer_id) user ||= await Billing.owner(account._id);
		const stripe = options.stripe || Billing.stripe();
		const customer = await Billing.ensureCustomer(account, user, { stripe });
		const price = await Billing.configuredPrice(stripe, 'free');
		const restoredFrom = options.restoredFrom;
		const metadata = Billing.metadata(account, 'free');
		if (restoredFrom) metadata.restored_from = restoredFrom;
		let previous; let after;
		do {
			const page = await stripe.subscriptions.list({ customer, status: 'active', ...(restoredFrom ? { limit: 100 } : { price: price.id, limit: 1 }), ...(after && { starting_after: after }) });
			previous = page.data.find(item => {
				const stored = item.metadata;
				return !restoredFrom || (Billing.isFreeSubscription(item) && stored?.catalog === metadata.catalog && stored.account_id === metadata.account_id && stored.plan_key === 'free' && (stored.restored_from === restoredFrom || (!stored.restored_from && ['initial', 'legacy'].includes(restoredFrom))));
			});
			after = page.has_more && page.data.at(-1)?.id;
		} while (!previous && after);
		const subscription = previous || await stripe.subscriptions.create({ customer, items: [{ price: price.id, quantity: 1 }], metadata }, restoredFrom ? { idempotencyKey: `typerelay-free-${account._id}-${restoredFrom}` } : undefined);
		if (restoredFrom) return Billing.settleFreeRestore(account, subscription.id, restoredFrom, stripe);
		await Account.updateOne({ _id: account._id }, { $set: { 'billing.stripe_free_subscription_id': subscription.id } });
		return subscription.id;
	}

	// The create response and its Stripe webhook can arrive in either order or after a new paid checkout.
	static async settleFreeRestore(account, id, restoredFrom, stripe) {
		const ownership = { _id: account._id, 'deletion.requested_at': null, plan: 'free', 'billing.free_restore_from': restoredFrom };
		const result = await Account.updateOne({ ...ownership, 'billing.free_restore_at': { $type: 'date' }, 'billing.stripe_free_subscription_id': { $in: [null, id] } }, { $set: { 'billing.stripe_free_subscription_id': id }, $unset: { 'billing.free_restore_at': '' }, $inc: { 'billing.revision': 1 } });
		if (result.matchedCount || await Account.exists({ ...ownership, 'billing.stripe_free_subscription_id': id })) return id;
		await Billing.cancelFreeSubscription({ _id: account._id, billing: { stripe_free_subscription_id: id } }, { stripe });
		return null;
	}

	static async restoreFreeSubscription(id, now = new Date(), options = {}) {
		if (!Billing.enabled() || !process.env.STRIPE_SECRET_KEY || !Billing.priceId('free')) return;
		return AccountAccess.run(id, async () => {
			const account = await Account.findOneAndUpdate({ _id: id, ...AccountAccess.available, plan: 'free', 'billing.free_restore_at': { $lte: now } }, { $set: { 'billing.free_restore_at': new Date(+now + 5 * 60000) } }, { returnDocument: 'after' }).select('+billing.stripe_customer_id +billing.stripe_free_subscription_id +billing.free_restore_from').lean();
			if (!account) return;
			if (account.billing.stripe_free_subscription_id) {
				if (account.billing.free_restore_from === 'initial') return Billing.settleFreeRestore(account, account.billing.stripe_free_subscription_id, 'initial', options.stripe || Billing.stripe());
				await Billing.cancelFreeSubscription(account, options);
			}
			return Billing.ensureFreeSubscription(account, options.user, { ...options, restoredFrom: account.billing.free_restore_from });
		});
	}

	static async restorePendingFree(now = new Date(), options = {}) {
		if (!Billing.enabled() || !process.env.STRIPE_SECRET_KEY || !Billing.priceId('free')) return;
		// Older cancellation webhooks cleared the paid reference without recording a retry.
		await Account.updateMany({ ...AccountAccess.available, plan: 'free', 'billing.status': 'canceled', 'billing.stripe_customer_id': { $type: 'string' }, 'billing.stripe_subscription_id': null, 'billing.stripe_free_subscription_id': null, 'billing.free_restore_from': null, 'billing.free_restore_at': null }, { $set: { 'billing.free_restore_from': 'legacy', 'billing.free_restore_at': now } });
		await Account.updateMany(Billing.missingInitialFree(), { $set: { 'billing.free_restore_from': 'initial', 'billing.free_restore_at': now } });
		const accounts = await Account.find({ ...AccountAccess.available, 'billing.free_restore_at': { $lte: now } }).sort({ 'billing.free_restore_at': 1 }).select('_id').limit(25).lean();
		for (const account of accounts) {
			try { await Billing.restoreFreeSubscription(account._id, now, options); }
			catch (error) { console.error(`Free subscription restore failed for ${account._id}: ${error.message}`); }
		}
	}

	static async cancelFreeSubscription(account, options = {}) {
		account = account?.billing?.stripe_free_subscription_id !== undefined ? account : await Billing.account(account._id || account, null, true);
		const id = account?.billing?.stripe_free_subscription_id;
		if (!id) return false;
		try { await (options.stripe || Billing.stripe()).subscriptions.cancel(id); } catch (error) { if ((error?.code || error?.raw?.code) !== 'resource_missing' && !/canceled/i.test(error?.message || '')) throw error; }
		await Account.updateOne({ _id: account._id, 'billing.stripe_free_subscription_id': id }, { $unset: { 'billing.stripe_free_subscription_id': '' } });
		account.billing.stripe_free_subscription_id = null;
		return true;
	}

	static missingInitialFree() {
		return { ...AccountAccess.available, plan: 'free', 'billing.stripe_subscription_id': null, 'billing.stripe_free_subscription_id': null, 'billing.free_restore_from': null, 'billing.free_restore_at': null, 'billing.status': { $ne: 'canceled' } };
	}

	static async initializeAccount(account, user, options = {}) {
		if (!Billing.enabled()) return null;
		const id = account._id || account;
		const now = new Date();
		await Account.updateOne({ _id: id, ...Billing.missingInitialFree() }, { $set: { 'billing.free_restore_from': 'initial', 'billing.free_restore_at': now } });
		return await Billing.restoreFreeSubscription(id, now, { ...options, user }) || (await Billing.account(id, null, true))?.billing?.stripe_free_subscription_id || null;
	}

	static checkoutSeats(plan, value) {
		if (!['pro', 'team'].includes(plan)) throw Billing.error(400, 'Choose Pro or Team', 'invalid_plan');
		const seats = Number(value ?? Billing.plans[plan].seats);
		const maximum = Billing.plans[plan].limits.people || 10000;
		if (!Number.isSafeInteger(seats) || seats < 1 || seats > maximum) throw Billing.error(400, `${Billing.plans[plan].name} seats must be 1–${maximum.toLocaleString('en-US')}`, 'invalid_seat_quantity');
		return seats;
	}

	static terminalSubscription(status) { return status === 'canceled' || status === 'incomplete_expired'; }

	static hasSubscription(account) {
		const billing = account?.billing;
		return Boolean(billing?.stripe_subscription_id && !Billing.terminalSubscription(billing.status));
	}

	static async closedCheckout(checkout, stripe) {
		if (checkout.status === 'expired') return true;
		if (checkout.status !== 'complete' || !checkout.subscription) return false;
		const subscription = typeof checkout.subscription === 'string' ? await stripe.subscriptions.retrieve(checkout.subscription) : checkout.subscription;
		return Billing.terminalSubscription(subscription.status);
	}

	static async releaseSubscriptionCheckout(account, subscription, options) {
		const id = account.billing?.checkout?.session_id;
		if (!id) return;
		if (options.checkoutId) {
			if (options.checkoutId !== id) return;
		} else {
			const checkout = await (options.stripe || Billing.stripe()).checkout.sessions.retrieve(id);
			if ((checkout.subscription?.id || checkout.subscription) !== subscription.id) return;
		}
		await Account.updateOne({ _id: account._id, 'billing.checkout.session_id': id }, { $set: { 'billing.checkout': null } });
	}

	static async checkout(accountId, user, input = {}, options = {}) {
		if (!Billing.enabled()) throw Billing.error(404, 'Billing is not available', 'not_found');
		const { plan = 'pro' } = input;
		const seats = Billing.checkoutSeats(plan, input.seats);
		const account = await Billing.account(accountId, null, true);
		if (account) await AccountAccess.acquire(account._id);
		if (Billing.hasSubscription(account)) throw Billing.error(409, 'Use subscription management to change an active plan', 'subscription_active');
		await Billing.validateChangeUsage(account, plan, seats);
		const stripe = options.stripe || Billing.stripe();
		if (account.billing?.checkout?.session_id) {
			const existing = await stripe.checkout.sessions.retrieve(account.billing.checkout.session_id, { expand: ['subscription'] });
			if (existing.status === 'open' && existing.currency === Billing.currency() && account.billing.checkout.plan === plan && account.billing.checkout.seat_quantity === seats) return existing.url;
			if (!await Billing.closedCheckout(existing, stripe)) throw Billing.error(409, 'Finish or cancel the existing checkout before choosing another subscription', 'checkout_pending');
			await Account.updateOne({ _id: account._id, 'billing.checkout.session_id': existing.id }, { $set: { 'billing.checkout': null } });
		}
		const price = await Billing.configuredPrice(stripe, plan);
		const customer = await Billing.ensureCustomer(account, user, { stripe });
		const metadata = Billing.metadata(account, plan);
		const suffix = randomBytes(6).toString('base64url').replace(/[^a-z]/gi, '').slice(0, 8).padEnd(8, 'x');
		const params = {
			customer,
			mode: 'subscription',
			payment_method_collection: 'always',
			line_items: [{ price: price.id, quantity: seats }],
			currency: price.currency,
			adaptive_pricing: { enabled: false },
			client_reference_id: String(account._id),
			metadata,
			subscription_data: { metadata },
			success_url: options.successUrl,
			cancel_url: options.cancelUrl,
			integration_identifier: `typerelay_${suffix}`,
			expires_at: Math.floor(Date.now() / 1000) + 1860,
		};
		Object.assign(params, { automatic_tax: { enabled: true }, tax_id_collection: { enabled: true }, customer_update: { address: 'auto', name: 'auto' } });
		const checkout = await stripe.checkout.sessions.create(params);
		try {
			await AccountAccess.write(account._id, async session => {
				const current = await Billing.account(account._id, session, true);
				if (current.billing?.checkout?.session_id || Billing.hasSubscription(current)) throw Billing.error(409, 'A checkout or subscription is already active', 'checkout_pending');
				await Billing.validateChangeUsage(current, plan, seats, session);
				await Account.updateOne({ _id: account._id }, { $set: { 'billing.checkout': { session_id: checkout.id, plan, seat_quantity: seats } } }, { session });
			});
		} catch (error) { await stripe.checkout.sessions.expire(checkout.id); throw error; }
		return checkout.url;
	}

	static cancellationVersion(request) {
		const id = request?.session_id || (request?.request ? request.request.key : request?.schedule_id);
		return id ? Support.hash(JSON.stringify([id, request.plan, request.seat_quantity, request.effective_at])) : '';
	}

	// Strip the selected provider details before returning account data in HTML or JSON.
	static forReview(account) {
		const checkout = account.billing?.checkout;
		const change = account.billing?.scheduled_change;
		if (checkout) { checkout.version = Billing.cancellationVersion(checkout); delete checkout.session_id; }
		if (change) { change.version = Billing.cancellationVersion(change); delete change.request; delete change.schedule_id; }
		return account;
	}

	static async cancelCheckout(accountId, options = {}) {
		if (!Billing.enabled()) throw Billing.error(404, 'Billing is not available', 'not_found');
		const account = await Billing.account(accountId, null, true);
		await AccountAccess.acquire(account._id);
		const id = account.billing?.checkout?.session_id;
		if (!id || options.version !== Billing.cancellationVersion(account.billing.checkout)) throw Billing.error(409, 'Checkout changed. Refresh and review it again.', 'billing_changed');
		const stripe = options.stripe || Billing.stripe();
		const checkout = await stripe.checkout.sessions.retrieve(id, { expand: ['subscription'] });
		if (checkout.status === 'complete' && !await Billing.closedCheckout(checkout, stripe)) throw Billing.error(409, 'Checkout is complete; wait for payment confirmation', 'checkout_complete');
		if (checkout.status === 'open') await stripe.checkout.sessions.expire(id);
		await Account.updateOne({ _id: account._id, 'billing.checkout.session_id': id }, { $set: { 'billing.checkout': null } });
	}

	static async portal(accountId, returnUrl, options = {}) {
		const account = await Billing.account(accountId, null, true);
		if (account) await AccountAccess.acquire(account._id);
		const user = options.user || await Billing.owner(accountId);
		const stripe = options.stripe || Billing.stripe();
		const customer = account.billing?.stripe_customer_id || await Billing.ensureCustomer(account, user, { stripe });
		const configuration = Billing.portalConfig();
		if (!configuration) throw Billing.error(503, 'Stripe Portal is not configured', 'billing_unavailable');
		return (await stripe.billingPortal.sessions.create({ customer, configuration, return_url: returnUrl })).url;
	}

	static async changePortalConfiguration(stripe, plan, seats, price = null) {
		Billing.checkoutSeats(plan, seats);
		price ||= await Billing.configuredPrice(stripe, plan);
		// The general portal has no subscription editor. Deep links confirm server-selected changes with the target plan's seat bounds.
		let starting_after;
		do {
			const page = await stripe.billingPortal.configurations.list({ active: true, limit: 100, expand: ['data.features.subscription_update.products'], ...(starting_after ? { starting_after } : {}) });
			const existing = page.data.find(config => config.metadata?.catalog === Billing.catalogName && config.metadata?.catalog_version === Billing.catalogVersion && config.metadata?.purpose === 'confirmed_change' && config.metadata?.price_id === price.id && config.features?.subscription_update?.enabled && config.features.subscription_update.products?.length === 1 && config.features.subscription_update.products[0].prices?.length === 1 && config.features.subscription_update.products[0].prices[0] === price.id && config.features.subscription_update.products[0].adjustable_quantity?.minimum === 1 && config.features.subscription_update.products[0].adjustable_quantity?.maximum === (Billing.plans[plan].limits.people || 10000));
			if (existing) return existing.id;
			starting_after = page.has_more ? page.data.at(-1)?.id : null;
		} while (starting_after);
		const configuration = await stripe.billingPortal.configurations.create({ name: `TypeRelay ${plan} confirmation (${Billing.catalogVersion})`, business_profile: { headline: 'Confirm your TypeRelay subscription change' }, features: { payment_method_update: { enabled: true }, subscription_update: { enabled: true, default_allowed_updates: ['price', 'quantity'], proration_behavior: 'create_prorations', products: [{ product: price.product, prices: [price.id], adjustable_quantity: { enabled: true, minimum: 1, maximum: Billing.plans[plan].limits.people || 10000 } }] } }, metadata: { catalog: Billing.catalogName, catalog_version: Billing.catalogVersion, purpose: 'confirmed_change', price_id: price.id } }, { idempotencyKey: `typerelay-change-${Billing.catalogVersion}-${price.id}` });
		return configuration.id;
	}

	static async reconcileCheckout(sessionId, userId, options = {}) {
		const stripe = options.stripe || Billing.stripe();
		const checkout = await stripe.checkout.sessions.retrieve(sessionId);
		if (checkout.status !== 'complete' || checkout.mode !== 'subscription' || !checkout.subscription) throw Billing.error(409, 'Checkout is not complete', 'checkout_incomplete');
		const accountId = checkout.metadata?.account_id;
		const member = accountId ? await Member.exists({ account: accountId, user: userId }) : null;
		if (!member) throw Billing.error(403, 'Checkout account access denied', 'billing_mismatch');
		const account = await Billing.account(accountId, null, true);
		if (account) await AccountAccess.acquire(account._id);
		if (String(checkout.customer?.id || checkout.customer) !== String(account.billing?.stripe_customer_id) || String(checkout.client_reference_id) !== String(account._id)) throw Billing.error(409, 'Checkout ownership mismatch', 'billing_mismatch');
		const subscription = await stripe.subscriptions.retrieve(checkout.subscription.id || checkout.subscription);
		// The webhook may apply this subscription first and bump billing.revision; that outcome is a success.
		try { await Billing.applySubscription(account, subscription, { stripe, checkoutId: sessionId }); } catch (error) { if (error.code !== 'billing_changed' || (await Billing.account(account._id, null, true)).billing?.stripe_subscription_id !== subscription.id) throw error; }
		return account;
	}

	static async validateChangeUsage(account, plan, seats, session = null) {
		const capacity = Billing.checkoutSeats(plan, seats);
		const usage = await Billing.usage(account._id, session);
		if (usage.people + usage.invitations > capacity) throw Billing.error(409, 'Purchased seats cannot be below members and invitations', 'plan_limit', { resource: 'people', limit: capacity, usage: usage.people + usage.invitations });
		return usage;
	}

	static subscriptionItem(subscription) {
		if (subscription?.items?.data?.length !== 1) throw Billing.error(409, 'TypeRelay subscriptions require one item', 'billing_mismatch');
		return subscription.items.data[0];
	}

	static validateSubscription(account, subscription) {
		if (!subscription || String(subscription.customer?.id || subscription.customer) !== String(account.billing?.stripe_customer_id)) throw Billing.error(409, 'Stripe subscription customer mismatch', 'billing_mismatch');
		if (subscription.metadata?.catalog !== Billing.catalogName || subscription.metadata?.account_id !== String(account._id)) throw Billing.error(409, 'Stripe subscription ownership mismatch', 'billing_mismatch');
		return Billing.subscriptionItem(subscription);
	}

	static changeVersion(account) {
		return Support.hash(JSON.stringify([account._id, account.plan, account.billing?.revision || 0, account.billing?.seat_quantity || 1, account.billing?.status]));
	}

	static async change(accountId, input = {}, options = {}) {
		if (!Billing.enabled()) throw Billing.error(404, 'Billing is not available', 'not_found');
		const account = await Billing.account(accountId, null, true);
		if (account) await AccountAccess.acquire(account._id);
		const changed = () => Billing.error(409, 'Subscription changed. Refresh and review it again.', 'billing_changed');
		if (!account || input.version !== Billing.changeVersion(account)) throw changed();
		const target = ['pro', 'team'].includes(input.plan) ? input.plan : null;
		if (!target) throw Billing.error(400, 'Choose Pro or Team', 'invalid_plan');
		const seats = Billing.checkoutSeats(target, input.seats);
		await Billing.validateChangeUsage(account, target, seats);
		if (!account.billing?.stripe_subscription_id || !['active', 'past_due', 'trialing'].includes(account.billing.status)) throw Billing.error(409, 'No paid subscription to change', 'subscription_missing');
		const stripe = options.stripe || Billing.stripe();
		const reserved = account.billing?.scheduled_change;
		if (reserved?.plan === target && reserved.seat_quantity === seats && !reserved.cancel_requested) return Billing.finishChange(account, reserved, stripe);
		const reviewedItem = subscription => {
			const item = Billing.validateSubscription(account, subscription);
			const currency = subscription.currency || item.price.currency;
			if (currency && currency !== Billing.currency()) throw Billing.error(409, 'This subscription uses a different currency. Manage it in the billing portal.', 'billing_currency_mismatch');
			if (subscription.id !== account.billing.stripe_subscription_id || Billing.planFromSubscription(subscription) !== account.plan || Number(item.quantity ?? 1) !== (account.billing.seat_quantity || 1)) throw changed();
			return item;
		};
		let subscription = await stripe.subscriptions.retrieve(account.billing.stripe_subscription_id);
		let item = reviewedItem(subscription);
		// Removing the request key in Stripe must not make a known conflict eligible for legacy release.
		if (account.billing.external_schedule_id) {
			if (account.billing.external_schedule_id === (subscription.schedule?.id || subscription.schedule)) throw Billing.error(409, 'The schedule was changed in Stripe. Review it there.', 'billing_change_scheduled');
			await Account.updateOne({ _id: account._id, 'billing.external_schedule_id': account.billing.external_schedule_id }, { $unset: { 'billing.external_schedule_id': '' } });
		}
		// Older renewals cleared local state while the last Stripe phase was still attached.
		if (subscription.schedule && !reserved?.plan && await Billing.releaseAppliedSchedule(account, subscription, item, stripe)) {
			subscription = await stripe.subscriptions.retrieve(account.billing.stripe_subscription_id);
			item = reviewedItem(subscription);
		}
		if (subscription.schedule || account.billing?.scheduled_change?.plan) throw Billing.error(409, 'Cancel the scheduled change before making another change', 'billing_change_scheduled');
		const currentPlan = account.plan;
		const currentQuantity = Number(item.quantity || account.billing.seat_quantity || 1);
		const currentSeats = currentPlan === 'team' && item.price.billing_scheme === 'tiered' && item.price.metadata?.catalog_version === '2026-09' ? Math.max(5, currentQuantity) : currentQuantity;
		const price = await Billing.configuredPrice(stripe, target);
		const downgrade = Billing.plans[target].rank < Billing.plans[currentPlan].rank || seats < currentSeats;
		if (!downgrade) {
			const configuration = await Billing.changePortalConfiguration(stripe, target, seats, price);
			const session = await stripe.billingPortal.sessions.create({ customer: account.billing.stripe_customer_id, configuration, return_url: options.returnUrl, flow_data: { type: 'subscription_update_confirm', subscription_update_confirm: { subscription: subscription.id, items: [{ id: item.id, price: price.id, quantity: seats }] }, after_completion: { type: 'redirect', redirect: { return_url: options.returnUrl } } } });
			return { url: session.url };
		}
		const scheduled = { plan: target, price_id: price.id, seat_quantity: seats, effective_at: new Date(Number(item.current_period_end || subscription.current_period_end) * 1000), pending: true, next_attempt_at: new Date(Date.now() + 300000) };
		scheduled.request = Billing.scheduleRequest(account, scheduled, subscription);
		await AccountAccess.write(account._id, async session => {
			const current = await Billing.account(account._id, session, true);
			if (current.billing?.scheduled_change?.plan || current.billing?.stripe_subscription_id !== subscription.id || current.billing.revision !== account.billing.revision) throw Billing.error(409, 'Subscription changed; refresh and try again', 'billing_change_scheduled');
			await Billing.validateChangeUsage(current, target, seats, session);
			await Account.updateOne({ _id: account._id }, { $set: { 'billing.scheduled_change': scheduled }, $inc: { 'billing.revision': 1 } }, { session });
		});
		return Billing.finishChange(account, scheduled, stripe);
	}

	static scheduleRequest(account, scheduled, subscription) {
		const item = Billing.validateSubscription(account, subscription);
		const start = Number(item.current_period_start || subscription.current_period_start);
		const end = +scheduled.effective_at / 1000;
		if (!start || !end || end <= start || end !== Number(item.current_period_end || subscription.current_period_end)) throw Billing.error(409, 'Subscription period changed; cancel this request and try again', 'billing_mismatch');
		const current = { items: [{ price: item.price.id, quantity: Number(item.quantity || account.billing.seat_quantity || 1) }], start_date: start, end_date: end, ...(subscription.trial_end > Date.now() / 1000 ? { trial_end: subscription.trial_end } : {}), proration_behavior: 'none', metadata: subscription.metadata };
		const next = { items: [{ price: scheduled.price_id, quantity: scheduled.seat_quantity }], start_date: end, duration: { interval: 'month', interval_count: 1 }, proration_behavior: 'none', metadata: Billing.metadata(account, scheduled.plan) };
		return { key: scheduled.schedule_id || randomUUID(), subscription: subscription.id, period_start: start, phases: [current, next] };
	}

	static async createChangeSchedule(request, stripe) {
		try { return await stripe.subscriptionSchedules.create({ from_subscription: request.subscription }, { idempotencyKey: request.key }); }
		catch (error) {
			// After Stripe forgets a key, only its creation event proves who attached this schedule.
			const subscription = await stripe.subscriptions.retrieve(request.subscription);
			const attached = subscription.schedule?.id || subscription.schedule;
			if (!attached) throw error;
			const schedule = await stripe.subscriptionSchedules.retrieve(attached);
			const events = stripe.events.list({ type: 'subscription_schedule.created', created: { gte: schedule.created - 60, lte: schedule.created + 60 } });
			for await (const event of events) {
				if (event.data.object.id === attached) return event.request?.idempotency_key === request.key ? schedule : { external: attached };
			}
			throw error;
		}
	}

	static clearChange(lock, externalId) {
		const fields = { 'billing.scheduled_change': null };
		if (externalId) fields['billing.external_schedule_id'] = externalId;
		return Account.updateOne(lock, { $set: fields, $inc: { 'billing.revision': 1 } });
	}

	static scheduleState(account, scheduled, schedule) {
		if (schedule.id !== scheduled.schedule_id || (schedule.customer?.id || schedule.customer) !== account.billing.stripe_customer_id) throw Billing.error(409, 'Schedule ownership mismatch', 'billing_mismatch');
		if (['released', 'completed', 'canceled', 'aborted'].includes(schedule.status)) return 'finished';
		const subscription = schedule.subscription?.id || schedule.subscription;
		if (schedule.status !== 'active' || schedule.end_behavior !== 'release' || !subscription || subscription !== account.billing.stripe_subscription_id) return 'external';
		// TypeRelay schedules never introduce discounts, extra charges, manual taxes, transfers or pauses.
		const adjusted = phase => phase.discounts?.length || phase.add_invoice_items?.length || phase.default_tax_rates?.length || phase.application_fee_percent != null || phase.transfer_data || phase.billing_thresholds || phase.collection_method === 'send_invoice' || phase.billing_cycle_anchor === 'phase_start' || phase.items?.some(item => item.discounts?.length || item.tax_rates?.length || item.billing_thresholds);
		if (schedule.pause_schedules?.length || (schedule.default_settings && adjusted(schedule.default_settings)) || schedule.phases?.some(adjusted)) return 'external';
		const [first, last] = schedule.phases || [];
		const key = schedule.metadata?.typerelay_change;
		const request = scheduled.request;
		const [original, renewal] = request?.phases || [];
		// Legacy schedules predate request keys. A missing local receipt must not turn a keyed conflict into a legacy release.
		if (!request && key) return 'external';
		if (request && (!original || !renewal || request.subscription !== account.billing.stripe_subscription_id)) return 'external';
		const matches = (phase, price, quantity) => phase?.items?.length === 1 && (phase.items[0].price?.id || phase.items[0].price) === price && Number(phase.items[0].quantity ?? 1) === Number(quantity);
		const trialEnd = phase => phase.trial ? phase.end_date : phase.trial_end ?? null;
		if (!first || (original && (first.start_date !== original.start_date || first.end_date !== original.end_date || trialEnd(first) !== trialEnd(original) || !matches(first, original.items[0].price, original.items[0].quantity)))) return 'external';
		// An untouched draft still has Stripe's default proration policy and no request key.
		if (schedule.phases.length === 1 && !key && scheduled.pending && ['create_prorations', 'none'].includes(first.proration_behavior) && first.end_date === +scheduled.effective_at / 1000 && (original || matches(first, account.billing.price_id, account.billing.seat_quantity))) return 'draft';
		if (schedule.phases.length !== 2 || !last || (request && key !== request.key) || first.end_date !== last.start_date) return 'external';
		if (first.proration_behavior !== (original?.proration_behavior ?? 'none') || last.proration_behavior !== (renewal?.proration_behavior ?? 'none') || trialEnd(last) !== (renewal?.trial_end ?? null)) return 'external';
		if (last.metadata?.catalog !== Billing.catalogName || last.metadata.account_id !== String(account._id) || !last.start_date || (scheduled.effective_at && last.start_date !== +scheduled.effective_at / 1000)) return 'external';
		if (renewal && Object.entries(renewal.metadata).some(([field, value]) => last.metadata[field] !== value)) return 'external';
		// Stripe returns an end date for the one-month duration, clamped to the last day of the next month.
		const end = new Date(last.start_date * 1000);
		const day = end.getUTCDate();
		end.setUTCMonth(end.getUTCMonth() + 2, 0);
		end.setUTCDate(Math.min(day, end.getUTCDate()));
		if (last.duration && (last.duration.interval !== 'month' || last.duration.interval_count !== 1)) return 'external';
		if ((!last.duration || last.end_date != null) && last.end_date !== +end / 1000) return 'external';
		return matches(last, scheduled.price_id, scheduled.seat_quantity) ? 'configured' : 'external';
	}

	static async releaseAppliedSchedule(account, subscription, item, stripe) {
		const id = subscription.schedule.id || subscription.schedule;
		const schedule = await stripe.subscriptionSchedules.retrieve(id);
		const expected = { ...account.billing.scheduled_change, schedule_id: id, price_id: item.price.id, seat_quantity: item.quantity ?? 1 };
		if (Billing.scheduleState(account, expected, schedule) !== 'configured' || schedule.current_phase?.start_date !== schedule.phases[1].start_date) return false;
		await stripe.subscriptionSchedules.release(id);
		return true;
	}

	static async finishChange(account, scheduled, stripe) {
		const changed = { canceled: false, warning: 'The schedule changed in Stripe. We did not cancel it. Review it in Stripe.' };
		let request = scheduled.request;
		const lock = { _id: account._id };
		if (request) lock['billing.scheduled_change.request.key'] = request.key;
		else lock['billing.scheduled_change.schedule_id'] = scheduled.schedule_id;
		let schedule;
		if (scheduled.schedule_id) {
			schedule = await stripe.subscriptionSchedules.retrieve(scheduled.schedule_id);
		} else {
			schedule = await Billing.createChangeSchedule(request, stripe);
			if (schedule.external) {
				await Billing.clearChange(lock, schedule.external);
				if (scheduled.cancel_requested) return changed;
				throw Billing.error(409, 'Another Stripe schedule is attached to this subscription', 'billing_change_scheduled');
			}
		}
		const id = scheduled.schedule_id || schedule.id;
		let stored = true;
		if (!scheduled.schedule_id) {
			if (schedule.current_phase?.start_date && schedule.current_phase.start_date < request.phases[0].end_date) request.phases[0].start_date = schedule.current_phase.start_date;
			const receipt = await Account.updateOne(lock, { $set: { 'billing.scheduled_change.schedule_id': id, 'billing.scheduled_change.request': request } });
			stored = Boolean(receipt.matchedCount);
			// An idempotent create can return an old response even after someone edits the schedule in Stripe.
			schedule = await stripe.subscriptionSchedules.retrieve(id);
		}
		const state = Billing.scheduleState(account, { ...scheduled, schedule_id: id }, schedule);
		const conflict = () => Billing.error(409, 'The schedule was changed in Stripe. Review it there.', 'billing_change_scheduled');
		if (!stored || scheduled.cancel_requested || state === 'external' || state === 'finished') {
			if (state === 'draft' || state === 'configured') await stripe.subscriptionSchedules.release(id, {}, { idempotencyKey: 'release-' + (request?.key || id) });
			// Release stops future phases but leaves the current price and seats in place.
			// Read after release to include a renewal racing the cancellation or a lost release response.
			if (scheduled.cancel_requested && state !== 'external') {
				const subscription = await stripe.subscriptions.retrieve(account.billing.stripe_subscription_id);
				const item = Billing.validateSubscription(account, subscription);
				if (subscription.id !== account.billing.stripe_subscription_id) throw conflict();
				if (Number(item.quantity ?? 1) === scheduled.seat_quantity && (scheduled.price_id ? item.price.id === scheduled.price_id : Billing.planFromSubscription(subscription) === scheduled.plan)) {
					try {
						await Billing.applySubscription(account, subscription, { stripe, releasedSchedule: true });
					} catch (error) {
						// An invoice webhook can finish this renewal during release. Never overwrite a newer change.
						if (error.code !== 'billing_changed') throw error;
						const current = await Billing.account(account._id, null, true);
						const billing = current?.billing;
						if (!billing || current.plan !== scheduled.plan || billing.stripe_customer_id !== account.billing.stripe_customer_id || billing.stripe_subscription_id !== subscription.id || billing.status !== subscription.status || billing.price_id !== item.price.id || billing.seat_quantity !== scheduled.seat_quantity || billing.scheduled_change?.plan || billing.external_schedule_id || billing.checkout?.session_id) throw error;
					}
					return { canceled: false, warning: 'Stripe already applied this change. Review your current subscription.' };
				}
			}
			await Billing.clearChange(lock, state === 'external' && id);
			if (!scheduled.cancel_requested) throw conflict();
			return state === 'external' ? changed : { canceled: true };
		}
		const active = { ...lock, 'billing.stripe_subscription_id': account.billing.stripe_subscription_id, 'billing.scheduled_change.cancel_requested': { $ne: true } };
		const confirm = async () => {
			const result = await Account.updateOne(active, { $set: { 'billing.scheduled_change.pending': false }, $unset: { 'billing.scheduled_change.next_attempt_at': '' } });
			if (!result.matchedCount) throw Billing.error(409, 'Scheduled change updated. Refresh and review it again.', 'billing_changed');
			return { scheduled_change: { plan: scheduled.plan, price_id: scheduled.price_id, seat_quantity: scheduled.seat_quantity, effective_at: scheduled.effective_at, schedule_id: id, pending: false } };
		};
		if (state === 'configured') return confirm();
		if (!request) {
			// Older pending records already have a provider receipt. Persist the exact update before retrying.
			const subscription = await stripe.subscriptions.retrieve(account.billing.stripe_subscription_id);
			const item = Billing.validateSubscription(account, subscription);
			const end = Number(item.current_period_end || subscription.current_period_end);
			if (end * 1000 !== +scheduled.effective_at || Date.now() >= end * 1000 || item.price.id !== account.billing.price_id || Number(item.quantity ?? 1) !== account.billing.seat_quantity) {
				await Billing.expireChange(account, lock, scheduled, stripe);
				return confirm();
			}
			request = Billing.scheduleRequest(account, scheduled, subscription);
		}
		const refresh = async () => Billing.scheduleState(account, { ...scheduled, schedule_id: id, request }, await stripe.subscriptionSchedules.retrieve(id));
		const receipt = await Account.updateOne(active, { $set: { 'billing.scheduled_change.schedule_id': id, 'billing.scheduled_change.request': request } });
		if (!receipt.matchedCount) {
			// A concurrent cancellation owns releasing configured phases. Only discard an untouched draft here.
			const latest = await refresh();
			if (latest === 'draft') await stripe.subscriptionSchedules.release(id, {}, { idempotencyKey: 'release-' + request.key });
			await Billing.clearChange({ ...lock, 'billing.scheduled_change.cancel_requested': { $ne: true } }, latest === 'external' && id);
			throw Billing.error(409, 'Scheduled change updated. Refresh and review it again.', 'billing_changed');
		}
		const current = await stripe.subscriptions.retrieve(request.subscription);
		const item = Billing.validateSubscription(account, current);
		const phase = request.phases[0];
		const attached = current.schedule?.id || current.schedule;
		const samePeriod = Number(item.current_period_start || current.current_period_start) === request.period_start && Number(item.current_period_end || current.current_period_end) === phase.end_date;
		const sameItem = item.price.id === phase.items[0].price && Number(item.quantity ?? 1) === phase.items[0].quantity;
		if (attached !== id || !['active', 'trialing', 'past_due'].includes(current.status) || !samePeriod || !sameItem || Date.now() >= phase.end_date * 1000) {
			await Billing.expireChange(account, lock, { ...scheduled, schedule_id: id, request }, stripe);
		} else {
			let latest = await refresh();
			if (latest === 'draft') {
				await stripe.subscriptionSchedules.update(id, { end_behavior: 'release', metadata: { typerelay_change: request.key }, phases: request.phases }, { idempotencyKey: 'configure-' + request.key });
				// An idempotent update can replay an old response after a manual edit.
				latest = await refresh();
			}
			if (latest !== 'configured') {
				await Billing.clearChange(lock, latest === 'external' && id);
				throw conflict();
			}
		}
		return confirm();
	}

	static async expireChange(account, lock, scheduled, stripe) {
		// Another worker may have applied the change between the schedule and subscription reads.
		const id = scheduled.schedule_id;
		const state = Billing.scheduleState(account, scheduled, await stripe.subscriptionSchedules.retrieve(id));
		if (state === 'configured') return;
		if (state === 'draft') await stripe.subscriptionSchedules.release(id, {}, { idempotencyKey: 'release-' + (scheduled.request?.key || id) });
		await Billing.clearChange(lock, state === 'external' && id);
		throw Billing.error(409, 'The subscription or renewal changed. Request the change again.', 'billing_change_expired');
	}

	static async cancelChange(accountId, options = {}) {
		if (!Billing.enabled()) throw Billing.error(404, 'Billing is not available', 'not_found');
		const account = await Billing.account(accountId, null, true);
		await AccountAccess.acquire(account._id);
		const scheduled = account.billing?.scheduled_change;
		if (!scheduled?.plan) throw Billing.error(409, 'No scheduled change to cancel', 'billing_change_missing');
		if (!options.version || options.version !== Billing.cancellationVersion(scheduled)) throw Billing.error(409, 'Scheduled change updated. Refresh and review it again.', 'billing_changed');
		const lock = scheduled.request ? { 'billing.scheduled_change.request.key': scheduled.request.key } : { 'billing.scheduled_change.schedule_id': scheduled.schedule_id };
		const result = await Account.updateOne({ _id: account._id, ...lock }, { $set: { 'billing.scheduled_change.cancel_requested': true, 'billing.scheduled_change.pending': true, 'billing.scheduled_change.next_attempt_at': new Date(Date.now() + 300000) } });
		if (!result.matchedCount) throw Billing.error(409, 'Scheduled change updated. Refresh and review it again.', 'billing_changed');
		return Billing.finishChange(account, { ...scheduled, cancel_requested: true }, options.stripe || Billing.stripe());
	}

	static async retryScheduledChanges(now = new Date(), options = {}) {
		if (!Billing.enabled()) return;
		const due = { ...AccountAccess.available, 'billing.scheduled_change.pending': true, $or: [{ 'billing.scheduled_change.next_attempt_at': { $lte: now } }, { 'billing.scheduled_change.next_attempt_at': null }] };
		const accounts = await Account.find(due).sort({ 'billing.scheduled_change.next_attempt_at': 1 }).select('_id').limit(25).lean();
		for (const { _id } of accounts) {
			try {
				await AccountAccess.run(_id, async () => {
					const current = await Account.findOneAndUpdate({ _id, ...due }, { $set: { 'billing.scheduled_change.next_attempt_at': new Date(+now + 300000) } }, { returnDocument: 'after' }).select('+billing.stripe_customer_id +billing.stripe_subscription_id +billing.scheduled_change.schedule_id +billing.scheduled_change.request').lean();
					if (current) await Billing.finishChange(current, current.billing.scheduled_change, options.stripe || Billing.stripe());
				});
			} catch (error) { console.error(`Scheduled subscription change retry failed for ${_id}: ${error.message}`); }
		}
	}

	static async startTrial(accountId, now = new Date()) {
		if (!Billing.enabled()) throw Billing.error(404, 'Billing is not available', 'not_found');
		const account = await Billing.account(accountId, null, true);
		if (account) await AccountAccess.acquire(account._id);
		if (!account || account.admin_override?.plan || Billing.hasSubscription(account) || Billing.entitlements(account, now).plan !== 'free' || account.billing?.trial_started_at) throw Billing.error(409, 'The Pro trial is no longer available', 'trial_unavailable');
		const ends = new Date(now.getTime() + Billing.trialDays() * 86400000);
		return mongoose.connection.transaction(async session => {
			if (account.billing?.helpmonks_sequence?.status == null) {
				const owner = await Billing.owner(accountId, session);
				if (owner?.email && !owner.email_confirm_by && !owner.deletion?.requested_at) await Helpmonks.queue(accountId, session, now);
			}
			const trial = await Account.findOneAndUpdate({ _id: accountId, ...AccountAccess.available, plan: { $in: ['free', null] }, 'admin_override.plan': null, 'billing.trial_started_at': null, $or: [{ 'billing.status': { $in: ['canceled', 'incomplete_expired'] } }, { 'billing.status': { $in: [null, 'incomplete', 'trial_expired'] }, 'billing.stripe_subscription_id': null }] }, { $unset: { 'billing.stripe_subscription_id': '' }, $set: { plan: 'free', 'billing.status': 'trialing', 'billing.trial_source': 'no_card', 'billing.trial_started_at': now, 'billing.trial_ends_at': ends, 'billing.status_changed_at': now }, $inc: { 'billing.revision': 1 } }, { session, returnDocument: 'after' }).lean();
			if (!trial) throw Billing.error(409, 'The Pro trial is no longer available', 'trial_unavailable');
			return trial;
		});
	}

	static async runTrialExpiry(now = new Date(), options = {}) {
		const accountModel = options.accountModel || Account;
		const result = await accountModel.updateMany({ ...AccountAccess.available, plan: 'free', 'billing.status': 'trialing', 'billing.trial_source': 'no_card', 'billing.trial_ends_at': { $lte: now } }, { $set: { 'billing.status': 'trial_expired', 'billing.status_changed_at': now }, $inc: { 'billing.revision': 1 } });
		return { expired: result.modifiedCount || 0 };
	}

	static planFromSubscription(subscription) {
		if (Billing.isFreeSubscription(subscription)) return 'free';
		const price = Billing.subscriptionItem(subscription).price;
		for (const plan of ['pro', 'team']) if (price?.id && price.id === Billing.priceId(plan) && (!price.currency || (['usd', 'eur'].includes(price.currency) && Billing.regionalPrice(price, plan, price.currency)))) return plan;
		// Stripe owns Price metadata. Keep earlier Typerelay catalog subscriptions recognizable after changing configured IDs.
		const plan = price?.metadata?.plan_key;
		if (price?.metadata?.catalog === Billing.catalogName && ['2026-09', Billing.catalogVersion].includes(price.metadata.catalog_version) && ['pro', 'team'].includes(plan) && ['usd', 'eur'].includes(price.currency) && price.recurring?.interval === 'month' && price.recurring?.interval_count === 1 && price.recurring?.usage_type === 'licensed') {
			const legacy = price.metadata.catalog_version === '2026-09';
			if (legacy && price.currency !== 'usd') throw Billing.error(409, 'Stripe subscription uses an unknown Price', 'billing_mismatch');
			if (legacy && plan === 'team' && price.billing_scheme === 'tiered' && price.tiers_mode === 'graduated') return plan;
			if (legacy ? price.billing_scheme === 'per_unit' && price.unit_amount === 800 : Billing.regionalPrice(price, plan, price.currency)) return plan;
		}
		throw Billing.error(409, 'Stripe subscription uses an unknown Price', 'billing_mismatch');
	}

	static async updateSubscription(account, update) {
		const revision = account.billing?.revision || 0;
		const result = await Account.updateOne({ _id: account._id, 'billing.revision': revision || { $in: [null, 0] } }, { $set: update, $inc: { 'billing.revision': 1 } });
		if (result.matchedCount !== 1) throw Billing.error(409, 'Billing changed; refresh and retry', 'billing_changed');
		account.billing ||= {};
		account.billing.revision = revision + 1;
	}

	// A pending paid checkout must not consume the remaining no-card trial.
	static async keepTrial(account, subscription, options) {
		const terminal = Billing.terminalSubscription(subscription.status);
		if ((!terminal && subscription.status !== 'incomplete') || !Billing.baseEntitlements(account).trial) return false;
		if (terminal) {
			await Billing.releaseSubscriptionCheckout(account, subscription, options);
			if (account.billing.stripe_subscription_id === subscription.id) await Account.updateOne({ _id: account._id, 'billing.stripe_subscription_id': subscription.id, 'billing.trial_source': 'no_card' }, { $unset: { 'billing.stripe_subscription_id': '' }, $inc: { 'billing.revision': 1 } });
		}
		return true;
	}

	static async applySubscription(account, subscription, options = {}) {
		const item = Billing.validateSubscription(account, subscription);
		const plan = Billing.planFromSubscription(subscription);
		if (plan === 'free') return account;
		if (await Billing.keepTrial(account, subscription, options)) return account;
		if (account.billing?.stripe_subscription_id !== subscription.id && Billing.terminalSubscription(subscription.status)) {
			await Billing.releaseSubscriptionCheckout(account, subscription, options);
			return account;
		}
		if (Billing.hasSubscription(account) && account.billing.stripe_subscription_id !== subscription.id) throw Billing.error(409, 'Another paid subscription is active', 'billing_mismatch');
		Billing.checkoutSeats(plan, item.quantity ?? 1);
		const now = new Date();
		const status = subscription.status;
		const active = ['active', 'trialing', 'past_due'].includes(status);
		const includedSeats = plan === 'team' && item.price.billing_scheme === 'tiered' && item.price.metadata?.catalog_version === '2026-09' ? 5 : 1;
		const update = { plan: active ? plan : 'free', 'billing.stripe_subscription_id': subscription.id, 'billing.price_id': item.price.id, 'billing.seat_quantity': Number(item.quantity || 1), 'billing.included_seats': includedSeats, 'billing.status': status, 'billing.trial_source': subscription.trial_end ? 'stripe' : null, 'billing.trial_ends_at': subscription.trial_end ? new Date(subscription.trial_end * 1000) : null, 'billing.status_changed_at': now };
		const appliedSchedule = account.billing?.scheduled_change?.plan === plan && Number(account.billing.scheduled_change.seat_quantity) === Number(item.quantity || 1) && (!account.billing.scheduled_change.price_id || account.billing.scheduled_change.price_id === item.price.id) && (!account.billing.scheduled_change.effective_at || new Date(account.billing.scheduled_change.effective_at) <= now);
		if (active) Object.assign(update, { 'billing.free_restore_from': null, 'billing.free_restore_at': null });
		// The cancellation path already released the schedule. Clear it in the same revision-checked write.
		if (options.releasedSchedule) update['billing.scheduled_change'] = null;
		await Billing.updateSubscription(account, update);
		if (options.releasedSchedule) account.billing.scheduled_change = null;
		if (active || Billing.terminalSubscription(status)) await Billing.releaseSubscriptionCheckout(account, subscription, options);
		if (appliedSchedule && account.billing.scheduled_change?.schedule_id) {
			const schedule = subscription.schedule?.id || subscription.schedule;
			const id = account.billing.scheduled_change.schedule_id;
			const attached = schedule === id;
			const released = active && attached && await Billing.releaseAppliedSchedule(account, subscription, item, options.stripe || Billing.stripe());
			const cleared = await Billing.clearChange({ _id: account._id, 'billing.scheduled_change.schedule_id': id }, attached && !released && id);
			if (cleared.matchedCount) { account.billing.revision++; account.billing.scheduled_change = null; }
		}
		if (active && account.billing?.stripe_free_subscription_id) await Billing.cancelFreeSubscription(account, options);
		Object.assign(account, { plan: update.plan, billing: { ...account.billing, status, price_id: item.price.id, seat_quantity: Number(item.quantity || 1), included_seats: includedSeats, stripe_subscription_id: subscription.id } });
		if (Billing.entitlements(account).plan !== 'team') {
			await WhiteLabel.disable(account, options).catch(error => console.error(`White-label disable after downgrade failed: ${error.message}`));
		}
		return account;
	}

	static async findWebhookAccount(object) {
		const customer = object?.customer?.id || object?.customer;
		const related = object?.parent?.subscription_details?.subscription || object?.subscription;
		const subscription = object?.object === 'subscription' ? object.id : related?.id || related;
		// Stripe sends events to both regional endpoints. Look up ownership using the local Stripe references.
		const filter = customer ? { 'billing.stripe_customer_id': customer } : subscription ? { 'billing.stripe_subscription_id': subscription } : null;
		if (!filter) return null;
		return Account.findOne(filter).select(`+billing.stripe_customer_id +billing.stripe_subscription_id +billing.stripe_free_subscription_id ${Billing.reviewFields} +white_label.cloudflare_hostname_id`).lean();
	}

	static async handleWebhook(rawBody, signature, options = {}) {
		const stripe = options.stripe || Billing.stripe();
		const event = options.event || stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET);
		const object = event.data.object;
		const account = await Billing.findWebhookAccount(object);
		if (!account || account.deletion?.requested_at) return { handled: false };
		return AccountAccess.run(account._id, () => Billing.processWebhook(account, event, stripe), true);
	}

	static async processWebhook(account, event, stripe) {
		const object = event.data.object;
		if (['checkout.session.expired', 'checkout.session.async_payment_failed'].includes(event.type)) {
			await Account.updateOne({ _id: account._id, 'billing.checkout.session_id': object.id }, { $set: { 'billing.checkout': null } });
			return { handled: true };
		}
		if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type) && object.subscription) {
			const subscription = await stripe.subscriptions.retrieve(object.subscription.id || object.subscription);
			if (!Billing.isFreeSubscription(subscription)) await Billing.applySubscription(account, subscription, { stripe, checkoutId: object.id });
		} else if (['customer.subscription.created', 'customer.subscription.updated'].includes(event.type)) {
			if (Billing.isFreeSubscription(object)) {
				if (event.type !== 'customer.subscription.created' || !object.metadata?.restored_from) return { handled: false };
				Billing.validateSubscription(account, object);
				const current = await stripe.subscriptions.retrieve(object.id);
				if (current.status === 'active') await Billing.settleFreeRestore(account, object.id, object.metadata.restored_from, stripe);
				return { handled: true };
			}
			if (account.billing?.stripe_subscription_id && account.billing.stripe_subscription_id !== object.id) return { handled: false };
			const current = await stripe.subscriptions.retrieve(object.id);
			await Billing.applySubscription(account, current, { stripe });
		} else if (event.type === 'customer.subscription.deleted' && Billing.isFreeSubscription(object)) {
			if (account.billing?.stripe_free_subscription_id !== object.id) return { handled: false };
			Billing.validateSubscription(account, object);
			const current = { _id: account._id, 'deletion.requested_at': null, 'billing.stripe_free_subscription_id': object.id };
			const result = await Account.updateOne({ ...current, plan: 'free', 'billing.free_restore_at': null }, { $unset: { 'billing.stripe_free_subscription_id': '' }, $set: { 'billing.free_restore_from': object.id, 'billing.free_restore_at': new Date() }, $inc: { 'billing.revision': 1 } });
			// A paid upgrade or an existing restore owns the next action. Only remove the old receipt.
			if (!result.matchedCount) await Account.updateOne({ ...current, $or: [{ plan: { $ne: 'free' } }, { 'billing.free_restore_at': { $type: 'date' } }] }, { $unset: { 'billing.stripe_free_subscription_id': '' } });
		} else if (event.type === 'customer.subscription.deleted') {
			if (account.billing?.stripe_subscription_id !== object.id && (!account.billing?.checkout?.session_id || object.metadata?.catalog !== Billing.catalogName || object.metadata?.account_id !== String(account._id))) return { handled: false };
			Billing.validateSubscription(account, object);
			if (await Billing.keepTrial(account, { ...object, status: 'canceled' }, { stripe })) return { handled: true };
			await Billing.releaseSubscriptionCheckout(account, object, { stripe });
			if (account.billing?.stripe_subscription_id !== object.id) return { handled: false };
			const now = new Date();
			await Billing.updateSubscription(account, { plan: 'free', 'billing.free_restore_from': object.id, 'billing.free_restore_at': now, 'billing.status': 'canceled', 'billing.stripe_subscription_id': null, 'billing.trial_source': null, 'billing.trial_ends_at': null, 'billing.scheduled_change': null, 'billing.status_changed_at': now });
			account.plan = 'free'; account.billing.status = 'canceled'; account.billing.stripe_subscription_id = null;
			if (Billing.entitlements(account).plan !== 'team') await WhiteLabel.disable(account, { stripe }).catch(error => console.error(`White-label disable after cancellation failed: ${error.message}`));
			await Billing.restoreFreeSubscription(account._id, now, { stripe }).catch(error => console.error(`Free subscription restore failed: ${error.message}`));
		} else if (['invoice.paid', 'invoice.payment_failed'].includes(event.type)) {
			const related = object.parent?.subscription_details?.subscription || object.subscription;
			const id = related?.id || related;
			if (!id || id !== account.billing?.stripe_subscription_id) return { handled: false };
			const subscription = await stripe.subscriptions.retrieve(id);
			if (!Billing.isFreeSubscription(subscription)) await Billing.applySubscription(account, subscription, { stripe });
		} else if (event.type.startsWith('subscription_schedule.') && ['canceled', 'aborted', 'completed', 'released'].includes(String(object.status))) {
			// Cancellation still needs the receipt and revision to reconcile the seats after release.
			await Billing.clearChange({ _id: account._id, 'billing.scheduled_change.schedule_id': object.id, 'billing.scheduled_change.cancel_requested': { $ne: true } });
			await Account.updateOne({ _id: account._id, 'billing.external_schedule_id': object.id }, { $unset: { 'billing.external_schedule_id': '' } });
		}
		return { handled: true, type: event.type, account: String(account._id) };
	}

	static locals(account, ctx, usage = null, now = new Date()) {
		const entitlements = Billing.entitlements(account, now);
		const { plan, trial } = Billing.baseEntitlements(account, now);
		const status = account?.billing?.status || 'incomplete';
		const needsPayment = status === 'unpaid' || (status === 'incomplete' && Boolean(account?.billing?.price_id || account?.billing?.stripe_subscription_id));
		const currency = Billing.currency();
		const format = new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 });
		const prices = Object.fromEntries(Object.entries(Billing.plans).map(([key, plan]) => [key, format.format(plan.price)]));
		return { account, ctx, usage, entitlements, changeVersion: Billing.changeVersion(account), currency: currency.toUpperCase(), prices, seatCapacity: Billing.seatCapacity(account, entitlements), plan, billingStatus: status, isTrialing: trial, trialText: trial ? Billing.trialText(account, now) : '', trialStartedAt: trial && account?.billing?.trial_started_at ? new Date(account.billing.trial_started_at).toISOString() : '', trialEndsAt: trial && account?.billing?.trial_ends_at ? new Date(account.billing.trial_ends_at).toISOString() : '', trialDays: Billing.trialDays(), needsPayment, trialAvailable: Billing.enabled() && plan === 'free' && !account?.admin_override?.plan && !needsPayment && !account?.billing?.trial_started_at, canManageBilling: ['owner', 'admin'].includes(ctx?.role || ''), billingEnabled: Billing.enabled(), whiteLabelEnabled: WhiteLabel.enabled(), plans: Billing.plans };
	}

	static async fragments(accountId, ctx) {
		const account = Billing.forReview(AccountAccess.assert(await Account.findById(accountId).select(Billing.reviewFields).lean()));
		const locals = Billing.locals(account, ctx, await Billing.usage(accountId));
		const { Team } = await import('./team.js');
		locals.ctx = { ...ctx, entitlements: locals.entitlements };
		locals.team = await Team.list(locals.ctx);
		const member_actions = locals.team.members.map(member => ({ id: String(member._id), html: Support.render('./views/ajax/member-actions.pug', { ...locals, member }) }));
		return { account, member_actions, entitlements: locals.entitlements, subscription_html: Support.render('./views/ajax/subscription.pug', locals), trial_html: Support.render('./views/ajax/trial-button.pug', locals), team_notice_html: Support.render('./views/ajax/team-plan-notice.pug', locals), team_add_html: Support.render('./views/ajax/team-add.pug', locals), team_groups_html: Support.render('./views/ajax/team-groups.pug', locals), statistics_scope_html: Support.render('./views/ajax/statistics-scope.pug', locals), tokens_form_html: locals.entitlements.capabilities.api ? Support.render('./views/ajax/access-token-form.pug') : '', oauth_client_form_html: locals.entitlements.capabilities.api && ['owner', 'admin'].includes(ctx.role) ? Support.render('./views/ajax/oauth-client-form.pug') : '' };
	}
}

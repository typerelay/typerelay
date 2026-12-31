import { randomUUID } from 'node:crypto';
import { rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import * as Models from '../model/index.js';
import { Support } from './support.js';
import { Auth } from './auth.js';
import { Security } from './security.js';
import { Billing } from './billing.js';
import { WhiteLabel } from './white_label.js';
import { Libraries } from './libraries.js';
import { SignupNotifications } from './signup_notifications.js';
import { StarterContent } from './starter_content.js';

export class AdminAccounts {
	static owned = ['SsoLog', 'AiSetting', 'AiUsage', 'AiRequest', 'UsageEvent', 'StatisticsPreference', 'Member', 'Group', 'SignupNotification', 'Library', 'Snippet', 'PersonalAbbreviation', 'SnippetAsset', 'Device', 'Change', 'Operation', 'Conflict', 'Integration', 'OAuthClient', 'ApiAudit', 'AdminAudit'];
	static state(account) { return account.deletion?.requested_at ? account.deletion.stage === 'failed' ? 'failed' : 'deleting' : account.is_active === false ? 'suspended' : 'active'; }
	static async counts(ids) {
		const match = { account: { $in: ids } };
		const counts = new Map(ids.map(id => [String(id), { users: 0, snippets: 0, libraries: 0, devices: 0, trash_snippets: 0, trash_libraries: 0, groups: 0, invitations: 0, integrations: 0, assets: 0, bytes: 0 }]));
		const queries = [
			['users', Models.Member, {}], ['libraries', Models.Library, { state: 'active' }], ['trash_libraries', Models.Library, { state: 'trashed' }], ['trash_snippets', Models.Snippet, { state: 'trashed' }], ['devices', Models.Device, { revoked: false }], ['groups', Models.Group, {}], ['invitations', Models.Ticket, { kind: 'invite', expires: { $gt: new Date() } }], ['integrations', Models.Integration, { revoked: false, $or: [{ expires: { $gt: new Date() } }, { kind: 'pat', expires: { $type: 'null' } }] }], ['assets', Models.SnippetAsset, {}],
		];
		await Promise.all(queries.map(async ([key, model, filter]) => { for (const row of await model.aggregate([{ $match: { ...match, ...filter } }, { $group: { _id: '$account', count: { $sum: 1 }, bytes: { $sum: '$size' } } }])) { counts.get(String(row._id))[key] = row.count; if (key === 'assets') counts.get(String(row._id)).bytes = row.bytes; } }));
		for (const row of await Models.Snippet.aggregate([{ $match: { ...match, state: 'active' } }, { $lookup: { from: 'libraries', localField: 'library', foreignField: '_id', as: 'parent' } }, { $match: { 'parent.state': 'active' } }, { $group: { _id: '$account', count: { $sum: 1 } } }])) counts.get(String(row._id)).snippets = row.count;
		return counts;
	}
	static async decorate(accounts) {
		const ids = accounts.map(account => account._id);
		const [counts, owners] = await Promise.all([AdminAccounts.counts(ids), Models.Member.find({ account: { $in: ids }, role: 'owner' }).lean()]);
		const users = await Models.User.find({ _id: { $in: owners.map(owner => owner.user) } }).select('name email').lean();
		return accounts.map(account => ({ id: String(account._id), name: account.name, createdAt: account.createdAt, revision: account.admin_revision || 0, status: AdminAccounts.state(account), plan: account.plan, billing_status: account.billing?.status || 'incomplete', effective_plan: Billing.entitlements(account).plan, override: account.admin_override || {}, owner: users.find(user => String(user._id) === String(owners.find(owner => String(owner.account) === String(account._id))?.user)) || null, usage: counts.get(String(account._id)), domain: { hostname: account.white_label?.hostname || '', state: account.white_label?.state || 'unconfigured' }, deletion: account.deletion?.requested_at ? { stage: account.deletion.stage, error: account.deletion.error || '' } : null }));
	}
	static async list(query = {}) {
		const filter = {};
		if (query.id) filter._id = Support.id(query.id);
		if (query.plan) { Support.assert(['free', 'pro', 'team'].includes(query.plan), 'Invalid plan'); filter.plan = query.plan; }
		if (query.status === 'active' || query.status === 'suspended') { filter['deletion.requested_at'] = null; filter.is_active = query.status === 'active' ? { $ne: false } : false; }
		else if (query.status === 'deleting' || query.status === 'failed') { filter['deletion.requested_at'] = { $ne: null }; filter['deletion.stage'] = query.status === 'failed' ? 'failed' : { $ne: 'failed' }; }
		if (query.q) {
			const q = String(query.q).trim().slice(0, 200);
			const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
			const users = await Models.User.find({ email: regex }).select('_id').lean();
			const owners = await Models.Member.find({ user: { $in: users.map(user => user._id) }, role: 'owner' }).select('account').lean();
			filter.$or = [{ name: regex }, { _id: { $in: owners.map(owner => owner.account) } }, ...(/^[a-f0-9]{24}$/.test(q) ? [{ _id: q }] : [])];
		}
		const requested = Math.max(1, Math.min(100000, Number.parseInt(query.page, 10) || 1));
		const load = page => Models.Account.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 50).limit(50).lean();
		const [rows, total] = await Promise.all([load(requested), Models.Account.countDocuments(filter)]);
		const pages = Math.ceil(total / 50);
		const page = Math.min(requested, Math.max(1, pages));
		const accounts = requested === page || !total ? rows : await load(page);
		return { accounts: await AdminAccounts.decorate(accounts), page, total, pages, query };
	}
	static ownerVersion(owner) { return Support.hash(JSON.stringify([owner._id, owner.name, owner.email])); }
	static async get(id) {
		const account = await Models.Account.findById(Support.id(id)).lean();
		Support.assert(account, 'Account not found', 404);
		const [result] = await AdminAccounts.decorate([account]);
		const members = await Models.Member.find({ account: id }).lean();
		const users = await Models.User.find({ _id: { $in: members.map(member => member.user) } }).select('name email').lean();
		result.members = members.map(member => ({ role: member.role, user: users.find(user => Support.equal(user._id, member.user)) }));
		if (result.owner) result.owner_version = AdminAccounts.ownerVersion(result.owner);
		result.owner_accounts = result.owner ? await Models.Member.countDocuments({ user: result.owner._id }) : 0;
		return result;
	}
	static override(input) {
		Support.assert(input && typeof input === 'object' && !Array.isArray(input), 'Invalid overrides');
		const plan = input.plan || null;
		Support.assert(plan === null || ['free', 'pro', 'team'].includes(plan), 'Invalid override plan');
		const limits = {};
		for (const key of ['people', 'snippets', 'libraries', 'machines']) { const value = input.limits?.[key] ?? null; Support.assert(value === null || (Number.isSafeInteger(value) && value >= 0), 'Limits must be non-negative integers or blank'); limits[key] = value; }
		return { plan, limits };
	}
	static async create(body) {
		const name = Support.text(body.name);
		const email = Security.email(body.owner_email);
		const ownerName = Support.text(body.owner_name);
		Support.assert(typeof body.password === 'string' && /^[A-Za-z0-9_-]{32}$/.test(body.password), 'Invalid generated password');
		Support.assert(['free', 'pro', 'team'].includes(body.plan), 'Choose a valid plan');
		Support.assert(body.send_signup_email === undefined || [true, false, 'true', 'false', 'on'].includes(body.send_signup_email), 'Choose whether to send a signup confirmation email');
		const sendSignupEmail = body.send_signup_email === true || body.send_signup_email === 'true' || body.send_signup_email === 'on';
		const password = await Security.password(body.password);
		let account; let user;
		try {
			await Models.mongoose.connection.transaction(async session => {
				Support.assert(!await Models.User.exists({ email }).session(session).read('primary'), 'A user with this email already exists', 409);
				[user] = await Models.User.create([{ name: ownerName, email, password: password.hash }], { session });
				[account] = await Models.Account.create([{ name, admin_override: { plan: body.plan, limits: { people: null, snippets: null, libraries: null, machines: null } } }], { session });
				await Models.Member.create([{ account: account._id, user: user._id, role: 'owner' }], { session });
				await StarterContent.create(account, user, session);
			});
		} catch (error) {
			if (error?.code === 11000 && (error?.keyPattern?.email || error?.keyValue?.email)) Support.assert(false, 'A user with this email already exists', 409);
			throw error;
		}
		const warnings = [];
		try { await Billing.initializeAccount(account, user); } catch { warnings.push('Billing initialization failed; account created.'); }
		if (sendSignupEmail) try { await Auth.login(email, ownerName, { workspace: String(account._id) }); } catch { warnings.push('Signup confirmation email failed; owner can sign in with the generated password.'); }
		return { account: await AdminAccounts.get(String(account._id)), warnings };
	}
	static async update(id, body) {
		Support.id(id);
		let relatedIds = [];
		await Models.mongoose.connection.transaction(async session => {
			const account = await Models.Account.findById(id).session(session).read('primary').lean();
			Support.assert(account && !account.deletion?.requested_at, 'Account missing or deletion in progress', 409);
			Support.assert(body.revision === (account.admin_revision || 0), 'Account changed; reopen its details before saving', 409);
			const update = {};
			if (body.name !== undefined) update.name = Support.text(body.name);
			if (body.is_active !== undefined) { Support.assert(typeof body.is_active === 'boolean', 'Invalid account status'); update.is_active = body.is_active; }
			if (body.override !== undefined) update.admin_override = AdminAccounts.override(body.override);
			await Models.Account.updateOne({ _id: id }, { $set: update, $inc: { admin_revision: 1 } }, { session });
			const owner = await Models.Member.findOne({ account: id, role: 'owner' }).session(session).read('primary').lean();
			if (body.owner_name !== undefined || body.owner_email !== undefined) {
				Support.assert(owner, 'Owner changed. Reopen the account before saving.', 409);
				const user = await Models.User.findById(owner.user).session(session).read('primary').lean();
				Support.assert(user && body.owner_version === AdminAccounts.ownerVersion(user), 'Owner changed. Reopen the account before saving.', 409);
				const profile = { ...(body.owner_name !== undefined ? { name: Support.text(body.owner_name) } : {}), ...(body.owner_email !== undefined ? { email: Security.email(body.owner_email) } : {}) };
				const changedEmail = profile.email && profile.email !== user.email;
				await Models.User.updateOne({ _id: owner.user }, { $set: profile, ...(changedEmail ? { $inc: { auth_version: 1 } } : {}) }, { session });
				relatedIds = (await Models.Member.find({ user: owner.user, role: 'owner', account: { $ne: id } }).select('account').session(session).read('primary').lean()).map(member => member.account);
				await Models.Account.updateMany({ _id: { $in: relatedIds }, 'deletion.requested_at': null }, { $inc: { admin_revision: 1 } }, { session });
				if (changedEmail) await Models.Ticket.deleteMany({ $or: [{ email: user.email }, { 'data.user': String(user._id) }] }, { session });
			}
		});
		return { ...await AdminAccounts.get(id), related: await AdminAccounts.decorate(await Models.Account.find({ _id: { $in: relatedIds }, 'deletion.requested_at': null }).lean()) };
	}
	static csvCell(value) { const text = String(value ?? ''); return '"' + (/^[\s]*[=+@-]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"'; }
	static async csv() {
		const memberships = await Models.Member.find({}).lean();
		const [users, accounts] = await Promise.all([Models.User.find({}).select('name email').lean(), Models.Account.find({}).select('name').lean()]);
		const userMap = new Map(users.map(user => [String(user._id), user])); const accountMap = new Map(accounts.map(account => [String(account._id), account]));
		return [['Account ID', 'Account', 'User ID', 'Name', 'Email', 'Role'], ...memberships.map(member => [member.account, accountMap.get(String(member.account))?.name, member.user, userMap.get(String(member.user))?.name, userMap.get(String(member.user))?.email, member.role])].map(row => row.map(AdminAccounts.csvCell).join(',')).join('\r\n');
	}
	static async requestDeletion(id, confirmation) {
		Support.id(id); Support.assert(confirmation === id, 'Type the account ID to confirm deletion');
		await Models.Account.updateOne({ _id: id, 'deletion.requested_at': null }, { $set: { is_active: false, 'deletion.requested_at': new Date(), 'deletion.stage': 'requested', 'deletion.error': '' }, $inc: { admin_revision: 1 } });
		return AdminAccounts.get(id);
	}
	static async deletionSummary(userId) {
		const user = await Models.User.findById(userId).lean();
		Support.assert(user, 'Sign in required', 401);
		const memberships = await Models.Member.find({ user: userId }).lean();
		const accounts = await Models.Account.find({ _id: { $in: memberships.map(member => member.account) } }).select('name').lean();
		return { user, accounts: accounts.map(account => ({ id: String(account._id), name: account.name, owned: memberships.some(member => Support.equal(member.account, account._id) && member.role === 'owner') })) };
	}
	static async requestUserDeletion(userId, body) {
		await Models.mongoose.connection.transaction(async session => {
			const user = await Models.User.findOneAndUpdate({ _id: userId }, { $inc: { activity_sequence: 1 } }, { session, returnDocument: 'after' }).lean();
			Support.assert(user && body.confirmation === user.email && body.confirm === true, 'Confirm deletion using your email address');
			if (user.deletion?.requested_at) return;
			const memberships = await Models.Member.find({ user: userId }).session(session).read('primary').lean();
			const ids = memberships.map(member => String(member.account)).sort();
			Support.assert(Array.isArray(body.accounts) && JSON.stringify([...body.accounts].sort()) === JSON.stringify(ids), 'Your accounts changed. Reload and review them before deleting.', 409);
			await AdminAccounts.markUserDeletion(user, memberships, session);
		});
		return { requested: true };
	}
	static async markUserDeletion(user, memberships, session, silent = false) {
		const userId = user._id;
		const ids = memberships.map(member => String(member.account)).sort();
		const owned = memberships.filter(member => member.role === 'owner').map(member => member.account);
		const accounts = new Set(ids);
		for (const [name, field] of [['Library', 'creator'], ['Library', 'members'], ['Library', 'purge_readers'], ['Group', 'users'], ['Device', 'user'], ['Integration', 'user'], ['Conflict', 'user'], ['Operation', 'user'], ['UsageEvent', 'user'], ['PersonalAbbreviation', 'user']]) for (const id of await Models[name].distinct('account', { [field]: userId }).session(session).read('primary')) if (id) accounts.add(String(id));
		for (const row of await Models.MigrationBackup.find({ $or: [{ 'payload.user': { $in: [user._id, String(user._id)] } }, { 'payload.creator': { $in: [user._id, String(user._id)] } }] }).select('payload.account').session(session).read('primary').lean()) if (row.payload?.account) accounts.add(String(row.payload.account));
		const reviewAccounts = [...accounts].filter(id => !owned.some(value => String(value) === id));
		await Models.User.updateOne({ _id: userId }, { $set: { 'deletion.requested_at': new Date(), 'deletion.accounts': [...accounts], 'deletion.owned_accounts': owned, 'deletion.review_accounts': reviewAccounts, 'deletion.next_attempt_at': new Date(), 'deletion.error': '', ...(silent ? { 'deletion.silent': true } : {}) }, $inc: { auth_version: 1 } }, { session });
		await Models.Account.updateMany({ _id: { $in: owned }, 'deletion.requested_at': null }, { $set: { is_active: false, 'deletion.requested_at': new Date(), 'deletion.stage': 'requested', 'deletion.error': '' }, $inc: { admin_revision: 1, activity_sequence: 1 } }, { session });
		await Models.Device.updateMany({ user: userId }, { $set: { revoked: true } }, { session });
		await Models.Integration.updateMany({ user: userId }, { $set: { revoked: true } }, { session });
	}
	// Deletes signups that never confirmed their email; users who joined another team keep their account.
	static async expireUnconfirmed(now = new Date()) {
		const summary = { checked: 0, deleted: 0, kept: 0 };
		let lastId;
		// Bounded batches keep one run short while still keeping up with bursts of signups.
		for (let batch = 0; batch < 20; batch++) {
			const users = await Models.User.find({ ...(lastId ? { _id: { $gt: lastId } } : {}), email_confirm_by: { $lte: now }, email_confirmation_retained: { $ne: true }, 'deletion.requested_at': null }).select('_id').sort({ _id: 1 }).limit(25).lean();
			if (!users.length) break;
			lastId = users.at(-1)._id;
			for (const { _id } of users) {
				summary.checked++;
				try {
					const outcome = await Models.mongoose.connection.transaction(async session => {
						const user = await Models.User.findOneAndUpdate({ _id, email_confirm_by: { $lte: now }, email_confirmation_retained: { $ne: true }, 'deletion.requested_at': null }, { $inc: { activity_sequence: 1 } }, { session, returnDocument: 'after' }).lean();
						if (!user) return;
						const memberships = await Models.Member.find({ user: _id }).session(session).read('primary').lean();
						const solo = memberships.length === 1 && memberships[0].role === 'owner' && await Models.Member.countDocuments({ account: memberships[0].account }).session(session).read('primary') === 1;
						// Legacy checkouts may still be awaiting a payment webhook when confirmation expires.
						const account = solo && await Support.transactionRead(Models.Account.findById(memberships[0].account).select('billing.status +billing.checkout.session_id +billing.stripe_subscription_id').lean(), session);
						const billing = account?.billing;
						const subscribed = billing?.stripe_subscription_id && !Billing.terminalSubscription(billing.status);
						if (!solo || subscribed || billing?.checkout?.session_id) {
							const pending = solo && (!subscribed || billing.status === 'incomplete');
							const update = pending ? { email_confirm_by: new Date(now.getTime() + Auth.confirmWindow) } : { email_confirmation_retained: true };
							await Models.User.updateOne({ _id }, { $set: update }, { session });
							return 'kept';
						}
						await AdminAccounts.markUserDeletion(user, memberships, session, true);
						return 'deleted';
					});
					if (outcome) summary[outcome]++;
				} catch (error) { summary.failed = (summary.failed || 0) + 1; console.error(`Unconfirmed signup cleanup will retry: ${error.message}`); }
			}
		}
		return summary;
	}
	static async personalDeletions(reviewed = null) {
		const users = reviewed ? [reviewed] : await Models.User.find({ 'deletion.requested_at': { $ne: null } }).select('email deletion').sort({ 'deletion.requested_at': 1 }).lean();
		const ids = users.flatMap(user => user.deletion.accounts);
		const accounts = await Models.Account.find({ _id: { $in: ids } }).select('name deletion.stage deletion.error').lean();
		return users.map(user => ({ ...user, accounts: user.deletion.accounts.map(id => ({ id: String(id), account: accounts.find(account => Support.equal(account._id, id)), review: user.deletion.review_accounts.some(value => Support.equal(value, id)) })) }));
	}
	static async reviewUserDeletion(id, confirmation, actor = 'system-admin') {
		Support.assert(confirmation === id, 'Confirm the personal-data review with the user ID');
		const reviewed = await Models.mongoose.connection.transaction(async session => {
			const now = new Date();
			const user = await Models.User.findOneAndUpdate({ _id: Support.id(id), 'deletion.requested_at': { $ne: null }, 'deletion.reviewed_at': null }, { $set: { 'deletion.reviewed_at': now, 'deletion.next_attempt_at': now, 'deletion.error': '' } }, { session, returnDocument: 'after' }).select('email deletion').lean();
			Support.assert(user, 'Request already reviewed or completed', 409);
			// A review belongs to the system. Keep the audit ID and timestamp without retaining the requester's identity.
			await Models.AdminAudit.create([{ actor, operation: 'user.deletion.review', status: 200, createdAt: now }], { session });
			return user;
		});
		return (await AdminAccounts.personalDeletions(reviewed))[0];
	}
	static async purgeUser(userId) {
		const pending = await Models.User.findOne({ _id: userId, 'deletion.requested_at': { $ne: null } }).lean();
		if (!pending || (pending.deletion.review_accounts?.length && !pending.deletion.reviewed_at)) return;
		// Existing requests must finish before deleting their durable results.
		if (await Models.AccountLease.exists({ account: { $in: pending.deletion.accounts }, expires: { $gt: new Date() } })) return;
		if (await Models.Account.exists({ _id: { $in: pending.deletion.owned_accounts } })) return;
		try {
			await Models.mongoose.connection.transaction(async session => {
				const user = await Models.User.findOneAndUpdate({ _id: userId, 'deletion.requested_at': { $ne: null } }, { $inc: { activity_sequence: 1 } }, { session, returnDocument: 'after' }).lean();
				if (!user) return;
				for (const accountId of user.deletion.accounts) {
					const account = await Models.Account.findOneAndUpdate({ _id: accountId }, { $inc: { sequence: 1, activity_sequence: 1 } }, { session, returnDocument: 'after' }).lean();
					if (!account) continue;
					// Erase libraries created by this person, including shared and former-team libraries.
					const libraries = await Models.Library.find({ account: accountId, creator: userId }).session(session).read('primary').lean();
					const libraryIds = libraries.map(library => library._id);
					const snippets = await Models.Snippet.find({ library: { $in: libraryIds } }).select('id content').session(session).read('primary').lean();
					const conflicts = await Models.Conflict.find({ account: accountId, $or: [{ library: { $in: libraryIds } }, { user: userId }] }).select('local base server').session(session).read('primary').lean();
					const assetIds = Libraries.assetReferences([snippets, conflicts]);
					await Models.PersonalAbbreviation.deleteMany({ account: accountId, snippet: { $in: snippets.map(snippet => snippet.id) } }, { session });
					await Models.Operation.deleteMany({ account: accountId, $or: [{ 'result.library_id': { $in: libraryIds.map(String) } }, { 'result.library_ids': { $in: libraryIds.map(String) } }] }, { session });
					await Models.Snippet.deleteMany({ library: { $in: libraryIds } }, { session });
					await Models.Conflict.deleteMany({ account: accountId, $or: [{ library: { $in: libraryIds } }, { user: userId }] }, { session });
					await Models.Library.deleteMany({ _id: { $in: libraryIds } }, { session });
					const references = [...libraryIds, ...libraryIds.map(String)];
					await Models.MigrationBackup.deleteMany({ $or: [{ 'payload.library': { $in: references } }, { source_collection: 'libraries', 'payload._id': { $in: references } }, { 'payload.result.library._id': { $in: references } }, { 'payload.result.library_id': { $in: references } }, { 'payload.result.library_ids': { $in: references } }] }, { session });
					await Models.Library.updateMany({ account: accountId }, { $pull: { members: userId, purge_readers: userId } }, { session });
					await Models.Group.updateMany({ account: accountId, users: userId }, { $pull: { users: userId }, $inc: { revision: 1 } }, { session });
					await Libraries.cleanupAssets(accountId, session, { id: { $in: assetIds } });
					await Models.Change.create([{ account: accountId, sequence: account.sequence, kind: 'membership' }], { session });
				}
				const grants = await Models.Integration.find({ user: userId }).select('_id').session(session).read('primary').lean();
				await Models.IntegrationToken.deleteMany({ grant: { $in: grants.map(grant => grant._id) } }, { session });
				for (const name of ['Member', 'Passkey', 'Device', 'Integration', 'PersonalAbbreviation', 'Conflict', 'Operation', 'UsageEvent', 'StatisticsPreference', 'AiSetting', 'AiUsage', 'AiRequest', 'SsoLog', 'ApiAudit', 'SignupNotification']) await Models[name].deleteMany({ user: userId }, { session });
				const sourceField = 'sources_by_user.' + String(userId);
				await Models.SnippetAsset.updateMany({ $or: [{ [sourceField]: { $exists: true } }, { staged_by: userId }] }, { $unset: { [sourceField]: '' }, $pull: { staged_by: userId } }, { session });
				for (const model of [Models.Library, Models.Snippet]) await model.updateMany({ trashed_by: String(userId) }, { $unset: { trashed_by: '' } }, { session });
				await Models.OAuthClient.updateMany({ created_by: userId }, { $unset: { created_by: '' } }, { session });
				await Models.Ticket.deleteMany({ $or: [{ email: user.email }, { 'data.user': { $in: [user._id, String(user._id)] } }] }, { session });
				await Models.MigrationBackup.deleteMany({ $or: [{ 'payload.user': { $in: [user._id, String(user._id)] } }, { 'payload.creator': { $in: [user._id, String(user._id)] } }, { source_collection: 'users', 'payload._id': { $in: [user._id, String(user._id)] } }] }, { session });
				if (!user.deletion.silent) await Models.Ticket.create([{ hash: 'deletion-complete-' + userId, kind: 'deletion-complete', email: user.email, data: {} }], { session });
				await Models.User.deleteOne({ _id: userId }, { session });
			});
		} catch (error) { await Models.User.updateOne({ _id: userId }, { $set: { 'deletion.error': 'Personal data cleanup will retry automatically.' } }); throw error; }
	}
	static async retry(id) {
		const result = await Models.Account.updateOne({ _id: Support.id(id), 'deletion.stage': 'failed' }, { $set: { 'deletion.stage': 'requested', 'deletion.error': '' }, $inc: { admin_revision: 1 } });
		Support.assert(result.matchedCount, 'No failed deletion to retry', 409);
		return AdminAccounts.get(id);
	}
	static async cancelBilling(account, stripe = null) {
		const billing = account.billing || {};
		if (!billing.stripe_customer_id && !billing.stripe_subscription_id && !billing.stripe_free_subscription_id && !billing.scheduled_change?.schedule_id) return;
		stripe ||= Billing.stripe();
		const subscriptions = new Set([billing.stripe_subscription_id, billing.stripe_free_subscription_id].filter(Boolean));
		const schedules = new Set([billing.scheduled_change?.schedule_id].filter(Boolean));
		let customerPresent = false;
		if (billing.stripe_customer_id) { try { customerPresent = !(await stripe.customers.retrieve(billing.stripe_customer_id)).deleted; } catch (error) { if (error.code !== 'resource_missing') throw error; } }
		if (customerPresent) {
			for await (const checkout of stripe.checkout.sessions.list({ customer: billing.stripe_customer_id, status: 'open', limit: 100 })) { try { await stripe.checkout.sessions.expire(checkout.id); } catch (error) { const current = await stripe.checkout.sessions.retrieve(checkout.id); if (current.status === 'open') throw error; } }
			for await (const schedule of stripe.subscriptionSchedules.list({ customer: billing.stripe_customer_id, limit: 100 })) if (['active', 'not_started'].includes(schedule.status)) schedules.add(schedule.id);
			for await (const subscription of stripe.subscriptions.list({ customer: billing.stripe_customer_id, status: 'all', limit: 100 })) if (!['canceled', 'incomplete_expired'].includes(subscription.status)) subscriptions.add(subscription.id);
		}
		for (const id of schedules) { try { const schedule = await stripe.subscriptionSchedules.retrieve(id); if (['active', 'not_started'].includes(schedule.status)) await stripe.subscriptionSchedules.cancel(id, { invoice_now: false, prorate: false }); } catch (error) { if (error.code !== 'resource_missing') throw error; } }
		for (const id of subscriptions) { try { const subscription = await stripe.subscriptions.retrieve(id); if (!['canceled', 'incomplete_expired'].includes(subscription.status)) await stripe.subscriptions.cancel(id, { invoice_now: false, prorate: false }); } catch (error) { if (error.code !== 'resource_missing') throw error; } }
	}
	static removeDomain(account, options = {}) { return WhiteLabel.cleanup(account._id, options); }
	static tickets(account) { return { $or: [{ account: account._id }, { 'data.account': { $in: [account._id, String(account._id)] } }, { 'data.grant': { $in: [...(account.deletion.grants || []), ...(account.deletion.grants || []).map(String)] } }] }; }
	static backups(account) { return { $or: [{ 'payload.account': { $in: [account._id, String(account._id)] } }, { source_collection: 'accounts', 'payload._id': { $in: [account._id, String(account._id)] } }] }; }
	static async purge(id, options = {}) {
		const token = randomUUID();
		const account = await Models.Account.findOneAndUpdate({ _id: id, 'deletion.requested_at': { $ne: null }, 'deletion.stage': { $ne: 'failed' }, $or: [{ 'deletion.lease_until': null }, { 'deletion.lease_until': { $lt: new Date() } }] }, { $set: { 'deletion.lease': token, 'deletion.lease_until': new Date(Date.now() + 300000) } }, { returnDocument: 'after' }).select('+billing.stripe_customer_id +billing.stripe_subscription_id +billing.stripe_free_subscription_id +billing.scheduled_change.schedule_id +white_label.cloudflare_hostname_id').lean();
		if (!account) return { pending: true };
		const lock = { _id: account._id, 'deletion.lease': token };
		const attempt = randomUUID();
		let stage = 'draining';
		let check;
		let outcome = 'pending';
		console.info(`Account purge started attempt=${attempt}`);
		const heartbeat = setInterval(() => Models.Account.updateOne(lock, { $set: { 'deletion.lease_until': new Date(Date.now() + 300000) } }).catch(() => console.error(`Purge lease renewal failed attempt=${attempt}`)), 30000); heartbeat.unref();
		try {
			if (await Models.AccountLease.exists({ account: account._id, expires: { $gt: new Date() } })) return { pending: true };
			const memberships = await Models.Member.find({ account: account._id }).select('user').lean();
			const grants = await Models.Integration.find({ account: account._id }).select('_id user').lean();
			const devices = await Models.Device.find({ account: account._id }).select('user').lean();
			const formerUsers = new Set();
			for (const name of ['Library', 'Conflict', 'Operation', 'ApiAudit']) for (const value of await Models[name].distinct(name === 'Library' ? 'creator' : 'user', { account: account._id })) if (value) formerUsers.add(String(value));
			for (const [name, field] of [['Group', 'users'], ['Library', 'members'], ['Library', 'purge_readers'], ['Ticket', 'data.user']]) for (const value of await Models[name].distinct(field, { account: account._id })) if (/^[a-f0-9]{24}$/.test(String(value))) formerUsers.add(String(value));
			const historical = await Models.MigrationBackup.find(AdminAccounts.backups(account)).select('payload.user payload.creator').lean();
			await Models.Account.updateOne(lock, { $addToSet: { 'deletion.users': { $each: [...memberships, ...grants, ...devices, ...[...formerUsers].map(user => ({ user })), ...historical.map(row => row.payload)].map(row => row.user || row.creator).filter(Boolean) }, 'deletion.grants': { $each: grants.map(grant => grant._id) } } });
			account.deletion = (await Models.Account.findOne(lock).select('deletion').lean()).deletion;
			stage = 'external'; await Models.Account.updateOne(lock, { $set: { 'deletion.stage': stage }, $inc: { admin_revision: 1 } });
			await (options.cancelBilling || AdminAccounts.cancelBilling)(account);
			await AdminAccounts.removeDomain(account, options);
			const directory = join(options.assetsRoot || WhiteLabel.assetsRoot(), String(account._id));
			await rm(directory, { recursive: true, force: true });
			stage = 'database'; await Models.Account.updateOne(lock, { $set: { 'deletion.stage': stage }, $inc: { admin_revision: 1 } });
			for (const name of AdminAccounts.owned) await Models[name].deleteMany({ account: account._id });
			await Models.IntegrationToken.deleteMany({ grant: { $in: account.deletion.grants } });
			await Models.Ticket.deleteMany(AdminAccounts.tickets(account));
			await Models.MigrationBackup.deleteMany(AdminAccounts.backups(account));
			stage = 'users';
			for (const userId of account.deletion.users) await Models.mongoose.connection.transaction(async session => {
				const user = await Models.User.findOneAndUpdate({ _id: userId }, { $inc: { activity_sequence: 1 } }, { session, returnDocument: 'after' }).lean();
				if (!user || user.deletion?.requested_at) return;
				const memberships = await Models.Member.find({ user: userId }).select('account').session(session).read('primary').lean();
				if (await Models.Account.exists({ _id: { $in: memberships.map(member => member.account) } }).session(session).read('primary')) return;
				await Models.Member.deleteMany({ user: userId }, { session });
				await Models.Passkey.deleteMany({ user: userId }, { session });
				await Models.Ticket.deleteMany({ $or: [{ email: user.email }, { 'data.user': { $in: [userId, String(userId)] } }] }, { session });
				await Models.UsageEvent.deleteMany({ user: userId }, { session });
				await Models.StatisticsPreference.deleteMany({ user: userId }, { session });
				await Models.AiSetting.deleteMany({ user: userId }, { session });
				await Models.AiUsage.deleteMany({ user: userId }, { session });
				await Models.AiRequest.deleteMany({ user: userId }, { session });
				await Models.User.deleteOne({ _id: userId }, { session });
			});
			stage = 'verification';
			for (const name of AdminAccounts.owned) {
				check = name;
				Support.assert(!await Models[name].exists({ account: account._id }), 'Account records remain', 409);
			}
			check = 'Ticket';
			Support.assert(!await Models.Ticket.exists(AdminAccounts.tickets(account)), 'Account references remain', 409);
			check = 'IntegrationToken';
			Support.assert(!await Models.IntegrationToken.exists({ grant: { $in: account.deletion.grants } }), 'Account references remain', 409);
			check = 'MigrationBackup';
			Support.assert(!await Models.MigrationBackup.exists(AdminAccounts.backups(account)), 'Account references remain', 409);
			check = 'files';
			await access(directory).then(() => { throw new Error('Account files remain'); }, error => { if (error.code !== 'ENOENT') throw error; });
			check = 'AccountLease';
			await Models.AccountLease.deleteMany({ account: account._id });
			check = 'Account';
			await Models.Account.deleteOne(lock);
			outcome = 'deleted';
			return { deleted: String(account._id) };
		} catch (error) {
			outcome = 'failed';
			console.error(`Account purge failed during ${stage}: attempt=${attempt}${check ? ` check=${check}` : ''}`);
			await Models.Account.updateOne(lock, { $set: { 'deletion.stage': 'failed', 'deletion.error': `Cleanup failed during ${stage}; correct the service configuration and retry.` }, $inc: { admin_revision: 1 } });
			throw error;
		} finally {
			clearInterval(heartbeat);
			try { await Models.Account.updateOne(lock, { $unset: { 'deletion.lease': '', 'deletion.lease_until': '' } }); }
			catch (error) { console.error(`Purge lease release failed attempt=${attempt}`); throw error; }
			if (outcome !== 'failed') console.info(`Account purge ${outcome} attempt=${attempt}`);
		}
	}
	static async sendDeletionConfirmations(clock = () => new Date()) {
		const now = clock();
		const due = time => ({ kind: 'deletion-complete', 'data.next_attempt_at': { $not: { $gt: time } } });
		const max = SignupNotifications.maxAttempts;
		const failure = { $set: { kind: 'deletion-mail-failed', 'data.failed_at': now, expires: new Date(+now + 30 * 86400000) }, $unset: { email: '', 'data.next_attempt_at': '' } };
		// A sender can disappear after its final claim. Retire the address once its lease expires.
		const exhausted = await Models.Ticket.updateMany({ ...due(now), 'data.attempts': { $gte: max } }, failure);
		if (exhausted.modifiedCount) console.error(`Deletion confirmation outcome unknown for ${exhausted.modifiedCount} expired deliveries`);
		for (let i = 0; i < 25; i++) {
			const started = clock();
			const ticket = await Models.Ticket.findOneAndUpdate({ ...due(started), 'data.attempts': { $not: { $gte: max } } }, { $inc: { 'data.attempts': 1 }, $set: { 'data.next_attempt_at': new Date(+started + SignupNotifications.retryDelay) } }, { sort: { 'data.next_attempt_at': 1, _id: 1 }, returnDocument: 'after' }).lean();
			if (!ticket) break;
			try {
				await Auth.mail.sendMail({ to: ticket.email, messageId: `<typerelay-deletion-${ticket._id}@typerelay.com>`, subject: 'Your Typerelay account has been deleted', text: 'Your Typerelay sign-in and personal data have been deleted. Accounts you owned have been deleted and their subscriptions canceled. Libraries you created, including shared libraries, have been deleted. Personal contributions in other people’s libraries have been reviewed before completing this request. Legally required billing records and backup retention remain subject to our Privacy Policy: https://typerelay.com/privacy-policy/' });
			} catch {
				if (ticket.data.attempts === max) {
					await Models.Ticket.updateOne({ _id: ticket._id, kind: 'deletion-complete', 'data.attempts': max }, failure);
					console.error('Account deletion confirmation delivery exhausted');
				} else console.error('Account deletion confirmation will retry');
				continue;
			}
			// A confirmed delivery also settles an earlier attempt that completed after its lease.
			await Models.Ticket.deleteOne({ _id: ticket._id });
		}
	}
	static async recover() {
		const accounts = await Models.Account.find({ 'deletion.requested_at': { $ne: null }, 'deletion.stage': { $ne: 'failed' } }).select('_id').limit(25).lean();
		for (const account of accounts) { try { await AdminAccounts.purge(account._id); } catch { /* Failure is durable and visible to the administrator. */ } }
		const users = await Models.User.find({ 'deletion.requested_at': { $type: 'date' }, 'deletion.next_attempt_at': { $lte: new Date() }, $or: [{ 'deletion.review_accounts': { $size: 0 } }, { 'deletion.reviewed_at': { $ne: null } }] }).sort({ 'deletion.next_attempt_at': 1 }).select('_id').limit(25).lean();
		for (const user of users) { try { await Models.User.updateOne({ _id: user._id }, { $set: { 'deletion.next_attempt_at': new Date(Date.now() + 300000) } }); await AdminAccounts.purgeUser(user._id); } catch { console.error('Personal account deletion will retry'); } }
		await AdminAccounts.sendDeletionConfirmations();
		return { checked: accounts.length + users.length };
	}
}

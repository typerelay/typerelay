// Account membership and PKCE patterns adapted from Streamient (AGPL-3.0).
import nodemailer from 'nodemailer';
import { AdminSettings } from './admin_settings.js';
import { AccountAccess } from './account_access.js';
import { scopes } from '../api/catalog.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mongoose, User, Account, Member, Ticket, Device, Integration, IntegrationToken, OAuthClient, Passkey } from '../model/index.js';
import { Fault, Support } from './support.js';
import { Security } from './security.js';
import { Billing } from './billing.js';
import { Helpmonks } from './helpmonks.js';
import { SignupNotifications } from './signup_notifications.js';
import { StarterContent } from './starter_content.js';
import bcrypt from 'bcryptjs';
import { hostedServers } from '../public/server-region.js';

export class Auth {
	static origin = process.env.APP_URL || 'http://localhost:3040';
	static regionLinks(req) {
		const canonical = new URL(Auth.origin);
		if (req.boundAccount || canonical.hostname !== req.hostname) return null;
		const hosted = Object.values(hostedServers).includes(canonical.origin);
		if (!hosted && !(process.env.NODE_ENV === 'development' && Billing.hosted())) return null;
		const eu = canonical.origin === hostedServers.eu;
		return [{ name: eu ? 'Sign in to the US' : 'Sign in to Europe', href: (eu ? hostedServers.us : hostedServers.eu) + '/login' }];
	}
	static recoveryPath(value) { return typeof value === 'string' && /^\/auth\/sso\/[a-f0-9]{24}\/recovery$/.test(value); }
	static adsDestination = 'AW-11228128444/Wj_dCIWk3Z4dELzJ_ukp';
	static adsEnabled(req) { return process.env.NODE_ENV === 'production' && Billing.hosted() && Auth.origin === 'https://app.typerelay.com' && (!req || (!req.boundAccount && req.hostname === 'app.typerelay.com')); }
	static attribution(source = {}) {
		const result = {};
		for (const key of ['gclid', 'gbraid', 'wbraid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'matchtype', 'device', 'landing_path']) {
			if (typeof source[key] !== 'string') continue;
			const value = source[key].replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, key === 'landing_path' ? 500 : 250);
			if (!value || (['gclid', 'gbraid', 'wbraid'].includes(key) && !/^[A-Za-z0-9._~-]+$/.test(value))) continue;
			if (key === 'matchtype' && !/^[bep]$/.test(value)) continue;
			if (key === 'device' && !/^[cmt]$/.test(value)) continue;
			if (key === 'landing_path' && (!value.startsWith('/') || value.startsWith('//'))) continue;
			result[key] = key === 'landing_path' ? value.split(/[?#]/)[0] : value;
		}
		return result;
	}
	static async signupConversion(req) {
		if (!Auth.adsEnabled(req) || !req.session.user || !req.session.signupConversion) return null;
		const account = await Account.findOne({ _id: req.session.signupConversion.account, is_active: true, 'deletion.requested_at': null }).select('+acquisition').lean();
		if (!account?.acquisition?.transaction_id || !await Member.exists({ account: account._id, user: req.session.user, role: 'owner' })) return null;
		return account.acquisition;
	}
	static smtpIndex = 0;
	static smtpTransports = new Map();
	static mail = { sendMail: (message, template) => Auth.sendMail(message, template) };
	static smtpServers(env = process.env) {
		const configured = String(env.SMTP_SERVERS || '').trim();
		if (!configured) return [{ name: 'mail', host: 'mail', port: 1025, secure: false, user: '', pass: '', from: env.SMTP_FROM || 'TypeRelay <noreply@localhost>' }];
		let servers;
		try { servers = JSON.parse(configured); } catch { Support.assert(false, 'SMTP_SERVERS must be valid JSON', 500); }
		Support.assert(Array.isArray(servers) && servers.length, 'SMTP_SERVERS must be a non-empty JSON array', 500);
		return servers.map((server, index) => {
			Support.assert(server && typeof server === 'object' && server.host, `SMTP_SERVERS[${index}].host is required`, 500);
			const port = Number(server.port || 587);
			Support.assert(Number.isInteger(port) && port > 0 && port <= 65535, `SMTP_SERVERS[${index}].port is invalid`, 500);
			return { name: server.name || `smtp-${index + 1}`, host: String(server.host), port, secure: server.secure === undefined ? port === 465 : Boolean(server.secure), user: String(server.user || ''), pass: String(server.pass || ''), from: String(server.from || env.SMTP_FROM || 'TypeRelay <noreply@localhost>') };
		});
	}
	static nextSmtpServer(servers) {
		const server = servers[Auth.smtpIndex % servers.length];
		Auth.smtpIndex = (Auth.smtpIndex + 1) % servers.length;
		return server;
	}
	static smtpRejected(error) {
		return (error.responseCode >= 400 && error.responseCode < 600) || ['ECONNREFUSED', 'ENOTFOUND', 'EDNS', 'EAUTH'].includes(error.code);
	}
	static async sendMail(message, template) {
		const servers = Auth.smtpServers();
		const start = Auth.smtpIndex; Auth.nextSmtpServer(servers);
		let failure;
		// Round-robin picks the first server; on failure each remaining server gets one attempt.
		for (let attempt = 0; attempt < servers.length; attempt++) {
			const server = servers[(start + attempt) % servers.length];
			const key = `${server.name}:${server.host}:${server.port}:${server.user}`;
			if (!Auth.smtpTransports.has(key)) Auth.smtpTransports.set(key, nodemailer.createTransport({ host: server.host, port: server.port, secure: server.secure, auth: server.user ? { user: server.user, pass: server.pass } : undefined }));
			try { return await Auth.smtpTransports.get(key).sendMail({ ...message, from: server.from }); } catch (error) {
				if (template === 'email-confirmation' && !Auth.smtpRejected(error)) throw error;
				failure = error; console.warn(`SMTP ${server.name} failed: ${error.message}`);
			}
		}
		throw failure;
	}
	static invitationToken(path) { return typeof path === 'string' && /^\/\?invite=([a-zA-Z0-9_-]{16,256})$/.exec(path)?.[1]; }
	static invitationFilter(email, token) {
		const hash = Support.hash(Support.text(token, 256));
		const now = new Date();
		return { $or: [{ hash }, { 'data.previous_links': { $elemMatch: { hash, expires: { $gt: now } } } }], kind: 'invite', email, expires: { $gt: now } };
	}
	static async login(email, name, options = {}) {
		email = Support.text(email, 254).toLowerCase();
		Support.assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 'Enter a valid email');
		const token = Support.token();
		const origin = options.origin || Auth.origin;
		// An admin-created signup targets a workspace without binding the link to its custom domain.
		const workspace = options.account || options.workspace;
		if (workspace) { await AccountAccess.acquire(workspace); AccountAccess.assert(await Account.findById(workspace).lean()); }
		let continuation = options.return_to ? Auth.continuation(options.return_to) : undefined;
		const invitation = Auth.invitationToken(continuation);
		if (invitation && (workspace || !await Ticket.exists(Auth.invitationFilter(email, invitation)))) continuation = undefined;
		const data = { ...(name ? { name: Support.text(name) } : {}), ...(options.account ? { account: String(options.account) } : {}), ...(continuation ? { return_to: continuation } : {}), ...(Auth.adsEnabled() ? { acquisition: Auth.attribution(options.acquisition) } : {}), origin };
		await mongoose.connection.transaction(async session => {
			if (workspace) await AccountAccess.fence(workspace, session);
			await User.updateOne({ email }, { $inc: { activity_sequence: 1 } }, { session });
			await Ticket.create([{ hash: Support.hash(token), kind: 'login', email, ...(workspace ? { account: workspace } : {}), data, expires: new Date(Date.now() + 900000) }], { session });
		});
		await AdminSettings.send(name ? 'signup' : 'login', email, { url: origin + '/auth/callback?token=' + token, name: data.name });
	}
	static workspacePath(value) { return typeof value === 'string' && /^\/\?account=[a-f0-9]{24}(?:#statistics)?$/.test(value); }
	static continuation(value) {
		if (Auth.workspacePath(value) || Auth.recoveryPath(value) || Auth.invitationToken(value)) return value;
		if (typeof value === 'string' && /^\/account\/delete(?:\?user=[a-f0-9]{24})?$/.test(value)) return value;
		Support.assert(typeof value === 'string' && (value.startsWith('/oauth/authorize?') || value.startsWith('/integrations/authorize?')), 'Invalid sign-in continuation');
		const url = new URL(value, Auth.origin);
		Support.assert(url.origin === new URL(Auth.origin).origin, 'Invalid sign-in continuation');
		if (url.pathname === '/oauth/authorize') Auth.redirect(url.searchParams.get('redirect_uri'), url.searchParams.get('client_id'));
		return url.pathname + url.search;
	}
	static async consume(token, details = false, context = null) {
		let user;
		let account;
		let signupNotification;
		let confirmedAccount;
		let returnTo;
		await mongoose.connection.transaction(async session => {
			const ticket = await Ticket.findOneAndDelete({ hash: Support.hash(Support.text(token, 256)), kind: 'login', expires: { $gt: new Date() } }, { session }).lean();
			Support.assert(ticket, 'Link expired or already used', 401);
			if (context) Support.assert((!ticket.data?.origin || ticket.data.origin === context.origin) && (ticket.data?.account || null) === (context.account || null), 'Sign-in link belongs to a different site', 401);
			returnTo = ticket.data?.return_to;
			user = await User.findOne({ email: ticket.email }).session(session).read('primary').lean();
			const workspace = ticket.account || ticket.data?.account;
			if (workspace) AccountAccess.assert(await Support.transactionRead(Account.findById(workspace).lean(), session));
			if (workspace) Support.assert(user && await Support.transactionRead(Member.exists({ account: workspace, user: user._id }), session), 'Account access denied', 403);
			if (!user) {
				Support.assert(Security.signupEnabled(), 'Signup is disabled', 403);
				({ user, account, notification: signupNotification } = await Auth.createSignup(ticket.email, ticket.data?.name, ticket.data?.acquisition, session, true));
			} else if (user.email_confirm_by) {
				// A used sign-in link proves ownership; drop credentials whoever signed up may have added before confirmation.
				({ account: confirmedAccount, notification: signupNotification } = await Auth.markConfirmed(user._id, user.email, session, true));
			}
		});
		if (account) await Billing.initializeAccount(account, user).catch(error => console.error(`Stripe setup failed for new TypeRelay account: ${error.message}`));
		Auth.notifySignup(signupNotification);
		const converted = account || confirmedAccount;
		const result = { user: String(user._id), return_to: returnTo ? Auth.continuation(returnTo) : undefined, ...(converted?.acquisition?.transaction_id ? { signup_account: String(converted._id) } : {}) };
		return details ? { ...result, ...(account ? { createdUser: user } : {}) } : result.user;
	}
	static async createSignup(email, name, acquisition, session, confirmed) {
		const [user] = await User.create([{ email, name: name ? Support.text(name) : email.split('@')[0], ...(confirmed ? {} : { email_confirm_by: new Date(Date.now() + Auth.confirmWindow) }) }], { session });
		const tracking = Auth.adsEnabled() ? { ...Auth.attribution(acquisition), transaction_id: 'typerelay-signup-' + randomUUID(), ...(confirmed ? { confirmed_at: new Date() } : {}) } : undefined;
		const [account] = await Account.create([{ name: user.name + '’s team', ...(tracking ? { acquisition: tracking } : {}) }], { session });
		await Member.create([{ account: account._id, user: user._id, role: 'owner' }], { session });
		await StarterContent.create(account, user, session);
		let notification = null;
		if (confirmed && Billing.hosted()) {
			await Helpmonks.queue(account._id, session);
			notification = await SignupNotifications.create(user, account, session);
		}
		return { user, account, notification };
	}
	static confirmWindow = 86400000;
	// Creates an unconfirmed account for a new email address; returns null when the address already exists.
	static async signup(email, name, acquisition) {
		let created;
		try {
			await mongoose.connection.transaction(async session => {
				created = null;
				if (await User.exists({ email }).session(session).read('primary')) return;
				created = await Auth.createSignup(email, name, acquisition, session, false);
				created.confirmation = await Auth.queueConfirmation(created.user, session);
			});
		} catch (error) { if (error.code === 11000) return null; throw error; }
		if (!created) return null;
		await Auth.deliverConfirmation(created.confirmation).catch(() => console.error('Email confirmation delivery not confirmed'));
		await Billing.initializeAccount(created.account, created.user).catch(error => console.error(`Stripe setup failed for new TypeRelay account: ${error.message}`));
		return created.user;
	}
	static async queueConfirmation(user, session, attempts = 1, expires = user.email_confirmation_retained ? new Date(Date.now() + Auth.confirmWindow) : user.email_confirm_by) {
		const token = Support.token();
		const data = { user: String(user._id), attempts, sending: true, next_attempt_at: new Date(Date.now() + SignupNotifications.retryDelay) };
		const [ticket] = await Ticket.create([{ hash: Support.hash(token), kind: 'email-confirm', email: user.email, data, expires }], { session });
		return { ticket, token, name: user.name };
	}
	static async deliverConfirmation({ ticket, token, name }) {
		const claim = { _id: ticket._id, 'data.sending': true };
		try {
			await AdminSettings.send('email-confirmation', ticket.email, { url: Auth.origin + '/auth/confirm-email?token=' + token, name });
		} catch (error) {
			// A timeout may follow acceptance. Only a definite rejection releases the claim for retry.
			if (Auth.smtpRejected(error)) await Ticket.updateOne(claim, ticket.data.attempts < SignupNotifications.maxAttempts ? { $set: { 'data.sending': false } } : { $unset: { 'data.sending': 1, 'data.next_attempt_at': 1 } });
			throw error;
		}
		await Ticket.updateOne(claim, { $set: { 'data.sent_at': new Date() }, $unset: { 'data.sending': 1, 'data.next_attempt_at': 1 } });
	}
	static async sendConfirmation(user) {
		const confirmation = await mongoose.connection.transaction(async session => {
			const current = await User.findOneAndUpdate({ _id: user._id, 'deletion.requested_at': null }, { $inc: { activity_sequence: 1 } }, { session, returnDocument: 'after' }).lean();
			Support.assert(current, 'This account is no longer available', 410);
			Support.assert(current.email_confirm_by, 'Your email address is already confirmed', 409);
			if (!current.email_confirmation_retained && current.email_confirm_by <= new Date()) throw new Fault(410, 'The confirmation deadline has passed. Sign in with a magic link to confirm your email address.', 'confirmation_expired');
			const filter = { kind: 'email-confirm', 'data.user': String(current._id) };
			const recent = await Support.transactionRead(Ticket.findOne({ ...filter, $or: [{ 'data.sent_at': { $gt: new Date(Date.now() - 60000) } }, { 'data.sending': true, 'data.next_attempt_at': { $gt: new Date() } }] }).select('data.sending').lean(), session);
			Support.assert(!recent, recent?.data?.sending ? 'A confirmation email is being sent. Please wait.' : 'A confirmation email was just sent. Wait a minute before sending another.', 429);
			await Ticket.updateMany({ ...filter, 'data.next_attempt_at': { $exists: true } }, { $unset: { 'data.sending': 1, 'data.next_attempt_at': 1 } }, { session });
			return Auth.queueConfirmation(current, session);
		});
		await Auth.deliverConfirmation(confirmation);
	}
	static async retryConfirmations() {
		for (let index = 0; index < 25; index++) {
			const confirmation = await mongoose.connection.transaction(async session => {
				const now = new Date();
				// Expiry permits a manual resend only. Legacy and unacknowledged sends have no explicit rejection.
				const previous = await Ticket.findOneAndUpdate({ kind: 'email-confirm', 'data.sending': false, 'data.next_attempt_at': { $lte: now }, 'data.attempts': { $lt: SignupNotifications.maxAttempts }, expires: { $gt: now } }, { $unset: { 'data.sending': 1, 'data.next_attempt_at': 1 } }, { sort: { 'data.next_attempt_at': 1, _id: 1 }, session, returnDocument: 'after' }).lean();
				if (!previous) return null;
				const user = await User.findOneAndUpdate({ _id: previous.data.user, email: previous.email, 'deletion.requested_at': null, email_confirm_by: { $ne: null }, $or: [{ email_confirm_by: { $gt: now } }, { email_confirmation_retained: true }] }, { $inc: { activity_sequence: 1 } }, { session, returnDocument: 'after' }).lean();
				if (!user) return;
				return Auth.queueConfirmation(user, session, previous.data.attempts + 1, previous.expires);
			});
			if (confirmation === null) break;
			if (confirmation) await Auth.deliverConfirmation(confirmation).catch(() => console.error('Email confirmation delivery failed'));
		}
	}
	static async confirmSignup(token) {
		let ticket, confirmed;
		await mongoose.connection.transaction(async session => {
			ticket = await Ticket.findOneAndDelete({ hash: Support.hash(Support.text(token, 256)), kind: 'email-confirm', expires: { $gt: new Date() } }, { session }).lean();
			Support.assert(ticket, 'Link expired or already used. Sign in and send a new confirmation email.', 401);
			confirmed = await Auth.markConfirmed(ticket.data.user, ticket.email, session);
		});
		Auth.notifySignup(confirmed.notification);
		return { user: ticket.data.user, ...(confirmed.account?.acquisition?.transaction_id ? { signup_account: String(confirmed.account._id) } : {}) };
	}
	static async markConfirmed(userId, email, session, reset = false) {
		const user = await User.findOneAndUpdate({ _id: userId, email, email_confirm_by: { $ne: null }, 'deletion.requested_at': null }, reset ? { $unset: { email_confirm_by: 1, email_confirmation_retained: 1, password: 1, totp_secret: 1, totp_step: 1 }, $set: { totp_enabled: false }, $inc: { auth_version: 1 } } : { $unset: { email_confirm_by: 1, email_confirmation_retained: 1 } }, { session, returnDocument: 'after' }).lean();
		if (!user) return {};
		if (reset) { await Device.updateMany({ user: user._id }, { $set: { revoked: true } }, { session }); await Integration.updateMany({ user: user._id }, { $set: { revoked: true } }, { session }); await Passkey.deleteMany({ user: user._id }, { session }); }
		await Ticket.deleteMany({ kind: 'email-confirm', 'data.user': String(user._id) }, { session });
		const owner = await Member.findOne({ user: user._id, role: 'owner' }).sort({ _id: 1 }).session(session).read('primary').lean();
		const account = owner ? await Account.findOne({ _id: owner.account, 'deletion.requested_at': null }).select('+acquisition').session(session).read('primary').lean() : null;
		if (!account) return { user };
		if (account.acquisition?.transaction_id) await Account.updateOne({ _id: account._id }, { $set: { 'acquisition.confirmed_at': new Date() } }, { session });
		if (!Billing.hosted()) return { user, account };
		await Helpmonks.queue(account._id, session);
		return { user, account, notification: await SignupNotifications.create(user, account, session) };
	}
	static notifySignup(notification) { if (notification) { const sendMail = Auth.mail.sendMail; void SignupNotifications.deliver(notification._id, message => sendMail(message)).catch(error => console.error(`Type Relay signup notification deferred: ${error.message}`)); } }
	static redirect(uri, client = 'typerelay-desktop') {
		let url;
		try { url = new URL(uri); } catch { Support.assert(false, client === 'typerelay-mobile' ? 'Invalid mobile callback URL' : 'Invalid desktop callback URL'); }
		const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.pathname === '/callback';
		const mobile = client === 'typerelay-mobile';
		const browser = client === 'typerelay-browser';
		Support.assert(['typerelay-desktop', 'typerelay-mobile', 'typerelay-browser'].includes(client), 'Invalid client');
		if (browser) { Support.assert(url.href === new URL('/oauth/browser-callback', Auth.origin).href, 'Invalid browser callback URL'); return url.href; }
		const preview = mobile && process.env.NODE_ENV === 'development' && process.env.TYPERELAY_MOBILE_PREVIEW_URL && url.href === process.env.TYPERELAY_MOBILE_PREVIEW_URL + '/oauth/callback';
		const app = url.protocol === (mobile ? 'com.typerelay.mobile:' : 'typerelay:') && url.hostname === 'oauth' && url.pathname === '/callback' && !url.port;
		Support.assert(((!mobile && loopback) || app || preview) && !url.username && !url.password && !url.search && !url.hash, mobile ? 'Invalid mobile callback URL' : 'Invalid desktop callback URL');
		return url.href;
	}
	static async authorize(user, body, context = null) {
		const ctx = context || await Support.context(user, body.account);
		// A reconnect grants no new slot. Verify ownership and the existing device limit at exchange.
		const reconnect = body.client_id === 'typerelay-mobile' && body.reconnect === '1';
		if (!reconnect) await Billing.assertDeviceEnrollment(ctx, null, body.client_id);
		const redirect = Auth.redirect(body.redirect_uri, body.client_id);
		Support.assert(['typerelay-desktop', 'typerelay-mobile', 'typerelay-browser'].includes(body.client_id) && body.code_challenge_method === 'S256' && /^[A-Za-z0-9_-]{43}$/.test(body.code_challenge), 'Invalid PKCE request');
		Support.assert(typeof body.state === 'string' && body.state.length >= 20 && body.state.length <= 256, 'Invalid state');
		const code = Support.token();
		Support.assert((body.client_id !== 'typerelay-mobile' && body.client_id !== 'typerelay-browser' && body.client_type === undefined) || (body.client_id === 'typerelay-mobile' ? ['mobile'] : body.client_id === 'typerelay-browser' ? ['browser'] : ['desktop', 'cli']).includes(body.client_type), 'Invalid client type');
		Support.assert((body.client_id !== 'typerelay-mobile' && body.client_id !== 'typerelay-browser' && body.os === undefined) || (body.client_id === 'typerelay-mobile' ? (redirect.startsWith('https:') || redirect.startsWith('http:') ? ['web'] : ['ios', 'android']) : body.client_id === 'typerelay-browser' ? ['web'] : ['macos', 'windows', 'linux']).includes(body.os), 'Invalid operating system');
		await Ticket.create({ hash: Support.hash(code), kind: 'oauth', account: ctx.account, data: { user, sso_revision: ctx.sso_revision, client: body.client_id, reconnect, redirect, challenge: body.code_challenge, name: Support.text(body.device_name || (body.client_id === 'typerelay-mobile' ? 'TypeRelay mobile' : 'Desktop')), client_type: body.client_type, os: body.os }, expires: new Date(Date.now() + 300000) });
		const url = new URL(redirect);
		url.searchParams.set('code', code);
		url.searchParams.set('state', body.state);
		return url.href;
	}
	static async exchange(body) {
		const accessLifetime = 900;
		const retryable = body.grant_type === 'refresh_token' && body.client_id === 'typerelay-desktop' && body.refresh_request_id !== undefined;
		const refreshToken = body.grant_type === 'refresh_token' ? Support.text(body.refresh_token, 256) : null;
		if (retryable) Support.assert(refreshToken === body.refresh_token && typeof body.refresh_request_id === 'string' && /^[a-f0-9]{64}$/.test(body.refresh_request_id), 'Invalid refresh request');
		// Reconstruct a lost desktop response without storing either token or the retry ID.
		const token = purpose => retryable ? createHmac('sha256', process.env.JWT_SECRET).update(JSON.stringify(['typerelay-desktop-refresh-v1', purpose, refreshToken, body.refresh_request_id])).digest('base64url') : Support.token();
		const access = token('access');
		const reconnect = body.grant_type === 'authorization_code' && body.client_id === 'typerelay-mobile' && body.reconnect_token !== undefined ? Support.text(body.reconnect_token, 256) : null;
		const refresh = token('refresh');
		let device, replaced;
		const expiresIn = await mongoose.connection.transaction(async session => {
			device = null;
			replaced = null;
			if (body.grant_type === 'authorization_code') {
				Support.assert(['typerelay-desktop', 'typerelay-mobile', 'typerelay-browser'].includes(body.client_id) && /^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier), 'Invalid client or verifier');
				const ticket = await Ticket.findOne({ hash: Support.hash(Support.text(body.code, 256)), kind: 'oauth', expires: { $gt: new Date() } }).session(session).read('primary').lean();
				Support.assert(ticket && (ticket.data.client || 'typerelay-desktop') === body.client_id && ticket.data.redirect === Auth.redirect(body.redirect_uri, body.client_id) && ticket.data.challenge === createHash('sha256').update(body.code_verifier).digest('base64url'), 'Invalid authorization code', 401);
				const ctx = await Support.context(ticket.data.user, String(ticket.account), session);
				await Security.credential(ctx, ticket.data);
				Support.assert(Boolean(ticket.data.reconnect) === Boolean(reconnect), 'Invalid reconnect request', 401);
				if (reconnect) {
					const owner = { account: ticket.account, user: ticket.data.user, oauth_client: 'typerelay-mobile', client_type: 'mobile', os: ticket.data.os };
					const previous = await Support.transactionRead(Device.findOne({ ...owner, _id: Support.id(body.reconnect_device), refresh: Support.hash(reconnect) }).lean(), session);
					Support.assert(previous, 'Could not verify this mobile device. Check the account and sign in again.', 401);
					// Support.context fences the account in this transaction. A retry can claim only an unused replacement.
					if (previous.revoked) replaced = String(previous._id);
					const candidate = replaced ? await Support.transactionRead(Device.findOne({ ...owner, pending_replacement_for: previous._id, revoked: false }).lean(), session) : previous;
					if (candidate) {
						let staleSso = false;
						if (candidate.sso_revision !== ticket.data.sso_revision) {
							const account = await Billing.account(ctx.account, session);
							try { Security.checkSso(account, candidate.sso_revision); }
							catch (error) { if (error.status !== 401 && error.code !== 'sso_required') throw error; staleSso = true; }
						}
						if (!staleSso && candidate.refresh_expires > new Date()) {
							await Billing.assertDevice(ctx, candidate, session);
							device = candidate;
						} else {
							Support.assert(staleSso || candidate.access_expires <= new Date(), 'Wait for the current device session to expire and reconnect again.', 409);
							await Device.updateOne({ _id: candidate._id }, { $set: { revoked: true } }, { session });
							replaced = String(previous._id);
						}
					}
				}
				if (!device) {
					await Billing.assertDeviceEnrollment(ctx, session, body.client_id);
					[device] = await Device.create([{ account: ticket.account, user: ticket.data.user, name: ticket.data.name, sso_revision: ticket.data.sso_revision, ...(replaced && { pending_replacement_for: replaced }), client_type: ticket.data.client_type, os: ticket.data.os, oauth_client: ticket.data.client || 'typerelay-desktop' }], { session });
				}
				await Ticket.deleteOne({ _id: ticket._id }, { session });
			} else {
				Support.assert(body.grant_type === 'refresh_token', 'Unsupported grant');
				const current = { refresh: Support.hash(refreshToken) };
				// The access expiry fixes the ten-minute retry window even if last_active changes.
				const retry = retryable && { refresh: Support.hash(refresh), access: Support.hash(access), access_expires: { $gt: new Date(Date.now() + (accessLifetime - 600) * 1000) } };
				const match = retry ? { $or: [current, retry] } : current;
				device = await Support.transactionRead(Device.findOne({ ...match, refresh_expires: { $gt: new Date() }, revoked: false }).lean(), session);
				Support.assert(device, 'Invalid refresh token', 401);
				Support.assert(['typerelay-mobile', 'typerelay-browser'].includes(device.oauth_client) ? body.client_id === device.oauth_client : (!body.client_id || body.client_id === (device.oauth_client || 'typerelay-desktop')), 'Invalid refresh client', 401);
				const ctx = await Support.context(String(device.user), String(device.account), session);
				await Security.credential(ctx, device);
				await Billing.assertDevice(ctx, device, session);
				if (retry && device.refresh !== current.refresh) return Math.floor((device.access_expires - Date.now()) / 1000);
			}
			// Keep the current refresh grant usable if the reconnect response or native credential write fails.
			const credentials = { access: Support.hash(access), access_expires: new Date(Date.now() + accessLifetime * 1000) };
			if (!reconnect || replaced) Object.assign(credentials, { refresh: Support.hash(refresh), refresh_expires: new Date(Date.now() + 90 * 86400000) });
			await Device.updateOne({ _id: device._id }, { $set: credentials, $max: { last_active: new Date() }, ...(!replaced && device.pending_replacement_for && { $unset: { pending_replacement_for: 1 } }) }, { session });
			return accessLifetime;
		});
		return { access_token: access, refresh_token: reconnect && !replaced ? reconnect : refresh, ...(replaced && { replaced_device: replaced }), token_type: 'Bearer', expires_in: expiresIn, account: String(device.account), device: String(device._id), ...(device.oauth_client === 'typerelay-browser' ? {} : { user: String(device.user) }) };
	}
	static async bearer(token) {
		const device = await Device.findOne({ access: Support.hash(token), access_expires: { $gt: new Date() }, revoked: false }).lean();
		Support.assert(device, 'Device authentication expired or revoked', 401);
		const ctx = await Support.context(String(device.user), String(device.account));
		await Security.credential(ctx, device);
		await Billing.assertDevice(ctx, device);
		// Minute precision is enough for "last active"; skip the write on every other request.
		if (device.pending_replacement_for) {
			const claim = await Device.updateOne({ _id: device._id, access: device.access, revoked: false }, { $unset: { pending_replacement_for: 1 }, $max: { last_active: new Date() } }, { timestamps: false });
			Support.assert(claim.matchedCount, 'Device authentication expired or revoked', 401);
		} else if (!device.last_active || +device.last_active < Date.now() - 60000) await Device.updateOne({ _id: device._id, revoked: false }, { $max: { last_active: new Date() } }, { timestamps: false });
		return { ...ctx, device: String(device._id), sso_revision: device.sso_revision };
	}
	static scopes = scopes;
	static apiResource() { return Auth.origin + '/api/v3'; }
	static mcpResource(app = false) { return (process.env.MCP_BASE_URL || 'http://localhost:3041').replace(/\/$/, '') + (app ? '/mcp/app' : '/mcp'); }
	static mcpMetadata() { const resource = new URL(Auth.mcpResource()); return resource.origin + '/.well-known/oauth-protected-resource' + resource.pathname; }
	static oauthConfig() { return { issuer: Auth.origin, authorization_endpoint: Auth.origin + '/integrations/authorize', token_endpoint: Auth.origin + '/integrations/token', registration_endpoint: Auth.origin + '/integrations/register', authorization_server_metadata_url: Auth.origin + '/.well-known/oauth-authorization-server', resource_metadata_url: Auth.mcpMetadata(), api_resource: Auth.apiResource(), mcp_endpoint: Auth.mcpResource(), client_registration: { dynamic_registration_supported: true, pre_registration_supported: true } }; }
	static integrationScopes(scopes) {
		Support.assert(Array.isArray(scopes) && scopes.length && scopes.every(scope => Auth.scopes.includes(scope)), 'Select valid scopes');
		return [...new Set(scopes)].sort();
	}
	static async createIntegration(ctx, body) {
		Billing.assertApi(ctx);
		const token = 'tr_pat_' + Support.token();
		const grant = await AccountAccess.write(ctx.account, async session => (await Integration.create([{ account: ctx.account, user: ctx.user, name: Support.text(body.name), sso_revision: ctx.sso_revision, kind: 'pat', scopes: Auth.scopes, hash: Support.hash(token), expires: null }], { session }))[0]);
		return { token, grant: grant.toObject() };
	}
	static async integration(header, resource = Auth.apiResource()) {
		Support.assert(typeof header === 'string' && /^(Token|Bearer) [^ ]+$/.test(header), 'Integration authentication required', 401);
		const token = header.split(' ')[1];
		let grant;
		if (token.startsWith('tr_pat_') && resource !== Auth.mcpResource(true)) grant = await Integration.findOne({ hash: Support.hash(token), kind: 'pat', revoked: false, $or: [{ expires: { $gt: new Date() } }, { expires: { $type: 'null' } }] }).lean();
		else {
			const access = await IntegrationToken.findOne({ hash: Support.hash(token), resource, expires: { $gt: new Date() } }).lean();
			if (access) grant = await Integration.findOne({ _id: access.grant, kind: 'oauth', revoked: false, expires: { $gt: new Date() } }).lean();
		}
		Support.assert(grant, 'Integration token expired, revoked or invalid for this resource', 401);
		const ctx = await Support.context(String(grant.user), String(grant.account));
		await Security.credential(ctx, grant);
		Billing.assertApi(ctx);
		// Minute precision is enough for "last used"; skip the write on every other request.
		await Integration.updateOne({ _id: grant._id, $or: [{ last_used: null }, { last_used: { $lt: new Date(Date.now() - 60000) } }] }, { $set: { last_used: new Date() } });
		return { ...ctx, credential: String(grant._id), scopes: grant.scopes, grant };
	}
	static requireScope(ctx, scope) { Support.assert(ctx.scopes.includes(scope), 'Required scope: ' + scope, 403); }
	static integrationRedirects(body) {
		Support.assert(Array.isArray(body.redirect_uris) && body.redirect_uris.length > 0 && body.redirect_uris.length <= 10, 'OAuth clients require 1–10 redirect URIs');
		const redirects = body.redirect_uris.map(uri => {
			let url; try { url = new URL(uri); } catch { Support.assert(false, 'Invalid redirect URI'); }
			Support.assert(!url.username && !url.password && !url.hash && (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))), 'Use HTTPS or an IP loopback redirect');
			return url.href;
		});
		return [...new Set(redirects)];
	}
	static integrationClient(client) {
		return { id: String(client._id), client_id: client.client_id, client_name: client.name, client_uri: client.client_uri || null, redirect_uris: client.redirects, token_endpoint_auth_method: client.token_endpoint_auth_method || 'none', registration_source: client.registration_source || 'dynamic', created_at: client.createdAt || null };
	}
	static async registerIntegration(body, options = {}) {
		const method = body.token_endpoint_auth_method || 'none';
		Support.assert(options.manual ? ['none', 'client_secret_post'].includes(method) : method === 'none', options.manual ? 'Unsupported token endpoint authentication method' : 'Public PKCE clients require token_endpoint_auth_method none');
		const redirects = Auth.integrationRedirects(body);
		let clientUri = '';
		if (body.client_uri) {
			let url; try { url = new URL(body.client_uri); } catch { Support.assert(false, 'Invalid client website'); }
			Support.assert(!url.username && !url.password && !url.hash && url.protocol === 'https:', 'Client website must use HTTPS');
			clientUri = url.href;
		}
		const secret = method === 'client_secret_post' ? Support.token() : null;
		const client = await OAuthClient.create({ account: options.ctx?.account, created_by: options.ctx?.user, client_id: 'tr_oauth_' + Support.token(), name: Support.text(body.client_name || 'Integration'), client_uri: clientUri || undefined, redirects, registration_source: options.manual ? 'manual' : 'dynamic', token_endpoint_auth_method: method, secret_hash: secret ? await bcrypt.hash(secret, 12) : undefined });
		const serialized = Auth.integrationClient(client);
		if (options.manual) return { ...serialized, ...(secret ? { client_secret: secret } : {}), grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
		return { client_id: serialized.client_id, client_name: serialized.client_name, redirect_uris: serialized.redirect_uris, token_endpoint_auth_method: serialized.token_endpoint_auth_method, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
	}
	static async createOAuthClient(ctx, body) {
		Billing.assertApi(ctx); Support.assert(Support.admin(ctx), 'Owner or admin access required', 403);
		return Auth.registerIntegration(body, { manual: true, ctx });
	}
	static async deleteOAuthClient(ctx, id) {
		Support.assert(Support.admin(ctx), 'Owner or admin access required', 403);
		return AccountAccess.write(ctx.account, async session => {
			const admin = await Support.transactionRead(Member.exists({ account: ctx.account, user: ctx.user, role: { $in: ['owner', 'admin'] } }), session);
			Support.assert(admin, 'Owner or admin access required', 403);
			const client = await OAuthClient.findOneAndDelete({ _id: Support.id(id), account: ctx.account, registration_source: 'manual' }, { session }).lean();
			Support.assert(client, 'OAuth client not found', 404);
			const filter = { account: ctx.account, client: client.client_id, kind: 'oauth' };
			const grants = await Support.transactionRead(Integration.find(filter).select('_id').lean(), session);
			await Integration.updateMany(filter, { $set: { revoked: true } }, { session });
			await IntegrationToken.deleteMany({ grant: { $in: grants.map(grant => grant._id) } }, { session });
			return { deleted: id };
		});
	}
	static async authenticateOAuthClient(body) {
		Support.assert(typeof body.client_id === 'string' && (body.resource === undefined || typeof body.resource === 'string'), 'Invalid client or resource');
		const client = await OAuthClient.findOne({ client_id: body.client_id }).select('+secret_hash').lean();
		Support.assert(client, 'Unregistered client', 401);
		const method = client.token_endpoint_auth_method || 'none';
		if (method === 'client_secret_post') Support.assert(typeof body.client_secret === 'string' && await bcrypt.compare(body.client_secret, client.secret_hash || ''), 'Invalid client secret', 401);
		return client;
	}
	static async integrationRequest(body) {
		Support.assert(typeof body.client_id === 'string', 'Unregistered client or redirect');
		const client = await OAuthClient.findOne({ client_id: body.client_id }).lean();
		Support.assert(client && client.redirects.includes(body.redirect_uri), 'Unregistered client or redirect');
		Support.assert(body.response_type === 'code' && body.code_challenge_method === 'S256' && /^[A-Za-z0-9_-]{43}$/.test(body.code_challenge || ''), 'S256 PKCE required');
		Support.assert(typeof body.state === 'string' && body.state.length >= 20 && Buffer.byteLength(body.state, 'utf8') <= 4096, 'Invalid state');
		Support.assert([Auth.apiResource(), Auth.mcpResource(), Auth.mcpResource(true)].includes(body.resource), 'Invalid resource');
		const scopes = Auth.integrationScopes(typeof body.scope === 'string' ? body.scope.split(' ') : ['content:read']);
		return { client, scopes };
	}
	static async approveIntegration(user, body, context = null) {
		const { client, scopes } = await Auth.integrationRequest(body);
		if (body.decision !== 'deny') await Security.assertConfirmed(user, 'connecting integrations');
		if (body.decision === 'deny') { const redirect = new URL(body.redirect_uri); redirect.searchParams.set('error', 'access_denied'); redirect.searchParams.set('state', body.state); return redirect.href; }
		const ctx = context || await Support.context(user, body.account);
		Billing.assertApi(ctx);
		if (client.account) Support.assert(Support.equal(client.account, ctx.account), 'OAuth client is registered for another account', 403);
		const code = Support.token();
		await Ticket.create({ hash: Support.hash(code), kind: 'integration-code', account: ctx.account, expires: new Date(Date.now() + 300000), data: { user, sso_revision: ctx.sso_revision, client: client.client_id, name: client.name, scopes, resource: body.resource, redirect: body.redirect_uri, challenge: body.code_challenge } });
		const url = new URL(body.redirect_uri); url.searchParams.set('code', code); url.searchParams.set('state', body.state);
		return url.href;
	}
	static async exchangeIntegration(body) {
		const client = await Auth.authenticateOAuthClient(body);
		const access = Support.token(); const refresh = Support.token();
		let grant;
		// Replayed refresh tokens invalidate the entire grant, including delegated access.
		if (body.grant_type === 'refresh_token') {
			const used = await Ticket.findOne({ kind: 'used-integration-refresh', hash: Support.hash(String(body.refresh_token || '')) }).lean();
			if (used) { await Integration.updateOne({ _id: used.data.grant }, { $set: { revoked: true } }); Support.assert(false, 'Refresh token replay detected', 401); }
		}
		await mongoose.connection.transaction(async session => {
			if (body.grant_type === 'authorization_code') {
				Support.assert(/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier || ''), 'Invalid verifier');
				const ticket = await Ticket.findOneAndDelete({ hash: Support.hash(String(body.code || '')), kind: 'integration-code', expires: { $gt: new Date() } }, { session }).lean();
				Support.assert(ticket && ticket.data.client === body.client_id && ticket.data.redirect === body.redirect_uri && ticket.data.resource === body.resource && ticket.data.challenge === createHash('sha256').update(body.code_verifier).digest('base64url'), 'Invalid authorization code, resource or verifier', 401);
				const ctx = await Support.context(ticket.data.user, String(ticket.account), session);
				if (client.account) Support.assert(Support.equal(client.account, ctx.account) && await Support.transactionRead(OAuthClient.exists({ _id: client._id, account: ctx.account }), session), 'Unregistered client', 401);
				await Security.credential(ctx, ticket.data);
				Billing.assertApi(ctx);
				[grant] = await Integration.create([{ user: ticket.data.user, account: ticket.account, name: ticket.data.name, sso_revision: ticket.data.sso_revision, kind: 'oauth', client: body.client_id, resource: body.resource, scopes: ticket.data.scopes, expires: new Date(Date.now() + 90 * 86400000) }], { session });
			} else {
				Support.assert(body.grant_type === 'refresh_token', 'Unsupported grant');
				grant = await Integration.findOne({ refresh: Support.hash(String(body.refresh_token || '')), client: body.client_id, resource: body.resource, revoked: false, refresh_expires: { $gt: new Date() }, expires: { $gt: new Date() } }).session(session).read('primary').lean();
				Support.assert(grant, 'Invalid refresh token or resource', 401);
				const ctx = await Support.context(String(grant.user), String(grant.account), session);
				await Security.credential(ctx, grant);
				Billing.assertApi(ctx);
				await Ticket.create([{ hash: Support.hash(body.refresh_token), kind: 'used-integration-refresh', data: { grant: grant._id }, expires: grant.expires }], { session });
			}
			await Integration.updateOne({ _id: grant._id }, { $set: { refresh: Support.hash(refresh), refresh_expires: grant.expires } }, { session });
			await IntegrationToken.create([{ hash: Support.hash(access), grant: grant._id, resource: body.resource, expires: new Date(Date.now() + 900000) }], { session });
		});
		return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 900, scope: grant.scopes.join(' ') };
	}

}

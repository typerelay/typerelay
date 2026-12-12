import { avatarStyles } from './model/avatar_styles.js';
import express from 'express';
import { Admin } from './admin.js';
import { AdminAccounts } from './services/admin_accounts.js';
import { AdminSettings } from './services/admin_settings.js';
import { Ai } from './ai/index.js';
import { AccountAccess } from './services/account_access.js';
import session from 'express-session';
import MongoStore from 'connect-mongo';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { ApiRateLimit } from './rate_limit.js';
import { RateLimitSupport } from './rate_limit_support.js';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import formidable from 'formidable';
import { mongoose, User, Account, Member, Device, Conflict, Ticket, Operation, Snippet, PersonalAbbreviation } from './model/index.js';
import { Auth } from './services/auth.js';
import { Support, Yaml } from './services/support.js';
import { Libraries } from './services/libraries.js';
import { Team } from './services/team.js';
import { StorageMigration } from './services/storage_migration.js';
import { PublicApi } from './api/public.js';
import { Security } from './services/security.js';
import { Scheduler } from './services/scheduler.js';
import { Billing } from './services/billing.js';
import { WhiteLabel } from './services/white_label.js';
import { Assets } from './services/assets.js';
import { ProductUpdates } from './services/product_updates.js';
import { Bundles } from './services/bundles.js';
import { Statistics } from './services/statistics.js';
import { recordException, shutdownObservability } from '@typerelay/observability';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

export const IOS_STORE_URL = 'https://apps.apple.com/app/typerelay/id6813279816';
export const ANDROID_STORE_URL = 'https://play.google.com/store/apps/details?id=com.typerelay.mobile';

export class Server {
	static async start() {
		await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
		if (ProductUpdates.enabled()) await ProductUpdates.backfillProductUpdatesSeenAt();
		if (process.env.SERVER_MODE === 'scheduler') {
			Scheduler.start();
			console.log(JSON.stringify({ event: 'service_started', service: process.env.OTEL_SERVICE_NAME || 'typerelay-scheduler', mode: 'scheduler', version: process.env.APP_VERSION || 'development' }));
			return;
		}
		for (const name of ['SESSION_SECRET', 'JWT_SECRET']) if (!process.env[name]) throw new Error(name + ' is required');
		await StorageMigration.code();
		await StorageMigration.tokens();
		await Promise.all(Object.values(mongoose.models).map(model => model.createIndexes()));
		await StorageMigration.run();
		const app = express();
		// Release numbers can be reused; content must also identify cached module URLs.
		const assetHash = createHash('sha256');
		for (const root of [fileURLToPath(new URL('./public/', import.meta.url)), '/data/editor/']) {
			if (!existsSync(root)) continue;
			for (const name of (await readdir(root, { recursive: true })).filter(name => /\.(js|css|wasm|webp|png|jpe?g|gif|svg|ico|woff2?|ttf)$/i.test(name)).sort()) assetHash.update(name).update('\0').update(await readFile(root + name)).update('\0');
		}
		const assetVersion = String(process.env.APP_VERSION || 'development').replace(/[^A-Za-z0-9._-]/g, '-') + '-' + assetHash.digest('hex').slice(0, 16);
		const authBackgrounds = (await readdir(fileURLToPath(new URL('./public/auth/backgrounds/', import.meta.url)))).filter(name => /^[a-z0-9][a-z0-9_-]*\.webp$/i.test(name)).sort();
		if (process.env.IS_DOCKER === 'true') app.set('trust proxy', 1);
		app.set('view engine', 'pug');
		app.set('views', './views');
		app.use((req, res, next) => { const authBackground = authBackgrounds[Math.floor(Math.random() * authBackgrounds.length)]; res.locals.styleNonce = Support.token(); res.locals.assetVersion = assetVersion; res.locals.authBackgroundUrl = authBackground ? `/assets/${assetVersion}/auth/backgrounds/${encodeURIComponent(authBackground)}` : ''; next(); });
		const docsOptions = { extensions: ['html'], immutable: true, index: 'index.html', maxAge: '7d' };
		const docsRoot = process.env.DOCS_ROOT_DIR || fileURLToPath(new URL('./docs-dist-root/', import.meta.url));
		const docsHosts = (process.env.TYPERELAY_DOCS_VANITY_HOSTS || 'docs.typerelay.com').split(',').map(host => host.trim().toLowerCase()).filter(Boolean);
		if (existsSync(docsRoot)) {
			const docsHeaders = helmet({ contentSecurityPolicy: false });
			const docsStatic = express.static(docsRoot, docsOptions);
			app.use((req, res, next) => {
				if (!docsHosts.includes(req.hostname.toLowerCase())) return next();
				docsHeaders(req, res, error => error ? next(error) : docsStatic(req, res, () => res.status(404).sendFile(docsRoot + '/404.html')));
			});
		}
		const docsDist = process.env.DOCS_DIR || fileURLToPath(new URL('./docs-dist/', import.meta.url));
		if (existsSync(docsDist)) app.use('/docs', helmet({ contentSecurityPolicy: false }), express.static(docsDist, docsOptions), (req, res) => res.status(404).sendFile(docsDist + '/404.html'));
		app.use(helmet({ contentSecurityPolicy: { directives: { 'upgrade-insecure-requests': Auth.origin.startsWith('https:') ? [] : null, 'script-src': ["'self'", "'wasm-unsafe-eval'"], 'style-src': ["'self'", (req, res) => "'nonce-" + res.locals.styleNonce + "'"], 'style-src-elem': ["'self'", "'unsafe-inline'"], 'style-src-attr': ["'unsafe-inline'"], 'img-src': ["'self'", 'data:', 'https://ava.helpmonks.com', ...(ProductUpdates.enabled() ? ['https:', 'http:'] : [])] } } }));
		const publicAssets = express.static('public');
		// Development edits public files without restarting, so only release builds may cache forever.
		const immutable = process.env.NODE_ENV === 'development' ? {} : { maxAge: '1y', immutable: true };
		const versionedAssets = express.static('public', immutable);
		const vendor = { maxAge: '7d' };
		app.use('/assets/generated', express.static('/data/editor'));
		app.use(`/assets/${assetVersion}/generated`, express.static('/data/editor', immutable));
		app.use('/assets/:assetVersion', (req, res, next) => req.path === '/' ? next() : req.params.assetVersion === assetVersion ? versionedAssets(req, res, next) : res.sendStatus(404));
		app.use('/assets', publicAssets);
		app.use('/vendor/webauthn', express.static('node_modules/@simplewebauthn/browser/dist/bundle', vendor));
		app.use('/vendor/bootstrap', express.static('node_modules/bootstrap/dist', vendor));
		app.use('/vendor/sweetalert2', express.static('node_modules/sweetalert2/dist', vendor));
		app.use('/vendor/tom-select', express.static('node_modules/tom-select/dist', vendor));
		app.use('/white-label-assets', express.static(WhiteLabel.assetsRoot(), { index: false, maxAge: '7d' }));
		app.get('/health', (req, res) => res.json({ ok: true }));
		app.use(AccountAccess.middleware);
		app.post('/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => { Support.assert(req.headers['stripe-signature'], 'Missing Stripe-Signature', 400); try { await Billing.handleWebhook(req.body, req.headers['stripe-signature']); res.json({ received: true }); } catch (error) { error.status ||= 400; throw error; } });
		app.use('/auth/sso/:account/callback', express.urlencoded({ extended: false, limit: '200kb', parameterLimit: 8 }));
		app.use(express.json({ limit: '12mb' }), express.urlencoded({ extended: false, limit: '32kb' }));
		// Seconds; retain non-rolling cookies and the separate admin deadline.
		const sessionStore = MongoStore.create({ mongoUrl: process.env.MONGO_URI, collectionName: 'web_sessions', touchAfter: 60 });
		app.use(session({ name: 'typerelay.sid', secret: process.env.SESSION_SECRET, store: sessionStore, resave: false, saveUninitialized: false, cookie: { httpOnly: true, sameSite: 'lax', secure: Auth.origin.startsWith('https:'), maxAge: 7 * 86400000 } }));
		app.use(WhiteLabel.resolveRequest);
		app.use(async (req, res, next) => {
			if (req.session.user) {
				const user = await User.findById(req.session.user).select('auth_version deletion').lean();
				if (!user || user.deletion?.requested_at || (user.auth_version || 0) !== (req.session.auth_version || 0)) { delete req.session.user; delete req.session.auth_at; }
			}
			res.locals.serverOrigin = Auth.origin;
			res.locals.canonicalHostname = new URL(Auth.origin).hostname;
			res.locals.passkeysAvailable = !req.boundAccount;
			res.locals.signupEnabled = Security.signupEnabled();
			const tokenEndpoint = ['/oauth/token', '/integrations/token', '/integrations/register'].includes(req.path) || (req.method === 'POST' && /^\/auth\/sso\/[a-f0-9]{24}\/callback$/.test(req.path));
			const bearerApi = req.headers.authorization && /^\/api\/v[23](?:\/|$)/.test(req.path);
			res.locals.csrf = req.session.csrf;
			if (!tokenEndpoint && !bearerApi) res.locals.csrf = req.session.csrf ||= Support.token();
			if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !tokenEndpoint && !req.headers.authorization) Support.assert((req.headers['x-csrf-token'] || req.body?._csrf) === req.session.csrf, 'Session expired; reload and retry', 403);
			next();
		});
		Admin.mount(app);
		app.use(AdminSettings.middleware);
		const { auth: authLimit, token: tokenLimit, sso: ssoLimit } = ApiRateLimit.authLimiters();
		Security.mount(app, authLimit, ssoLimit);
		await PublicApi.mount(app, authLimit, tokenLimit);
		app.post('/auth/login', authLimit, async (req, res) => {
			const path = req.session.return_to;
			const return_to = path && (path.startsWith('/oauth/authorize?') || path.startsWith('/integrations/authorize?') || path.startsWith('/account/delete') || Auth.recoveryPath(path) || Auth.invitationToken(path)) ? path : undefined;
			await Auth.login(req.body.email, null, { origin: req.boundAccount ? Server.requestOrigin(req) : Auth.origin, account: req.boundAccount, return_to });
			res.json({ message: 'Check your email for a sign-in link.' });
		});
		app.get('/auth/callback', async (req, res) => {
			res.set('Referrer-Policy', 'no-referrer');
			const login = await Auth.consume(req.query.token, true, { origin: Server.requestOrigin(req), account: req.boundAccount });
			if (login.return_to) req.session.return_to = login.return_to;
			const result = await Security.establish(req, login.createdUser ?? login.user);
			if (login.signup_account && Auth.adsEnabled(req) && req.session.user) {
				req.session.signupConversion = { account: login.signup_account, redirect: result.redirect };
				await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
				return res.redirect('/auth/confirmed');
			}
			res.redirect(result.redirect);
		});
		app.get('/auth/confirmed', async (req, res) => {
			res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
			const conversion = await Auth.signupConversion(req);
			const destination = req.session.signupConversion?.redirect || '/';
			if (!conversion || conversion.dispatched_at) return res.redirect(destination);
			const params = new URLSearchParams();
			for (const key of ['gclid', 'gbraid', 'wbraid']) if (conversion[key]) params.set(key, conversion[key]);
			const path = '/auth/confirmed' + (params.size ? '?' + params.toString() : '');
			// Load third-party code only after the one-time sign-in token and untrusted query fields are gone.
			if (req.originalUrl !== path) return res.redirect(path);
			const google = ['https://www.googletagmanager.com', 'https://www.googleadservices.com', 'https://www.google.com', 'https://googleads.g.doubleclick.net', 'https://pagead2.googlesyndication.com'];
			helmet.contentSecurityPolicy({ directives: { 'script-src': ["'self'", ...google.slice(0, 3)], 'style-src': ["'self'", "'nonce-" + res.locals.styleNonce + "'"], 'style-src-elem': ["'self'", "'unsafe-inline'"], 'style-src-attr': ["'unsafe-inline'"], 'img-src': ["'self'", 'data:', ...google], 'connect-src': ["'self'", ...google, 'https://ad.doubleclick.net'], 'frame-src': ['https://www.googletagmanager.com'], 'form-action': ["'self'"] } })(req, res, () => res.render('signup-confirmed', { transactionId: conversion.transaction_id, adsDestination: Auth.adsDestination, destination }));
		});
		app.post('/auth/confirmed', async (req, res) => {
			const conversion = await Auth.signupConversion(req);
			Support.assert(conversion && req.body.transaction_id === conversion.transaction_id, 'Conversion unavailable', 403);
			await Account.updateOne({ _id: req.session.signupConversion.account, 'acquisition.transaction_id': conversion.transaction_id, 'acquisition.dispatched_at': null }, { $set: { 'acquisition.dispatched_at': new Date() } });
			res.json({ acknowledged: true });
		});
		app.get('/account/delete', async (req, res) => {
			res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
			const destination = Auth.continuation('/account/delete' + (req.query.user ? '?user=' + Support.id(req.query.user) : ''));
			if (!req.session.user || req.session.sso || !req.session.auth_at || req.session.auth_at < Date.now() - 600000) { req.session.return_to = destination; delete req.session.user; delete req.session.sso; return res.render('login'); }
			Support.assert(!req.query.user || req.query.user === req.session.user, 'Sign in with the same email address used in the mobile app.', 403);
			res.render('account-deletion', await AdminAccounts.deletionSummary(req.session.user));
		});
		app.post('/account/delete', authLimit, async (req, res) => {
			Security.browserSession(req);
			Support.assert(req.headers['x-csrf-token'] === req.session.csrf && (!req.headers.origin || req.headers.origin === new URL(Auth.origin).origin), 'Session expired; reload and retry', 403);
			Support.assert(req.session.auth_at > Date.now() - 600000, 'Sign in again before deleting your account.', 401);
			Support.assert(req.body.user === req.session.user, 'Account changed; reload before deleting.', 409);
			await AdminAccounts.requestUserDeletion(req.session.user, req.body);
			delete req.session.user; delete req.session.auth_at;
			res.status(202).json({ html: Support.render('./views/ajax/account-deletion-receipt.pug') });
		});
		app.post('/auth/logout', async (req, res) => { await new Promise(resolve => req.session.destroy(resolve)); res.json({ signed_out: true }); });
		app.post('/oauth/token', tokenLimit, async (req, res) => res.json(await Auth.exchange(req.body)));
		app.get('/oauth/browser-callback', (req, res) => { res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); res.render('browser-callback'); });
		app.get('/oauth/authorize', async (req, res) => {
			if (!req.session.user) return Security.login(req, res, { returnTo: req.originalUrl });
			const redirect = new URL(Auth.redirect(req.query.redirect_uri, req.query.client_id));
			res.setHeader('Content-Security-Policy', String(res.getHeader('Content-Security-Policy')).replace("form-action 'self'", "form-action 'self' " + (['typerelay:', 'com.typerelay.mobile:'].includes(redirect.protocol) ? redirect.protocol : redirect.origin)));
			const memberships = await Member.find({ user: req.session.user }).lean();
			const accounts = (await Account.find({ _id: { $in: memberships.map(member => member.account) } }).lean()).filter(account => (!req.boundAccount || String(account._id) === req.boundAccount) && (!req.session.sso || String(account._id) === req.session.sso.account));
			res.render('authorize', { accounts, request: req.query });
		});
		app.post('/oauth/authorize', async (req, res) => Security.authorizeWithSso(req, res));
		ProductUpdates.mount(app);
		app.get(['/', '/news'], async (req, res) => {
			if (req.path === '/news' && !req.session.user) { req.session.return_to = req.originalUrl; return Security.login(req, res); }
			if (req.path === '/news' && !ProductUpdates.eligible(req)) return res.redirect('/');
			if (!req.session.user) { if (req.query.invite) req.session.return_to = '/?invite=' + encodeURIComponent(req.query.invite); return Security.login(req, res, { showRegions: !req.query.invite }); }
			const memberships = await Member.find({ user: req.session.user }).lean();
			const records = (await Account.find({ _id: { $in: memberships.map(member => member.account) } }).select(`${Billing.reviewFields} +white_label.claim_token`).lean()).map(Billing.forReview);
			const allowed = await Promise.all(records.map(account => (!req.session.sso || String(account._id) === req.session.sso.account) && account.is_active !== false && !account.deletion?.requested_at ? Billing.memberAllowed(account, memberships.find(member => String(member.account) === String(account._id))) : false));
			const accounts = records.filter((account, index) => allowed[index]);
			const account = accounts.find(account => String(account._id) === (req.boundAccount || req.query.account)) || (!req.boundAccount ? accounts[0] : null);
			if (!account && req.query.invite && !req.boundAccount && !req.session.sso) return res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).render('team-invite', { token: Support.text(req.query.invite, 256), operation: Support.token() });
			Support.assert(account, 'Account access denied', 403);
			const ctx = await Security.context(req, String(account._id));
			req.ctx = ctx;
			res.locals.whiteLabel = WhiteLabel.public(account);
			const usage = await Billing.usage(account._id);
			const profile = await User.findById(ctx.user).lean();
			// Email confirmed on another device: count the signup conversion on the next page load here.
			if (Auth.adsEnabled(req) && ctx.role === 'owner' && !req.session.signupConversion && !profile.email_confirm_by) { const tracked = await Account.findOneAndUpdate({ _id: account._id, 'acquisition.transaction_id': { $exists: true }, 'acquisition.confirmed_at': { $gte: new Date(Date.now() - 3 * 86400000) }, 'acquisition.dispatched_at': null, 'acquisition.prompted_at': null }, { $set: { 'acquisition.prompted_at': new Date() } }, { returnDocument: 'after' }).select('+acquisition').lean(); if (tracked?.acquisition?.transaction_id) { req.session.signupConversion = { account: String(account._id), redirect: req.originalUrl }; await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve())); return res.redirect('/auth/confirmed'); } }
			await AdminSettings.application(req, res, profile, ctx);
			const whiteLabelSettings = Support.admin(ctx) ? WhiteLabel.domainSettings(account) : WhiteLabel.serialize(account);
			for (const record of accounts) delete record.white_label?.claim_token;
			res.render('app', { productUpdatesEnabled: ProductUpdates.eligible(req), news: req.path === '/news', product_updates: req.path === '/news' ? await ProductUpdates.listProductUpdates() : null, importFormats: Libraries.importFormats, accounts, account, ctx, libraries: await Libraries.list(ctx), team: await Team.list(ctx), profile, avatarStyles, ...Billing.locals(account, ctx, usage), whiteLabelSettings });
		});
		app.get('/snippet-assets/:account/:id', async (req, res) => { const ctx = await Security.context(req, req.params.account); const asset = await Assets.get(ctx, req.params.id, true); res.set({ 'Content-Type': asset.mime_type, 'Content-Length': String(asset.size), ETag: `"${asset.id}"`, 'Cache-Control': 'private, max-age=31536000, immutable' }).send(asset.data); });
		app.use('/api/v1', (req, res) => res.status(426).json({ error: 'Upgrade TypeRelay: rich text requires sync protocol 6', protocol: 6 }));
		app.post('/api/v2/team/accept', async (req, res, next) => {
			if (req.headers.authorization || req.headers['x-account-id']) return next();
			Support.assert(req.session.user, 'Sign in required', 401);
			Support.assert(!req.session.sso && !req.boundAccount, 'Sign in with password, Magic Link or passkey on the main site to accept account invitations', 403);
			const result = await mongoose.connection.transaction(session => Team.join(req.session.user, req.body || {}, session));
			res.json({ ...result, redirect: '/?account=' + result.account });
		});
		app.use('/api/v2', async (req, res, next) => {
			if (req.headers.authorization && req.headers['x-typerelay-sync-protocol'] !== '6') return res.status(426).json({ error: 'Upgrade TypeRelay: rich text requires sync protocol 6', protocol: 6 });
			req.ctx = req.headers.authorization ? await Auth.bearer(req.headers.authorization.replace(/^Bearer /, '')) : await Security.context(req, req.headers['x-account-id']);
			if (req.headers.authorization) req.ctx.tabActions = req.headers['x-typerelay-tab-actions'] === '1';
			if (req.boundAccount) Support.assert(req.ctx.account === req.boundAccount, 'Custom domain account mismatch', 403);
			next();
		});
		if (process.env.NODE_ENV === 'development' && process.env.TYPERELAY_MOBILE_PREVIEW_URL) app.get('/api/v2/mobile-preview/identity', (req, res) => { Support.assert(req.ctx.device, 'Device sign-in required', 401); res.json({ user: req.ctx.user, account: req.ctx.account, device: req.ctx.device }); });
		app.get('/api/v2/email-confirmation', async (req, res) => { const user = await User.findById(req.ctx.user).select('email email_confirm_by email_confirmation_retained').lean(); res.json({ email: user.email, confirmed: !user.email_confirm_by, confirm_by: user.email_confirmation_retained ? null : user.email_confirm_by || null }); });
		app.post('/api/v2/email-confirmation', async (req, res) => { await Auth.sendConfirmation({ _id: req.ctx.user }); res.json({ message: 'Confirmation email sent. Check your inbox.' }); });
		app.get('/api/v2/account-deletion', (req, res) => res.json({ url: Auth.origin + '/account/delete?user=' + encodeURIComponent(req.ctx.user) }));
		PublicApi.mountSettings(app);
		Ai.mount(app);
		app.post('/api/v2/statistics/events', async (req, res) => res.json(await Statistics.ingest(req.ctx, req.body)));
		app.get('/api/v2/statistics', async (req, res) => {
			const report = await Statistics.report(req.ctx, req.query);
			const rows = Object.fromEntries(['days', 'snippets', 'libraries', 'members'].map(kind => [kind, report[kind].map(row => ({ id: row.id, html: Support.render('./views/ajax/statistics-row.pug', { row, kind, settings: report.settings }) }))]));
			res.json({ ...report, rows });
		});
		app.get('/api/v2/statistics/export', async (req, res) => res.type('text/csv').attachment('typerelay-statistics.csv').send(Statistics.csv(await Statistics.report(req.ctx, req.query))));
		app.patch('/api/v2/statistics/preferences', async (req, res) => res.json(await Statistics.preferences(req.ctx, req.body.scope, req.body)));

		// Same store and threshold as the /api/v3 upload limiter; v2 keys per user, v3 per credential because it limits before authentication.
		const uploadLimit = ApiRateLimit.createLimiter('api-upload', ApiRateLimit.getConfig().uploadPerMinute, undefined, ApiRateLimit.getUserKey);
		// Only a library created with snippets or YAML can fetch images in bulk; sync, poll and plain edits stay unlimited.
		const bulkCreateLimit = ApiRateLimit.createLimiter('api-upload', ApiRateLimit.getConfig().uploadPerMinute, request => !ApiRateLimit.isBulkLibraryCreate(request), ApiRateLimit.getUserKey);
		// The desktop sync loop uploads every missing image with one PUT each, so it needs more headroom than the other upload routes.
		const assetPutLimit = ApiRateLimit.createLimiter('api-asset-put', 120, undefined, ApiRateLimit.getUserKey);
		app.post('/api/v2/assets', uploadLimit, express.raw({ type: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], limit: '5mb' }), async (req, res) => res.json(await Assets.put(req.ctx, req.body)));
		app.post('/api/v2/assets/presence', async (req, res) => res.json(await Assets.presence(req.ctx, req.body.ids)));
		app.patch('/api/v2/assets/:id/sources', async (req, res) => res.json(await Assets.mergeSources(req.ctx, req.params.id, req.body.source_urls)));
		app.put('/api/v2/assets/:id', assetPutLimit, express.raw({ type: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], limit: '2mb' }), async (req, res) => res.json(await Assets.accept(req.ctx, req.body, req.params.id)));
		app.get('/api/v2/assets/:id', async (req, res) => { const asset = await Assets.get(req.ctx, req.params.id, true); res.set({ 'Content-Type': asset.mime_type, 'Content-Length': String(asset.size), ETag: `"${asset.id}"`, 'Cache-Control': 'private, max-age=31536000, immutable' }).send(asset.data); });
		app.post('/api/v2/assets/remote', uploadLimit, async (req, res) => res.json(await Assets.remote(req.ctx, req.body.url)));
		app.post('/api/v2/assets/:id/refresh', uploadLimit, async (req, res) => { const asset = await Assets.get(req.ctx, req.params.id); Support.assert(asset.source_urls?.length, 'Asset has no remote source', 409); res.json(await Assets.remote(req.ctx, asset.source_urls.at(-1))); });
		app.get('/api/v2/libraries/:id/export-bundle', async (req, res) => { const bundle = await Bundles.export(req.ctx, req.params.id); res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${bundle.name}"`, 'Content-Length': String(bundle.bytes.length) }).send(bundle.bytes); });
		app.post('/api/v2/import/bundle', uploadLimit, express.raw({ type: ['application/zip', 'application/octet-stream'], limit: '16mb' }), async (req, res) => Server.result(res, req.ctx, await Bundles.import(req.ctx, String(req.headers['x-operation-id'] || ''), req.body)));
		Security.mountPrivate(app, rateLimit({ windowMs: 900000, limit: 60, keyGenerator: req => RateLimitSupport.clientIp(req), store: ApiRateLimit.getStore('security', 900000), passOnStoreError: true, message: { error: 'Too many security requests; try again later.' } }));
		app.post('/api/v2/billing/trial', async (req, res) => {
			Support.assert(Support.admin(req.ctx), 'Admin required', 403);
			await Billing.startTrial(req.ctx.account);
			res.json(await Billing.fragments(req.ctx.account, { ...req.ctx, entitlements: Billing.entitlements(await Billing.account(req.ctx.account)) }));
		});
		app.post('/api/v2/billing/checkout', async (req, res) => {
			Support.assert(Support.admin(req.ctx), 'Admin required', 403);
			await Security.assertConfirmed(req.ctx.user, 'starting paid checkout');
			const user = await Billing.owner(req.ctx.account);
			const origin = Server.requestOrigin(req);
			res.json({ url: await Billing.checkout(req.ctx.account, user, req.body, { successUrl: `${origin}/billing/success?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: Server.subscriptionUrl(req) }) });
		});
		app.post('/api/v2/billing/portal', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); res.json({ url: await Billing.portal(req.ctx.account, Server.subscriptionUrl(req)) }); });
		app.post('/api/v2/billing/change', async (req, res) => {
			Support.assert(Support.admin(req.ctx), 'Admin required', 403);
			const result = await Billing.change(req.ctx.account, req.body, { returnUrl: Server.subscriptionUrl(req) });
			res.json({ ...result, ...(!result.url ? await Billing.fragments(req.ctx.account, req.ctx) : {}) });
		});
		app.get('/api/v2/billing/fragments', async (req, res) => res.json(await Billing.fragments(req.ctx.account, req.ctx)));
		app.post('/api/v2/billing/change/cancel', async (req, res) => {
			Support.assert(Support.admin(req.ctx), 'Admin required', 403);
			const result = await Billing.cancelChange(req.ctx.account, { version: req.body?.version });
			res.json({ ...result, ...await Billing.fragments(req.ctx.account, req.ctx) });
		});
		app.post('/api/v2/billing/checkout/cancel', async (req, res) => {
			Support.assert(Support.admin(req.ctx), 'Admin required', 403);
			await Billing.cancelCheckout(req.ctx.account, { version: req.body?.version });
			res.json(await Billing.fragments(req.ctx.account, req.ctx));
		});
		app.get('/billing/success', async (req, res) => {
			Support.assert(req.session.user, 'Sign in required', 401);
			const account = await Billing.reconcileCheckout(Support.text(req.query.session_id, 256), req.session.user);
			res.redirect(`/?account=${account._id}&billing=success#settings-subscription`);
		});
		app.get('/billing/cancel', (req, res) => res.redirect('/#settings-subscription'));
		app.get('/api/v2/white-label', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); Server.whiteLabelResult(res, await WhiteLabel.settings(req.ctx.account)); });
		app.put('/api/v2/white-label/domain', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); Server.whiteLabelResult(res, await WhiteLabel.configure(req.ctx.account, req.body.hostname, { version: req.body.version })); });
		app.post('/api/v2/white-label/domain/verify', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); Server.whiteLabelResult(res, await WhiteLabel.verify(req.ctx.account)); });
		app.post('/api/v2/white-label/domain/refresh', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); Server.whiteLabelResult(res, await WhiteLabel.refresh(req.ctx.account)); });
		app.delete('/api/v2/white-label/domain', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); Server.whiteLabelResult(res, await WhiteLabel.remove(req.ctx.account, { version: req.body?.version })); });
		app.post('/api/v2/white-label/assets/:kind', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); await Server.whiteLabelAssetUpload(req, res); });
		app.delete('/api/v2/white-label/assets/:kind', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); Server.whiteLabelResult(res, await WhiteLabel.deleteAsset(req.ctx.account, req.params.kind, req.body?.url)); });
		app.get('/api/v2/operations/:id', async (req, res) => {
			const receipt = await Operation.findOne({ account: req.ctx.account, user: req.ctx.user, operation: req.params.id }).lean();
			const result = receipt ? { found: true, ...await Libraries.receipt(req.ctx, receipt.result) } : { found: false };
			Libraries.assertTabCompatibility(req.ctx, result);
			res.json(result);
		});
		app.post('/api/v2/snippets/batch', async (req, res) => Server.result(res, req.ctx, await Libraries.mutateV2(req, (ctx, session) => Libraries.batch(ctx, req.body, session))));
		app.get('/api/v2/trash', async (req, res) => {
			const items = await Libraries.trash(req.ctx);
			res.render('ajax/trash', { items }, (error, html) => { if (error) return res.status(500).json({ error: 'Could not render Trash' }); res.json({ items, html }); });
		});
		app.post('/api/v2/trash/action', async (req, res) => Server.result(res, req.ctx, await Libraries.mutateV2(req, (ctx, session) => Libraries.trashAction(ctx, req.body.target, req.body.action, session))));
		app.post('/api/v2/trash/empty', async (req, res) => res.json(await Libraries.mutateV2(req, (ctx, session) => Libraries.empty(ctx, req.body.targets, session))));
		app.get('/api/v2/libraries/:id/export', async (req, res) => {
			const library = await Libraries.get(req.ctx, req.params.id);
			const output = await Yaml.export(library.snippets.map(Libraries.exportEntry));
			res.type('text/yaml').attachment('library-' + library._id + '.yml').send(output.yaml);
		});
		app.get('/api/v2/library-view/:id', async (req, res) => Server.result(res, req.ctx, { library: Libraries.view(req.ctx, await Libraries.get(req.ctx, req.params.id, null, true)) }));
		app.get('/api/v2/search', async (req, res) => {
			const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200).toLowerCase() : '';
			const results = [];
			if (query) for (const library of await Libraries.list(req.ctx)) {
				if (library.name.toLowerCase().includes(query)) results.push({ library: library._id, title: library.name, name: 'Library' });
				for (const snippet of library.snippets) if ((snippet.effective_trigger || '').toLowerCase().includes(query) || (snippet.title || '').toLowerCase().includes(query) || snippet.replace.toLowerCase().includes(query)) results.push({ library: library._id, snippet: snippet.id, title: snippet.title || snippet.effective_trigger || 'Untitled snippet', name: library.name, preview: snippet.replace.slice(0, 240) });
				if (results.length > 60) break;
			}
			res.render('ajax/search', { query, results: results.slice(0, 60), truncated: results.length > 60 });
		});
		app.get('/api/v2/mobile-apps', async (req, res) => {
			const [iosQrcode, androidQrcode] = await Promise.all([
				QRCode.toString(IOS_STORE_URL, { type: 'svg', margin: 1, width: 180 }),
				QRCode.toString(ANDROID_STORE_URL, { type: 'svg', margin: 1, width: 180 }),
			]);
			res.render('ajax/mobile_apps_modal', { model: { ios: { url: IOS_STORE_URL, qrcode: iosQrcode }, android: { url: ANDROID_STORE_URL, qrcode: androidQrcode } } });
		});
		app.get('/api/v2/libraries', async (req, res) => {
			const libraries = await Libraries.list(req.ctx);
			Libraries.assertTabCompatibility(req.ctx, { libraries });
			res.json(libraries);
		});
		app.post('/api/v2/import/:format/preview', uploadLimit, async (req, res) => { const preview = await Libraries.previewImport(req.params.format, req.body); res.json({ ...preview, html: Support.render('./views/ajax/snippetslab.pug', preview) }); });
		app.post('/api/v2/import/preview', uploadLimit, async (req, res) => res.json(await Yaml.run(req.body.yaml)));
		app.post('/api/v2/import/:format', uploadLimit, async (req, res) => Server.result(res, req.ctx, await Libraries.mutateV2(req, (ctx, session) => Libraries.commitImport(ctx, req.params.format, req.body, session), { format: req.params.format })));
		app.post('/api/v2/libraries', bulkCreateLimit, async (req, res) => Server.result(res, req.ctx, await Libraries.mutateV2(req, async (ctx, session) => ({ library: await Libraries.create(ctx, req.body, session) }))));
		app.patch('/api/v2/libraries/:id', async (req, res) => Server.result(res, req.ctx, await Libraries.mutateV2(req, (ctx, session) => Libraries.settings(ctx, req.params.id, req.body, session))));
		app.post('/api/v2/libraries/:id/snippets', async (req, res) => Server.result(res, req.ctx, await Libraries.mutateV2(req, (ctx, session) => Libraries.upload(ctx, req.params.id, req.body, session))));
		app.get('/api/v2/personal-abbreviations', async (req, res) => res.json(await Server.personalPresentation(req.ctx)));
		app.post('/api/v2/snippets/:id/personal-abbreviation', async (req, res) => {
			const result = await Libraries.mutateV2(req, (ctx, session) => Libraries.personal(ctx, req.params.id, req.body, session));
			res.json(result);
		});
		app.get('/api/v2/sync', async (req, res) => {
			const result = await Libraries.download(req.ctx, Number(req.query.cursor || 0), req.headers['x-typerelay-personal-abbreviations'] === '1');
			Libraries.assertTabCompatibility(req.ctx, result);
			res.json({ ...result, statistics_identity: { account: req.ctx.account, user: req.ctx.user, device: req.ctx.device || null } });
		});
		app.post('/api/v2/conflicts/:id', async (req, res) => Server.result(res, req.ctx, await Libraries.mutateV2(req, (ctx, session) => Libraries.resolve(ctx, req.params.id, req.body, session), { conflict: req.params.id })));
		app.get('/api/v2/team', async (req, res) => res.json(await Team.list(req.ctx)));
		app.post('/api/v2/team/members', async (req, res) => { const result = await Team.add(req.ctx, req.body); res.json({ ...result, option_html: Support.render('./views/ajax/group-member.pug', { member: result.member, groupForm: null }), html: Support.render('./views/ajax/member.pug', { member: result.member, ctx: req.ctx, viewerAvatarStyle: (await User.findById(req.ctx.user).select('avatar_style').lean()).avatar_style }) }); });
		app.post('/api/v2/team/invitations', async (req, res) => res.json(await Team.invite(req.ctx, req.body.email)));
		app.delete('/api/v2/team/invitations/:id', async (req, res) => { await Team.adminWrite(req.ctx, session => Ticket.deleteOne({ _id: Support.id(req.params.id), account: req.ctx.account, kind: 'invite' }, { session })); res.json({ deleted: req.params.id }); });
		app.post('/api/v2/team/accept', async (req, res) => { Support.assert(req.ctx.sso_revision == null, 'Sign in with password, Magic Link or passkey to accept account invitations', 403); res.json(await Libraries.mutateV2(req, (ctx, session) => Team.accept(ctx, req.body.token, session))); });
		app.patch('/api/v2/team/members/:id', async (req, res) => res.json(await Libraries.mutateV2(req, (ctx, session) => Team.member(ctx, req.params.id, req.body, session))));
		app.post('/api/v2/team/groups', async (req, res) => { const result = await Libraries.mutateV2(req, (ctx, session) => Team.group(ctx, null, req.body, session)); const team = await Team.list(req.ctx); res.json({ ...result, html: Support.render('./views/ajax/group.pug', { group: result.group, team, ctx: req.ctx }) }); });
		app.patch('/api/v2/team/groups/:id', async (req, res) => { const result = await Libraries.mutateV2(req, (ctx, session) => Team.group(ctx, req.params.id, req.body, session)); if (result.group) { const team = await Team.list(req.ctx); result.html = Support.render('./views/ajax/group.pug', { group: result.group, team, ctx: req.ctx }); } res.json(result); });
		app.delete('/api/v2/connection', async (req, res) => { Support.assert(req.ctx.device, 'Device authentication required', 401); await Device.updateOne({ _id: req.ctx.device, user: req.ctx.user, account: req.ctx.account }, { $set: { revoked: true } }); res.json({ disconnected: true }); });
		app.get('/api/v2/devices', async (req, res) => {
			const devices = await Device.find({ account: req.ctx.account, user: req.ctx.user, revoked: false }).select('_id name client_type os createdAt last_active').lean();
			res.json(req.query.format === 'rows' ? devices.map(device => ({ id: String(device._id), html: Support.render('./views/ajax/device.pug', { device }) })) : devices);
		});
		app.delete('/api/v2/devices/:id', async (req, res) => { await Device.updateOne({ _id: Support.id(req.params.id), account: req.ctx.account, user: req.ctx.user }, { $set: { revoked: true } }); res.json({ deleted: req.params.id }); });
		app.patch('/api/v2/profile', async (req, res) => {
			const result = await Security.profile(req);
			const member = await Member.findOne({ account: req.ctx.account, user: req.ctx.user }).lean();
			const team = await Team.list(req.ctx);
			res.json({ ...result, avatar: Support.render('./views/ajax/avatar.pug', { profile: result }), member: { id: String(member._id), html: Support.render('./views/ajax/member.pug', { member: { ...member, profile: result }, ctx: req.ctx, viewerAvatarStyle: result.avatar_style }) }, avatars: team.members.map(item => ({ id: String(item._id), html: Support.render('./views/ajax/avatar-image.pug', { person: item.profile, avatarStyle: result.avatar_style, avatarKey: String(item._id) }) })), preview: Support.render('./views/ajax/avatar-image.pug', { person: result, avatarStyle: result.avatar_style, avatarKey: 'preview' }) });
		});
		app.patch('/api/v2/account', async (req, res) => { Support.assert(Support.admin(req.ctx), 'Admin required', 403); await Account.updateOne({ _id: req.ctx.account }, { $set: { name: Support.text(req.body.name) }, $inc: { admin_revision: 1 } }); res.json({ name: req.body.name }); });
		app.get('/api/v2/forms/:kind', Server.form);
		app.get('/api/v2/editor/:id', async (req, res) => {
			const library = Libraries.view(req.ctx, await Libraries.get(req.ctx, req.params.id));
			if (req.query.format === 'json') return res.json({ library, html: Support.render('./views/ajax/editor.pug', { library }), card: Support.render('./views/ajax/library.pug', { library }) });
			res.render('ajax/editor', { library });
		});
		app.get('/api/v2/fragments/:type/:id', async (req, res) => {
			if (req.params.type === 'invitation') {
				Support.assert(Support.admin(req.ctx), 'Admin required', 403);
				const invitation = await Ticket.findOne({ _id: Support.id(req.params.id), account: req.ctx.account, kind: 'invite', expires: { $gt: new Date() } }).select('_id email').lean();
				Support.assert(invitation, 'Invitation missing', 404);
				return res.render('ajax/invitation', { invitation });
			}
			if (req.params.type === 'device') {
				const device = await Device.findOne({ _id: Support.id(req.params.id), account: req.ctx.account, user: req.ctx.user, revoked: false }).lean();
				Support.assert(device, 'Device missing', 404);
				return res.render('ajax/device', { device });
			}
			if (req.params.type === 'conflict') {
				const conflict = await Conflict.findOne({ _id: Support.id(req.params.id), account: req.ctx.account, resolved: false }).lean();
				Support.assert(conflict, 'Conflict missing', 404);
				const library = await Libraries.get(req.ctx, String(conflict.library), null, true);
				Support.assert(Support.access(req.ctx, library).edit, 'Conflict not found', 404);
				return res.render('ajax/conflict', { conflict });
			}
			if (req.params.type === 'library') return res.render('ajax/library', { library: Libraries.view(req.ctx, await Libraries.get(req.ctx, req.params.id)) });
			Support.assert(req.params.type === 'group' || req.params.type === 'member', 'Unknown fragment', 404);
			const team = await Team.list(req.ctx);
			const record = team[req.params.type === 'group' ? 'groups' : 'members'].find(item => String(item._id) === req.params.id);
			Support.assert(record, 'Record missing', 404);
			res.render('ajax/' + req.params.type, { [req.params.type]: record, team, ctx: req.ctx, viewerAvatarStyle: (await User.findById(req.ctx.user).select('avatar_style').lean()).avatar_style });
		});
		app.use((error, req, res, next) => {
			if (res.headersSent) return next(error);
			const status = error.status || (error.code === 11000 ? 409 : 0) || (error.name === 'ValidationError' || error.name === 'CastError' ? 400 : 500);
			if (error.code === 'sso_required' && req.method === 'GET' && !req.path.startsWith('/api/')) return res.status(403).render('sso-message', { title: 'SSO sign-in required', message: error.message, destination: error.details.login_url, recovery: error.details.recovery_url });
			if (req.path.startsWith('/auth/sso/') && req.method === 'GET' || /^\/auth\/sso\/[^/]+\/callback$/.test(req.path)) return res.status(status).render('sso-message', { title: 'SSO sign-in failed', message: status === 500 ? 'Unable to complete sign-in. Start again or contact your administrator.' : error.message, destination: '/login' });
			if (status === 500) { recordException(error); console.error(error); }
			res.status(status).json({ error: status === 500 ? 'Request failed; please retry' : (error.code === 11000 ? 'Abbreviation or name already exists' : error.message), ...(typeof error.code === 'string' && error.code ? { code: error.code } : {}), ...(error.details ? { details: error.details } : {}), ...(error.settings ? { settings: error.settings, html: Support.render('./views/ajax/white-label.pug', { whiteLabelSettings: error.settings }) } : {}) });
		});
		const port = Number(process.env.PORT || 3040);
		const server = app.listen(port, '0.0.0.0', () => console.log(JSON.stringify({ event: 'service_started', service: process.env.OTEL_SERVICE_NAME || 'typerelay-app', mode: 'app', port, version: process.env.APP_VERSION || 'development' })));
		server.on('close', () => sessionStore.close());
		return server;
	}
	static subscriptionUrl(req) { return `${Server.requestOrigin(req)}/?account=${req.ctx.account}#settings-subscription`; }
	static requestOrigin(req) {
		// Only a verified custom domain may supply the origin; a forwarded Host header never does.
		return req.boundOrigin || Auth.origin;
	}
	static whiteLabelResult(res, settings) { res.json({ settings, html: Support.render('./views/ajax/white-label.pug', { whiteLabelSettings: settings }), brand_html: Support.render('./views/ajax/brand.pug', { brandUrl: settings.logo_url }) }); }
	static async whiteLabelAssetUpload(req, res) {
		await WhiteLabel.assertUpload(req.ctx.account);
		await mkdir(WhiteLabel.temporaryRoot(req.ctx.account), { recursive: true });
		const form = formidable({ uploadDir: WhiteLabel.temporaryRoot(req.ctx.account), keepExtensions: true, maxFileSize: WhiteLabel.maximumFileSize, minFileSize: 1, allowEmptyFiles: false, multiples: false });
		const paths = new Set();
		form.on('fileBegin', (name, file) => { if (file?.filepath) paths.add(file.filepath); });
		form.on('file', (name, file) => { if (file?.filepath) paths.add(file.filepath); });
		const cleanup = () => Promise.allSettled([...paths].map(path => rm(path, { force: true })));
		try {
			const [fields, files] = await form.parse(req);
			for (const values of Object.values(files)) for (const value of (Array.isArray(values) ? values : [values])) if (value?.filepath) paths.add(value.filepath);
			const names = Object.keys(files);
			Support.assert(names.length === 1 && names[0] === 'file', 'Choose an image', 400);
			const file = (Array.isArray(files.file) ? files.file : [files.file]).find(value => value?.filepath);
			Support.assert(file, 'Choose an image', 400);
			const settings = await WhiteLabel.upload(req.ctx.account, req.params.kind, file, fields.url?.[0]);
			await cleanup();
			Server.whiteLabelResult(res, settings);
		} finally { await cleanup(); }
	}
	static async personalPresentation(ctx) {
		let result;
		await mongoose.connection.transaction(async session => {
			const account = await Account.findById(ctx.account).select('sequence').session(session).read('primary').lean();
			result = { personal_sequence: account.sequence, personal_abbreviations: await Libraries.personalState(ctx, session) };
		}, { readConcern: { level: 'snapshot' } });
		return result;
	}
	static async form(req, res) {
		const { ctx, query, params: { kind } } = req;
		if (kind === 'import') Support.assert(Object.hasOwn(Libraries.importFormats, query.format || ''), 'Unknown import format');
		Support.assert(['library', 'snippet', 'personal', 'conflict', 'move', 'snippetslab', 'import'].includes(kind), 'Unknown form');
		const library = query.library ? Libraries.view(ctx, await Libraries.raw(ctx, query.library)) : null;
		Support.assert(kind !== 'snippet' || library, 'Library required');
		const conflict = kind === 'conflict' && library ? await Conflict.findOne({ _id: Support.id(query.conflict), account: ctx.account, library: library._id, resolved: false }).lean() : null;
		if (kind === 'conflict') Support.assert(conflict && library.permissions.edit, 'Conflict not found', 404);
		if (kind === 'personal') Support.assert(library?.shared && library.permissions.edit, 'Shared-library editing permission required', 403);
		const id = conflict?.snippet || (['snippet', 'personal'].includes(kind) && query.snippet);
		let current = null;
		if (library && id) {
			Support.assert(typeof id === 'string', 'Invalid snippet ID');
			const record = await Snippet.findOne({ account: ctx.account, library: library._id, id, state: conflict ? { $ne: 'purged' } : 'active' }).lean();
			if (record) current = Libraries.entry(record);
		}
		if (kind === 'personal' || (kind === 'snippet' && id)) Support.assert(current, 'Snippet not found', 404);
		if (kind === 'personal') current.personal = await PersonalAbbreviation.findOne({ account: ctx.account, user: ctx.user, snippet: id }).select('trigger revision conflicts').lean() || { revision: 0, conflicts: [] };
		const destinations = library?.permissions.edit && (kind === 'move' || (kind === 'snippet' && current)) ? (await Libraries.editable(ctx)).filter(item => String(item._id) !== library._id).map(item => Libraries.view(ctx, item)) : [];
		const team = kind === 'library' && library && ctx.entitlements.capabilities.sharing ? await Team.list(ctx) : null;
		res.render('ajax/form', { kind, importFormat: Libraries.importFormats[kind === 'snippetslab' ? 'snippetslab' : query.format], destinations, library, conflict, current, snippet: conflict?.local ? Libraries.entry(conflict.local) : current, team, ctx });
	}
	static presentation(library) {
		return { library, html: Support.render('./views/ajax/library.pug', { library }), fragments: library.snippets.map(snippet => ({ id: snippet.id, revision: snippet.revision, html: Support.render('./views/ajax/snippet.pug', { snippet, library }) })) };
	}
	static async result(res, ctx, result) {
		Libraries.assertTabCompatibility(ctx, result);
		if (result.import_summary) result.import_summary_html = Support.render('./views/ajax/import-summary.pug', result.import_summary);
		if (result.libraries) result.libraries = await Libraries.personalize(ctx, result.libraries);
		if (result.library) [result.library] = await Libraries.personalize(ctx, [result.library]);
		if (result.libraries) return res.json({ ...result, updates: result.libraries.map(Server.presentation) });
		res.json(result.library ? { ...result, ...Server.presentation(result.library) } : result);
	}
}
if (process.env.NODE_ENV !== 'test') {
	try { await Server.start(); }
	catch (error) { recordException(error); console.error(JSON.stringify({ event: 'service_start_failed', service: process.env.OTEL_SERVICE_NAME || 'typerelay-app', error: error.message || String(error) })); await shutdownObservability(); process.exit(1); }
}

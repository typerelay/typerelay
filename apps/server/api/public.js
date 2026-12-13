import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import Ajv from 'ajv/dist/2020.js';
import { ApiSchema } from './openapi.js';
import { Auth } from '../services/auth.js';
import { Security } from '../services/security.js';
import { Support, Yaml } from '../services/support.js';
import { Libraries } from '../services/libraries.js';
import { Team } from '../services/team.js';
import { mongoose, Integration, IntegrationToken, ApiAudit, Library, Snippet, Device, Conflict, OAuthClient } from '../model/index.js';
import { operations } from './catalog.js';
import { Billing } from '../services/billing.js';
import { ApiRateLimit } from '../rate_limit.js';
import { Assets } from '../services/assets.js';
import { Bundles } from '../services/bundles.js';

export class PublicApi {
	// User-controlled payloads keep every key, so a template variable may be named hash, refresh, records or replace.
	static userKeys = ['content', 'variables', 'local', 'base', 'server', 'value'];
	static clean(value, raw = false) {
		if (value == null || typeof value !== 'object') return value;
		if (value instanceof Date) return value.toISOString();
		if (value._bsontype === 'ObjectId' && typeof value.toHexString === 'function') return String(value);
		if (Array.isArray(value)) return value.map(item => PublicApi.clean(item, raw));
		if (raw) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, PublicApi.clean(item, true)]));
		const result = {};
		for (const [key, item] of Object.entries(value)) {
			if (['__v', 'records', 'replace', 'purge_readers', 'hash', 'refresh', 'api_scope'].includes(key) || (key === 'snippets' && value.creator)) continue;
			if (key === '_id') { if (!value.id) result.id = String(item); } else result[key] = PublicApi.clean(item, PublicApi.userKeys.includes(key));
		}
		return result;
	}
	static pageLimit(query) {
		const limit = Number(query.limit || 50);
		Support.assert(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'Limit must be 1–100');
		return limit;
	}
	static page(rows, query, key = row => String(row.id ?? row._id)) {
		const limit = PublicApi.pageLimit(query);
		const rest = rows.filter(row => !query.cursor || key(row) > String(query.cursor)).sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
		return { items: rest.slice(0, limit), next_cursor: rest.length > limit ? key(rest[limit - 1]) : null };
	}
	static libraryFilter(ctx) {
		const shared = Support.admin(ctx) ? { shared: true } : { shared: true, $or: [{ members: ctx.user }, { groups: { $in: ctx.groups } }] };
		return { account: ctx.account, state: 'active', $or: [{ creator: ctx.user }, shared] };
	}
	static async search(ctx, query) {
		const text = Support.text(query.q, 200).toLowerCase();
		const limit = PublicApi.pageLimit(query);
		const libraries = await Library.find(PublicApi.libraryFilter(ctx)).select('name shared').lean();
		const visible = new Map(libraries.map(library => [String(library._id), library]));
		const personal = await Libraries.personalMap(ctx);
		const filter = { account: ctx.account, library: { $in: libraries.map(library => library._id) }, state: 'active' };
		if (query.cursor) filter.id = { $gt: String(query.cursor) };
		// Scan in cursor order. Only render the returned page, even for a very broad match.
		const rows = [];
		let next_cursor = null;
		const cursor = Snippet.find(filter).sort({ id: 1 }).lean().cursor();
		try {
			for await (const row of cursor) {
				const library = visible.get(String(row.library));
				const override = library.shared ? personal.get(row.id)?.trigger : null;
				if (![override, row.trigger, row.title, row.content.markdown ?? row.content.text].some(value => value?.toLowerCase().includes(text))) continue;
				if (rows.length === limit) { next_cursor = rows.at(-1).id; break; }
				rows.push(row);
			}
		} finally { await cursor.close(); }
		const html = rows.length ? await Libraries.richHtml(rows) : [];
		const items = rows.map((row, index) => ({ ...Libraries.entry(row, html[index]), library_name: visible.get(String(row.library)).name }));
		const groups = Map.groupBy(items, item => String(item.library));
		await Libraries.personalize(ctx, Array.from(groups, ([id, snippets]) => ({ shared: visible.get(id).shared, snippets })), null, personal);
		return { items, next_cursor };
	}
	static async conflicts(ctx, query) {
		const limit = PublicApi.pageLimit(query);
		return mongoose.connection.transaction(async session => {
			const actor = await Support.context(ctx.user, ctx.account, session);
			const libraries = await Libraries.editable(actor, session);
			const revisions = new Map(libraries.map(library => [String(library._id), library.revision]));
			const filter = { account: ctx.account, library: { $in: libraries.map(library => library._id) }, resolved: false };
			if (query.cursor) filter._id = { $gt: Support.id(query.cursor) };
			const rows = await Conflict.find(filter).select('-server').sort({ _id: 1 }).limit(limit + 1).session(session).read('primary').lean();
			const items = rows.slice(0, limit);
			const records = await Snippet.find({ account: ctx.account, library: filter.library, id: { $in: items.map(item => item.snippet) }, state: { $ne: 'purged' } }).select('id account library title trigger content position revision state -_id').session(session).read('primary').lean();
			const current = new Map(records.map(record => [record.id, record]));
			for (const item of items) {
				const record = current.get(item.snippet);
				item.server = record && Support.equal(record.library, item.library) ? Libraries.entry(record) : null;
				// Older desktop migrations sent a YAML match instead of a content envelope.
				if (typeof item.base?.replace === 'string' && !item.base.content) {
					try { item.base = Libraries.value(item.base); }
					catch (error) {
						if (!(error.status >= 400 && error.status < 500)) throw error;
						item.base = { content: { version: 1, type: 'plain_text', text: item.base.replace } };
					}
				}
				item.base_revision = revisions.get(String(item.library));
			}
			return { items, next_cursor: rows.length > limit ? String(items.at(-1)._id) : null };
		}, { readConcern: { level: 'snapshot' } });
	}
	static async mount(app, authLimit, tokenLimit = authLimit) {
		const validators = new Map(operations.filter(operation => operation.method !== 'get').map(operation => [operation.id, new Ajv({ strict: false }).compile(ApiSchema.body(operation))]));
		app.use('/api/v3', (req, res, next) => {
			const origins = [Auth.origin, 'http://localhost:5173', ...(process.env.API_ALLOWED_ORIGINS || '').split(',')];
			if (req.headers.origin && origins.includes(req.headers.origin)) { res.set('Access-Control-Allow-Origin', req.headers.origin); res.vary('Origin'); res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Operation-Id'); res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS'); }
			if (req.method === 'OPTIONS') return res.sendStatus(204);
			next();
		});
		app.get('/.well-known/oauth-authorization-server', (req, res) => res.json({ issuer: Auth.origin, authorization_endpoint: Auth.origin + '/integrations/authorize', token_endpoint: Auth.origin + '/integrations/token', registration_endpoint: Auth.origin + '/integrations/register', response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post'], code_challenge_methods_supported: ['S256'], scopes_supported: Auth.scopes }));
		app.get('/.well-known/oauth-protected-resource/api/v3', (req, res) => res.json({ resource: Auth.apiResource(), authorization_servers: [Auth.origin], scopes_supported: Auth.scopes, bearer_methods_supported: ['header'] }));
		app.post('/integrations/register', authLimit, async (req, res) => res.status(201).json(await Auth.registerIntegration(req.body)));
		app.post('/integrations/token', tokenLimit, async (req, res) => { res.set('Cache-Control', 'no-store'); res.json(await Auth.exchangeIntegration(req.body)); });
		app.get('/integrations/authorize', async (req, res) => {
			const { client, scopes } = await Auth.integrationRequest(req.query);
			if (!req.session.user) return Security.login(req, res, { accountId: client.account, returnTo: req.originalUrl });
			res.setHeader('Content-Security-Policy', String(res.getHeader('Content-Security-Policy') || '').replace("form-action 'self'", "form-action 'self' " + new URL(req.query.redirect_uri).origin));
			const accounts = (await Support.availableAccounts(req)).filter(account => (!req.boundAccount || Support.equal(account._id, req.boundAccount)) && (!client.account || Support.equal(client.account, account._id)) && Billing.entitlements(account).capabilities.api);
			Support.assert(accounts.length, 'API and MCP access require Pro or Team', 403);
			res.render('integration-authorize', { client, scopes, request: req.query, accounts });
		});
		app.post('/integrations/authorize', async (req, res) => Security.authorizeWithSso(req, res, true));
		app.post('/integrations/delegate', async (req, res) => {
			const expected = Buffer.from(process.env.JWT_SECRET);
			const supplied = Buffer.from(String(req.headers['x-mcp-secret'] || ''));
			Support.assert(expected.length === supplied.length && timingSafeEqual(expected, supplied), 'Invalid MCP client', 401);
			const resource = req.body?.resource ?? Auth.mcpResource();
			Support.assert([Auth.mcpResource(), Auth.mcpResource(true)].includes(resource), 'Invalid MCP resource', 401);
			const ctx = await Auth.integration(req.headers.authorization, resource);
			if (ctx.grant.kind === 'pat') return res.json({ access_token: req.headers.authorization.split(' ')[1], expires_in: 60 });
			const token = Support.token();
			await IntegrationToken.create({ hash: Support.hash(token), grant: ctx.credential, resource: Auth.apiResource(), expires: new Date(Date.now() + 60000) });
			res.set('Cache-Control', 'no-store').json({ access_token: token, expires_in: 60 });
		});
		app.use('/api/v3', ...ApiRateLimit.createApiLimiters(), async (req, res, next) => {
			res.set('Cache-Control', 'no-store');
			try { req.ctx = await Auth.integration(req.headers.authorization); } catch (error) { if (error.status === 401) res.set('WWW-Authenticate', 'Bearer resource_metadata="' + Auth.origin + '/.well-known/oauth-protected-resource/api/v3"'); throw error; }
			if (req.boundAccount) Support.assert(req.ctx.account === req.boundAccount, 'Custom domain account mismatch', 403);
			next();
		});
		app.post('/api/v3/assets', express.raw({ type: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], limit: '5mb' }), async (req, res) => { Auth.requireScope(req.ctx, 'content:write'); res.json(await Assets.put(req.ctx, req.body)); });
		app.post('/api/v3/assets/presence', async (req, res) => { Auth.requireScope(req.ctx, 'content:read'); res.json(await Assets.presence(req.ctx, req.body.ids)); });
		app.get('/api/v3/assets/:id', async (req, res) => { Auth.requireScope(req.ctx, 'content:read'); const asset = await Assets.get(req.ctx, req.params.id, true); res.set({ 'Content-Type': asset.mime_type, 'Content-Length': String(asset.size), ETag: `"${asset.id}"`, 'Cache-Control': 'private, max-age=31536000, immutable' }).send(asset.data); });
		app.post('/api/v3/assets/remote', async (req, res) => { Auth.requireScope(req.ctx, 'content:write'); res.json(await Assets.remote(req.ctx, req.body.url)); });
		app.post('/api/v3/assets/:id/refresh', async (req, res) => { Auth.requireScope(req.ctx, 'content:write'); const asset = await Assets.get(req.ctx, req.params.id); Support.assert(asset.source_urls?.length, 'Asset has no remote source', 409); res.json(await Assets.remote(req.ctx, asset.source_urls.at(-1))); });
		app.get('/api/v3/libraries/:id/export-bundle', async (req, res) => { Auth.requireScope(req.ctx, 'content:read'); const bundle = await Bundles.export(req.ctx, req.params.id); res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${bundle.name}"`, 'Content-Length': String(bundle.bytes.length) }).send(bundle.bytes); });
		app.post('/api/v3/imports/bundle', express.raw({ type: ['application/zip', 'application/octet-stream'], limit: '16mb' }), async (req, res) => {
			const apiScope = 'content:write';
			Auth.requireScope(req.ctx, apiScope);
			res.json(PublicApi.clean(await Bundles.import(req.ctx, String(req.headers['x-operation-id'] || ''), req.body, { apiScope, authorize: (ctx, session) => PublicApi.assertMutationGrant(req.ctx, ctx, apiScope, session) })));
		});
		for (const operation of operations) app[operation.method]('/api/v3' + operation.path, async (req, res) => {
			// Plain TTL insert: fencing would bump activity_sequence on every read and conflict with real edits.
			res.on('finish', () => ApiAudit.create({ account: req.ctx.account, user: req.ctx.user, credential: req.ctx.credential, operation: operation.id, status: res.statusCode, expires: new Date(Date.now() + 90 * 86400000) }).catch(error => console.error('API audit write failed: ' + error.message)));
			Auth.requireScope(req.ctx, operation.scope);
			if (operation.scope.startsWith('team:')) Billing.assertTeam(req.ctx);
			if (operation.scope === 'sharing:write') Billing.assertTeam(req.ctx, 'sharing');
			const validate = validators.get(operation.id);
			Support.assert(!validate || validate(req.body), 'Invalid request: ' + (validate?.errors?.map(error => error.instancePath + " " + error.message).join('; ') || 'body required'));
			const result = operation.mutation ? await Libraries.mutate(req.ctx, req.body.operation_id, { operation: operation.id, params: req.params, body: req.body }, async (ctx, session) => ({ ...await PublicApi.run(operation.id, ctx, req.params, req.body, req.query, session), api_scope: operation.scope }), { authorize: (ctx, session) => PublicApi.assertMutationGrant(req.ctx, ctx, operation.scope, session) }) : await PublicApi.run(operation.id, req.ctx, req.params, req.body, req.query);
			res.json(PublicApi.clean(result));
		});
	}
	static async assertMutationGrant(requested, ctx, scope, session) {
		const grant = await Integration.findOne({ _id: requested.credential, account: ctx.account, user: ctx.user, revoked: false, $or: [{ expires: { $gt: new Date() } }, { kind: 'pat', expires: { $type: 'null' } }] }).session(session).read('primary').select('scopes').lean();
		Support.assert(grant?.scopes?.includes(scope), 'Integration revoked or scope removed', 403);
	}
	static mountSettings(app) {
		app.use(['/api/v2/access-tokens', '/api/v2/oauth'], async (req, res, next) => { if (req.method !== 'GET') await Security.assertConfirmed(req.ctx.user, 'creating API credentials'); res.set('Cache-Control', 'no-store'); next(); });
		app.get('/api/v2/access-tokens', async (req, res) => {
			const grants = await Integration.find({ user: req.ctx.user, account: req.ctx.account, kind: 'pat', revoked: false }).sort({ createdAt: 1 }).lean();
			res.json(grants.map(grant => ({ id: String(grant._id), html: Support.render('./views/ajax/access-token.pug', { grant }) })));
		});
		app.post('/api/v2/access-tokens', async (req, res) => { const { token, grant } = await Auth.createIntegration(req.ctx, req.body); res.json({ id: String(grant._id), html: Support.render('./views/ajax/access-token.pug', { grant }), secret_html: Support.render('./views/ajax/access-token-secret.pug', { id: String(grant._id), token }) }); });
		app.delete('/api/v2/access-tokens/:id', async (req, res) => { const grant = await Integration.findOneAndUpdate({ _id: Support.id(req.params.id), user: req.ctx.user, account: req.ctx.account, kind: 'pat', revoked: false }, { $set: { revoked: true } }).lean(); Support.assert(grant, 'Token not found', 404); res.json({ revoked: req.params.id }); });
		app.get('/api/v2/oauth/config', (req, res) => res.json(Auth.oauthConfig()));
		app.get('/api/v2/oauth/consents', async (req, res) => {
			const grants = await Integration.find({ user: req.ctx.user, account: req.ctx.account, kind: 'oauth', revoked: false }).sort({ last_used: -1, createdAt: -1 }).lean();
			res.json(grants.map(grant => ({ id: String(grant._id), html: Support.render('./views/ajax/oauth-consent.pug', { grant }) })));
		});
		app.delete('/api/v2/oauth/consents/:id', async (req, res) => {
			const grant = await Integration.findOneAndUpdate({ _id: Support.id(req.params.id), user: req.ctx.user, account: req.ctx.account, kind: 'oauth', revoked: false }, { $set: { revoked: true } }).lean();
			Support.assert(grant, 'Authorized app not found', 404); await IntegrationToken.deleteMany({ grant: grant._id }); res.json({ revoked: req.params.id });
		});
		app.get('/api/v2/oauth/clients', async (req, res) => {
			Support.assert(Support.admin(req.ctx), 'Owner or admin access required', 403);
			const clients = await OAuthClient.find({ account: req.ctx.account, registration_source: 'manual' }).sort({ createdAt: -1 }).lean();
			res.json(clients.map(client => ({ id: String(client._id), html: Support.render('./views/ajax/oauth-client.pug', { client: Auth.integrationClient(client) }) })));
		});
		app.post('/api/v2/oauth/clients', async (req, res) => {
			const client = await Auth.createOAuthClient(req.ctx, req.body); res.status(201).json({ id: client.id, html: Support.render('./views/ajax/oauth-client.pug', { client }), ...(client.client_secret ? { secret_html: Support.render('./views/ajax/oauth-client-secret.pug', { secret: client.client_secret }) } : {}) });
		});
		app.delete('/api/v2/oauth/clients/:id', async (req, res) => res.json(await Auth.deleteOAuthClient(req.ctx, req.params.id)));
	}
	static async run(operation, ctx, params, body, query, session) {
		const id = params.id;
		switch (operation) {
			case 'get_identity': return { user: ctx.user, account: ctx.account, scopes: ctx.scopes };
			case 'list_libraries': {
				const limit = PublicApi.pageLimit(query);
				const filter = PublicApi.libraryFilter(ctx);
				if (query.cursor) filter._id = { $gt: Support.id(query.cursor) };
				const rows = await Library.find(filter).sort({ _id: 1 }).limit(limit + 1).lean();
				const items = rows.slice(0, limit).map(library => Libraries.view(ctx, library));
				return { items, next_cursor: rows.length > limit ? items.at(-1)._id : null };
			}
			case 'get_library': {
				const library = await Libraries.raw(ctx, id);
				Support.assert(library.state === 'active', 'Library not found', 404);
				return Libraries.view(ctx, library);
			}
			case 'create_library': return { library: await Libraries.create(ctx, body, session) };
			case 'update_library': return Libraries.settings(ctx, id, body, session);
			case 'list_snippets':
			case 'get_snippet': {
				const library = await Libraries.raw(ctx, id);
				Support.assert(library.state === 'active', 'Library not found', 404);
				const single = operation === 'get_snippet';
				const limit = single ? 1 : PublicApi.pageLimit(query);
				const filter = { library: library._id, state: 'active' };
				if (single) filter.id = params.snippet;
				else if (query.cursor) filter.id = { $gt: String(query.cursor) };
				const rows = await Snippet.find(filter).sort({ id: 1 }).limit(single ? 1 : limit + 1).lean();
				const hasMore = rows.length > limit;
				if (hasMore) rows.pop();
				if (single) Support.assert(rows.length, 'Snippet not found', 404);
				if (rows.length) {
					const html = await Libraries.richHtml(rows);
					library.snippets = rows.map((row, index) => Libraries.entry(row, html[index]));
					await Libraries.personalize(ctx, [library]);
				}
				return single ? library.snippets[0] : { items: library.snippets || [], next_cursor: hasMore ? rows.at(-1).id : null };
			}
			case 'create_snippet':
			case 'update_snippet': {
				Support.assert(Number.isInteger(body.base_revision), 'Library base_revision required');
				const snippet = operation === 'create_snippet' ? body.id : params.snippet;
				Support.assert(operation === 'create_snippet' || Number.isInteger(body.snippet_revision), 'snippet_revision required');
				return Libraries.upload(ctx, id, { base_revision: body.base_revision, destination_audience: body.destination_audience, changes: [{ id: snippet, base_revision: operation === 'create_snippet' ? null : body.snippet_revision, base: body.base, value: body.value }] }, session);
			}
			case 'batch_snippets': return Libraries.batch(ctx, body, session);
			case 'search_snippets': return PublicApi.search(ctx, query);
			case 'get_asset_metadata': return Assets.get(ctx, id);
			case 'export_library': return Yaml.export((await Libraries.get(ctx, id)).snippets.map(Libraries.exportEntry));
			case 'preview_import': return Libraries.previewImport(params.format, body);
			case 'commit_import': return Libraries.commitImport(ctx, params.format, body, session);
			case 'list_trash': {
				// ! sorts before all ID characters. Older cursors consumed every type for the given ID.
				const cursor = query.cursor && !String(query.cursor).includes('!') ? query.cursor + '!snippet' : query.cursor;
				return PublicApi.page(await Libraries.trash(ctx), { ...query, cursor }, row => row.id + '!' + row.type);
			}
			case 'change_trash': Support.assert(['trash', 'restore'].includes(body.action), 'Use the purge endpoint for permanent deletion'); return Libraries.trashAction(ctx, body.target, body.action, session);
			case 'purge_item': return Libraries.trashAction(ctx, body.target, 'purge', session);
			case 'empty_trash': return Libraries.empty(ctx, body.targets, session);
			case 'list_conflicts': return PublicApi.conflicts(ctx, query);
			case 'resolve_conflict': return Libraries.resolve(ctx, id, body, session);
			case 'get_operation': { const prior = await Libraries.operation(ctx, id); if (prior) Auth.requireScope(ctx, prior.result.api_scope || 'internal:receipt'); return prior ? { found: true, ...await Libraries.receipt(ctx, prior.result) } : { found: false }; }
			case 'get_team': return Team.list(ctx);
			case 'create_group': return Team.group(ctx, null, body, session);
			case 'update_group': return Team.group(ctx, id, body, session);
			case 'update_member': return Team.member(ctx, id, body, session);
			case 'list_devices': return PublicApi.page(await Device.find({ account: ctx.account, user: ctx.user, revoked: false }).select('_id name createdAt').lean(), query);
			case 'revoke_device': await Device.updateOne({ _id: Support.id(id), account: ctx.account, user: ctx.user }, { $set: { revoked: true } }, { session }); return { revoked: id };
			default: Support.assert(false, 'Unknown operation', 404);
		}
	}
}

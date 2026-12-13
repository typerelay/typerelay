import { TestDatabase } from './database.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import express from 'express';
import Ajv from 'ajv/dist/2020.js';
import { strToU8, zipSync } from 'fflate';
import { mongoose, Account, Library, User, Member, Integration, IntegrationToken, ApiAudit, OAuthClient, Migration, Operation, SnippetAsset } from '../model/index.js';
import { Support } from '../services/support.js';
import { Auth } from '../services/auth.js';
import { Libraries } from '../services/libraries.js';
import { Bundles } from '../services/bundles.js';
import { PublicApi } from '../api/public.js';
import { AdminAccounts } from '../services/admin_accounts.js';
import { operations } from '../api/catalog.js';
import spec, { ApiSchema } from '../api/openapi.js';
import { StorageMigration } from '../services/storage_migration.js';
import { KeyboardMaestroFixture as KM } from './fixtures/keyboardmaestro.js';

class ApiFixture {
	static server; static base; static owner; static outsider; static token; static reader; static library;
	static async request(path, method = 'GET', body, token = ApiFixture.token) {
		const response = await fetch(ApiFixture.base + '/api/v3' + path, { method, headers: { Authorization: 'Token ' + token, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
		return { status: response.status, value: await response.json() };
	}
	static async user(account, role = 'owner') { const user = await User.create({ email: randomUUID() + '@example.test' }); await Member.create({ user: user._id, account, role }); return Support.context(String(user._id), String(account)); }
}
before(async () => {
	process.env.JWT_SECRET = Support.token();
	await mongoose.connect(TestDatabase.uri(process.env.MONGO_URI, 'typerelay_api_test', { majority: true }));
	await TestDatabase.drop(mongoose.connection, 'typerelay_api_test'); await Promise.all(Object.values(mongoose.models).map(model => model.init()));
	const account = await Account.create({ name: 'API test' });
	ApiFixture.owner = await ApiFixture.user(account._id);
	ApiFixture.outsider = await ApiFixture.user((await Account.create({ name: 'Other' }))._id);
	ApiFixture.token = (await Auth.createIntegration(ApiFixture.owner, { name: 'Tests' })).token;
	ApiFixture.reader = 'tr_pat_' + Support.token(); await Integration.create({ account: ApiFixture.owner.account, user: ApiFixture.owner.user, name: 'Legacy read only', kind: 'pat', scopes: ['content:read'], hash: Support.hash(ApiFixture.reader), expires: null });
	const app = express(); app.use(express.json()); await PublicApi.mount(app, (req, res, next) => next());
	app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
	ApiFixture.server = app.listen(0, '127.0.0.1'); await new Promise(resolve => ApiFixture.server.once('listening', resolve)); ApiFixture.base = 'http://127.0.0.1:' + ApiFixture.server.address().port;
});
after(async () => { await new Promise(resolve => ApiFixture.server.close(resolve)); await TestDatabase.drop(mongoose.connection, 'typerelay_api_test'); await mongoose.disconnect(); });

test('bundle import rechecks its grant after archive preparation', async t => {
	const { token, grant } = await Auth.createIntegration(ApiFixture.owner, { name: 'Revoked during bundle import' });
	const operation = randomUUID();
	const name = 'Revoked bundle ' + operation;
	const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
	const id = Support.hash(image);
	const manifest = `matches:\n- type: rich_text\n  replace: '![](typerelay-asset:${id})'\n`;
	const bytes = zipSync({ 'bundle.json': strToU8(JSON.stringify({ version: 1, name, assets: [id] })), 'snippets.yml': strToU8(manifest), [`assets/${id}`]: image });
	const parse = Bundles.parse;
	t.mock.method(Bundles, 'parse', async input => {
		const bundle = await parse(input);
		await Integration.updateOne({ _id: grant._id }, { $set: { revoked: true } });
		return bundle;
	});
	const response = await fetch(ApiFixture.base + '/api/v3/imports/bundle', { method: 'POST', headers: { Authorization: 'Token ' + token, 'Content-Type': 'application/zip', 'X-Operation-Id': operation }, body: bytes });
	assert.equal(response.status, 403);
	assert.deepEqual(await response.json(), { error: 'Integration revoked or scope removed' });
	assert.equal(await Library.countDocuments({ account: grant.account, name }), 0);
	assert.equal(await Operation.countDocuments({ account: grant.account, operation }), 0);
	assert.equal(await SnippetAsset.countDocuments({ account: grant.account, id }), 0);
});

test('public authentication is separate from desktop and scope-limited; no token hashes returned', async () => {
	assert.equal((await ApiFixture.request('/me')).status, 200);
	assert.equal((await ApiFixture.request('/me', 'GET', null, 'bad')).status, 401);
	assert.equal((await ApiFixture.request('/libraries', 'POST', { operation_id: randomUUID(), name: 'No' }, ApiFixture.reader)).status, 403);
	const grant = await Integration.findOne({ name: 'Tests' }).lean(); assert.equal(grant.hash, undefined);
	const metadata = await (await fetch(ApiFixture.base + '/.well-known/oauth-authorization-server')).json(); assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none', 'client_secret_post']);
	assert.equal(Auth.oauthConfig().resource_metadata_url, new URL(Auth.mcpResource()).origin + '/.well-known/oauth-protected-resource/mcp');
});
for (const [name, source, key, trigger] of [
	['raycast', [{ name: 'API Raycast', text: 'Hello from Raycast', keyword: ';raycast-api' }], '0:0', 'raycast-api'],
	['keyboardmaestro', KM.xml([KM.group([KM.macro('keyboardmaestro-api')])]), 'group:keyboardmaestro-api', 'keyboardmaestro-api'],
]) test('public API advertises and accepts ' + name + ' imports', async () => {
	const format = spec.paths['/imports/{format}/preview'].post.parameters.find(parameter => parameter.name === 'format');
	assert.ok(format.schema.enum.includes(name));
	const preview = await ApiFixture.request('/imports/' + name + '/preview', 'POST', { source });
	assert.equal(preview.status, 200);
	assert.equal(preview.value.entries[0].trigger, trigger);
	const imported = await ApiFixture.request('/imports/' + name, 'POST', { operation_id: randomUUID(), source, selected: [{ key }] });
	assert.equal(imported.status, 200);
});

test('reads audit without fencing the account and record last use at most once a minute', async () => {
	const grant = await Integration.findOne({ hash: Support.hash(ApiFixture.token) }).lean();
	await Integration.updateOne({ _id: grant._id }, { $set: { last_used: null } });
	const sequence = (await Account.findById(ApiFixture.owner.account).lean()).activity_sequence || 0;
	const audits = await ApiAudit.countDocuments({ credential: grant._id });
	assert.equal((await ApiFixture.request('/me')).status, 200);
	const first = (await Integration.findById(grant._id).lean()).last_used;
	assert.ok(first);
	assert.equal((await ApiFixture.request('/me')).status, 200);
	assert.equal(+(await Integration.findById(grant._id).lean()).last_used, +first);
	await Integration.updateOne({ _id: grant._id }, { $set: { last_used: new Date(Date.now() - 61000) } });
	assert.equal((await ApiFixture.request('/me')).status, 200);
	assert.ok((await Integration.findById(grant._id).lean()).last_used > Date.now() - 10000);
	for (let attempt = 0; attempt < 100 && await ApiAudit.countDocuments({ credential: grant._id }) < audits + 3; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(await ApiAudit.countDocuments({ credential: grant._id }), audits + 3);
	assert.equal((await Account.findById(ApiFixture.owner.account).lean()).activity_sequence || 0, sequence);
});
test('personal tokens are full access, non-expiring, hashed and revocable', async () => {
	const before = (await AdminAccounts.counts([new mongoose.Types.ObjectId(ApiFixture.owner.account)])).get(ApiFixture.owner.account).integrations;
	const { token, grant } = await Auth.createIntegration(ApiFixture.owner, { name: 'Mailtwine parity', days: 1, scopes: ['content:read'] });
	assert.equal(grant.expires, null);
	assert.deepEqual(grant.scopes, Auth.scopes);
	assert.equal((await ApiFixture.request('/me', 'GET', null, token)).status, 200);
	assert.equal((await ApiFixture.request('/libraries', 'POST', { operation_id: randomUUID(), name: 'Unlimited token write' }, token)).status, 200);
	assert.equal((await AdminAccounts.counts([new mongoose.Types.ObjectId(ApiFixture.owner.account)])).get(ApiFixture.owner.account).integrations, before + 1);
	assert.equal((await Integration.findById(grant._id).lean()).hash, undefined);
	await assert.rejects(Auth.createIntegration(ApiFixture.owner, { name: '' }), /Invalid text/);
	await Integration.updateOne({ _id: grant._id }, { $set: { revoked: true } });
	assert.equal((await ApiFixture.request('/me', 'GET', null, token)).status, 401);
});
test('library creation rejects ambiguous sources before parsing or staging assets', async t => {
	const body = { operation_id: randomUUID(), name: 'Ambiguous', yaml: 'invalid yaml', snippets: [] };
	await assert.rejects(Libraries.stage(ApiFixture.owner, body), /either yaml or snippets/);
	await assert.rejects(Libraries.create(ApiFixture.owner, body), /either yaml or snippets/);
	const stage = t.mock.method(Libraries, 'stage');
	assert.equal((await ApiFixture.request('/libraries', 'POST', body)).status, 400);
	assert.equal(stage.mock.callCount(), 0);
});

test('conflict review returns current server content and its library revision, including after a move', async () => {
	const { account, user: creator } = ApiFixture.owner;
	const library = await Library.create({ account, creator, name: 'Destination', revision: 8 });
	const snippet = randomUUID();
	const content = { version: 1, type: 'plain_text', text: 'Current' };
	await mongoose.models.Snippet.create({ account, library: library._id, id: snippet, revision: 4, content, state: 'active' });
	const conflict = await mongoose.models.Conflict.create({ account, user: creator, library: library._id, moved: true, snippet, local: null, base: null, server: { library: new mongoose.Types.ObjectId(), content: { ...content, text: 'Obsolete' } } });
	const missing = await mongoose.models.Conflict.create({ account, user: creator, library: library._id, snippet: randomUUID(), local: { content }, base: { trigger: 'old', replace: 'Previous', type: 'plain_text', language: 'plain_text' }, server: { content } });
	const first = await ApiFixture.request('/conflicts?limit=1');
	assert.equal(first.status, 200);
	const [review] = first.value.items;
	assert.equal(review.id, conflict.id);
	assert.equal(review.library, library.id);
	assert.equal(review.base_revision, 8);
	assert.equal(review.server.library, library.id);
	assert.equal(review.server.revision, 4);
	assert.deepEqual(review.server.content, content);
	const last = await ApiFixture.request('/conflicts?cursor=' + first.value.next_cursor);
	assert.equal(last.value.items[0].id, missing.id);
	assert.equal(last.value.items[0].server, null);
	assert.deepEqual(last.value.items[0].base, { trigger: 'old', title: '', content: { version: 1, type: 'plain_text', text: 'Previous' } });
	const validate = new Ajv({ strict: false }).compile(ApiSchema.response({ id: 'list_conflicts' }));
	for (const page of [first, last]) assert.ok(validate(page.value), JSON.stringify(validate.errors));
	const resolution = { operation_id: randomUUID(), base_library: review.library, base_revision: review.base_revision, choice: 'server' };
	await Library.updateOne({ _id: library._id }, { $inc: { revision: 1 } });
	assert.equal((await ApiFixture.request('/conflicts/' + review.id, 'POST', resolution)).status, 409);
	const updated = (await ApiFixture.request('/conflicts?limit=1')).value.items[0];
	assert.equal(updated.base_revision, 9);
	assert.equal((await ApiFixture.request('/conflicts/' + review.id, 'POST', { ...resolution, operation_id: randomUUID(), base_revision: updated.base_revision })).status, 200);
});

test('private CRUD, metadata, retries and search use the shared sync data', async () => {
	const body = { operation_id: randomUUID(), name: 'Code', snippets: [{ id: randomUUID(), title: 'Tabs', trigger: null, content: { version: 1, type: 'code', language: 'rust', text: '\t  fn main() {}\n\n' } }] };
	const created = await ApiFixture.request('/libraries', 'POST', body); assert.equal(created.status, 200);
	ApiFixture.library = created.value.library;
	assert.equal(created.value.library.records, undefined); assert.equal(created.value.library.snippets, undefined);
	assert.equal((await ApiFixture.request('/libraries', 'POST', body)).value.library.id, created.value.library.id);
	assert.equal((await ApiFixture.request('/libraries', 'POST', { ...body, name: 'Different' })).status, 409);
	const rows = (await ApiFixture.request('/libraries/' + ApiFixture.library.id + '/snippets')).value.items;
	assert.equal(rows[0].content.text, body.snippets[0].content.text);
	assert.equal(rows[0].trigger, null);
	assert.equal((await ApiFixture.request('/search?q=main')).value.items.length, 1);
	const sync = await Libraries.download(ApiFixture.owner, 0); assert.ok(sync.libraries.some(library => library._id === ApiFixture.library.id));
	const outsider = (await Auth.createIntegration(ApiFixture.outsider, { name: 'Other', scopes: Auth.scopes })).token;
	assert.equal((await ApiFixture.request('/libraries/' + ApiFixture.library.id, 'GET', null, outsider)).status, 404);
	assert.equal((await ApiFixture.request('/libraries', 'GET', null, outsider)).value.items.length, 0);
});
test('template variables named like internal fields are returned intact while internal fields stay hidden', async () => {
	const variables = Object.fromEntries(['_id', 'id', 'hash', 'refresh', 'records', 'replace'].map(name => [name, { label: name, default: 'ABC', required: false }]));
	const content = { version: 1, type: 'template', text: 'Hi {{_id}} {{id}} {{hash}} {{refresh}} {{records}} {{replace}}', variables };
	const created = await ApiFixture.request('/libraries', 'POST', { operation_id: randomUUID(), name: 'Variables', snippets: [{ id: randomUUID(), title: 'Fields', trigger: null, content }] });
	assert.equal(created.status, 200);
	const id = created.value.library.id;
	const rows = (await ApiFixture.request('/libraries/' + id + '/snippets')).value.items;
	assert.deepEqual(rows[0].content, content);
	assert.equal((await ApiFixture.request('/libraries/' + id + '/snippets/' + rows[0].id)).value.content.variables.hash.default, 'ABC');
	for (const value of [created.value, ...rows]) for (const key of ['__v', 'purge_readers', 'api_scope', 'records']) assert.equal(value[key], undefined);
	assert.equal(created.value.library.purge_readers, undefined);
	assert.deepEqual(PublicApi.clean({ _id: 'x', hash: 'secret', __v: 1, content: { variables: { hash: 1 } }, local: { refresh: 2 } }), { id: 'x', content: { variables: { hash: 1 } }, local: { refresh: 2 } });
});
test('metadata pages and individual libraries avoid all snippet reads', async t => {
	t.mock.method(mongoose.models.Snippet, 'find', () => assert.fail('unexpected snippet read'));
	const page = await ApiFixture.request('/libraries?limit=1');
	assert.equal(page.status, 200);
	assert.equal(page.value.items.length, 1);
	const row = page.value.items[0];
	const fetched = await ApiFixture.request('/libraries/' + row.id);
	assert.equal(fetched.status, 200);
	assert.deepEqual(fetched.value, row);
	assert.equal(row.snippets, undefined);
	assert.equal(row.permissions.read, true);
});

test('snippet pages render only returned rows and preserve cross-library personal collisions', async t => {
	const ctx = ApiFixture.owner;
	const [shared, own] = await Library.insertMany(['Shared page', 'Other page'].map((name, i) => ({ account: ctx.account, creator: ctx.user, name, shared: !i })));
	const ids = Array.from({ length: 5 }, () => randomUUID()).sort();
	const snippets = ids.map((id, index) => ({ account: ctx.account, library: index === 4 ? own._id : shared._id, id, trigger: 'page' + index, content: { version: 1, type: 'plain_text', text: String(index) }, state: index === 3 ? 'trashed' : 'active', expires_at: new Date(Date.now() + 86400000), revision: 2 }));
	await mongoose.models.Snippet.insertMany(snippets);
	await mongoose.models.PersonalAbbreviation.create({ account: ctx.account, user: ctx.user, snippet: ids[0], trigger: 'page4', revision: 1 });
	const render = t.mock.method(Libraries, 'richHtml');
	t.mock.method(Libraries, 'hydrate', () => assert.fail('full library hydration'));
	const url = '/libraries/' + shared.id + '/snippets';
	const first = await ApiFixture.request(url + '?limit=1');
	assert.equal(first.status, 200);
	assert.equal(first.value.next_cursor, ids[0]);
	assert.equal(first.value.items[0].abbreviation_collision, true);
	assert.equal(first.value.items[0].effective_trigger, 'page4');
	const last = await ApiFixture.request(url + '?limit=2&cursor=' + ids[0]);
	assert.deepEqual(last.value.items.map(row => row.id), ids.slice(1, 3));
	assert.equal(last.value.next_cursor, null);
	assert.deepEqual((await ApiFixture.request(url + '/' + ids[0])).value, first.value.items[0]);
	assert.equal((await ApiFixture.request(url + '/' + ids[3])).status, 404);
	assert.deepEqual(render.mock.calls.map(call => call.arguments[0].length), [1, 2, 1]);

	const find = t.mock.method(mongoose.models.Snippet, 'find');
	const trash = await Libraries.trash(ctx);
	const query = find.mock.calls.find(call => call.arguments[0].state === 'trashed').result;
	assert.deepEqual(query.projection(), { library: 1, id: 1, title: 1, trigger: 1, revision: 1, expires_at: 1, _id: 0 });
	assert.ok(trash.some(row => row.id === ids[3] && row.name === 'page3'));
});

test('metadata pagination applies library sharing before taking the page', async () => {
	const account = new mongoose.Types.ObjectId();
	const user = new mongoose.Types.ObjectId();
	const other = new mongoose.Types.ObjectId();
	const group = new mongoose.Types.ObjectId();
	const ctx = { account: String(account), user: String(user), groups: [String(group)], role: 'member' };
	const libraries = await Library.insertMany([
		{ name: 'private', creator: other }, { name: 'own', creator: user },
		{ name: 'no grant', creator: other, shared: true }, { name: 'direct', creator: other, shared: true, members: [user] },
		{ name: 'group', creator: other, shared: true, groups: [group] }, { name: 'trash', creator: user, state: 'trashed' }
	].map(library => ({ account, state: 'active', ...library })));
	const first = await PublicApi.run('list_libraries', ctx, {}, {}, { limit: 2 });
	assert.deepEqual(first.items.map(row => row.name), ['own', 'direct']);
	const last = await PublicApi.run('list_libraries', ctx, {}, {}, { limit: 2, cursor: first.next_cursor });
	assert.deepEqual(last.items.map(row => row.name), ['group']);
	assert.equal(last.next_cursor, null);
	await mongoose.models.Snippet.insertMany(libraries.map(library => ({ account, library: library._id, id: library.name, state: 'active', revision: 1, content: { type: 'plain_text', version: 1, text: 'Searchable' } })));
	const found = await PublicApi.run('search_snippets', ctx, {}, {}, { q: 'searchable', limit: 2 });
	assert.deepEqual(found.items.map(item => item.library_name), ['direct', 'group']);
	assert.equal(found.next_cursor, 'group');
	const remaining = await PublicApi.run('search_snippets', ctx, {}, {}, { q: 'searchable', cursor: found.next_cursor, limit: 2 });
	assert.deepEqual(remaining.items.map(item => item.library_name), ['own']);
	assert.equal(remaining.next_cursor, null);
	const admin = await PublicApi.run('list_libraries', { ...ctx, role: 'admin' }, {}, {}, {});
	assert.deepEqual(admin.items.map(row => row.name), ['own', 'no grant', 'direct', 'group']);
	await assert.rejects(PublicApi.run('get_library', ctx, { id: String(libraries.at(-1)._id) }), /Library not found/);
});

test('pagination, atomic stale moves, Trash and restore preserve IDs', async () => {
	const library = ApiFixture.library;
	const rows = (await ApiFixture.request('/libraries/' + library.id + '/snippets')).value.items;
	const other = (await ApiFixture.request('/libraries', 'POST', { operation_id: randomUUID(), name: 'Destination' })).value.library;
	const batch = { operation_id: randomUUID(), action: 'move', source_library: library.id, destination_library: other.id, items: [{ id: rows[0].id, base_revision: 999 }] };
	assert.equal((await ApiFixture.request('/snippets/batch', 'POST', batch)).status, 409);
	batch.items[0].base_revision = rows[0].revision;
	assert.equal((await ApiFixture.request('/snippets/batch', 'POST', batch)).status, 200);
	assert.equal((await ApiFixture.request('/libraries/' + library.id + '/snippets')).value.items.length, 0);
	const moved = (await ApiFixture.request('/libraries/' + other.id + '/snippets')).value.items[0];
	const trashed = await ApiFixture.request('/trash/action', 'POST', { operation_id: randomUUID(), action: 'trash', target: { type: 'snippet', id: moved.id, library: other.id, revision: moved.revision } }); assert.equal(trashed.status, 200);
	const trash = (await ApiFixture.request('/trash')).value.items[0];
	assert.equal((await ApiFixture.request('/trash/action', 'POST', { operation_id: randomUUID(), action: 'restore', target: trash })).status, 200);
	assert.equal((await ApiFixture.request('/trash/purge', 'POST', { operation_id: randomUUID(), target: trash })).status, 409);
	const page = (await ApiFixture.request('/libraries?limit=1')).value; assert.equal(page.items.length, 1); assert.ok(page.next_cursor);
	assert.equal((await ApiFixture.request('/libraries?limit=1&cursor=' + page.next_cursor)).value.items.length, 1);
});
test('OAuth registration, account/resource binding, PKCE and refresh replay revocation', async () => {
	const client = await Auth.registerIntegration({ client_name: 'Test MCP', redirect_uris: ['https://example.test/callback'], token_endpoint_auth_method: 'none' });
	const verifier = Support.token();
	const request = { client_id: client.client_id, redirect_uri: client.redirect_uris[0], response_type: 'code', state: Support.token(), code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: Auth.apiResource(), scope: 'content:read', account: ApiFixture.owner.account };
	const redirect = new URL(await Auth.approveIntegration(ApiFixture.owner.user, request));
	const exchange = { grant_type: 'authorization_code', code: redirect.searchParams.get('code'), code_verifier: verifier, client_id: client.client_id, redirect_uri: request.redirect_uri, resource: request.resource };
	await assert.rejects(Auth.exchangeIntegration({ ...exchange, resource: Auth.mcpResource() }), /Invalid/);
	const token = await Auth.exchangeIntegration(exchange);
	await assert.rejects(Auth.exchangeIntegration(exchange), /Invalid/);
	const ctx = await Auth.integration('Bearer ' + token.access_token); assert.equal(ctx.account, ApiFixture.owner.account);
	await assert.rejects(Auth.integration('Bearer ' + token.access_token, Auth.mcpResource()), /invalid/);
	const refreshed = await Auth.exchangeIntegration({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: client.client_id, resource: request.resource });
	assert.ok(refreshed.access_token);
	await assert.rejects(Auth.exchangeIntegration({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: client.client_id, resource: request.resource }), /replay/);
	await assert.rejects(Auth.integration('Bearer ' + refreshed.access_token), /revoked/);
});
test('confidential manual OAuth clients require their one-time secret and stay account-bound', async () => {
	const client = await Auth.createOAuthClient(ApiFixture.owner, { client_name: 'Confidential client', client_uri: 'https://example.test/', redirect_uris: ['https://example.test/callback'], token_endpoint_auth_method: 'client_secret_post' });
	assert.ok(client.client_secret); assert.equal((await OAuthClient.findById(client.id).lean()).secret_hash, undefined);
	const verifier = Support.token(); const request = { client_id: client.client_id, redirect_uri: client.redirect_uris[0], response_type: 'code', state: Support.token(), code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: Auth.apiResource(), scope: 'content:read', account: ApiFixture.owner.account };
	const redirect = new URL(await Auth.approveIntegration(ApiFixture.owner.user, request)); const exchange = { grant_type: 'authorization_code', code: redirect.searchParams.get('code'), code_verifier: verifier, client_id: client.client_id, redirect_uri: request.redirect_uri, resource: request.resource };
	await assert.rejects(Auth.exchangeIntegration(exchange), /client secret/i); await assert.rejects(Auth.exchangeIntegration({ ...exchange, client_secret: 'wrong' }), /client secret/i);
	assert.ok((await Auth.exchangeIntegration({ ...exchange, client_secret: client.client_secret })).access_token);
	await assert.rejects(Auth.approveIntegration(ApiFixture.outsider.user, { ...request, account: ApiFixture.outsider.account }), /another account/);
	const member = await ApiFixture.user(ApiFixture.owner.account, 'member'); await assert.rejects(Auth.createOAuthClient(member, { client_name: 'Denied', redirect_uris: ['https://example.test/member'], token_endpoint_auth_method: 'none' }), /admin access/i);
});
test('manual OAuth client deletion rolls back on failure and fences pending code exchanges', async t => {
	const owner = ApiFixture.owner;
	const client = await Auth.createOAuthClient(owner, { client_name: 'Removal test', redirect_uris: ['https://example.test/callback'], token_endpoint_auth_method: 'none' });
	const verifier = Support.token();
	const request = { client_id: client.client_id, redirect_uri: client.redirect_uris[0], response_type: 'code', state: Support.token(), code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: Auth.apiResource(), scope: 'content:read', account: owner.account };
	const exchange = async () => ({ grant_type: 'authorization_code', code: new URL(await Auth.approveIntegration(owner.user, request)).searchParams.get('code'), code_verifier: verifier, client_id: client.client_id, redirect_uri: request.redirect_uri, resource: request.resource });
	const token = await Auth.exchangeIntegration(await exchange());
	const pending = await exchange();
	const fail = t.mock.method(IntegrationToken, 'deleteMany', async () => { throw new Error('Token cleanup unavailable'); });
	await assert.rejects(Auth.deleteOAuthClient(owner, client.id), /Token cleanup unavailable/);
	fail.mock.restore();
	assert.ok(await OAuthClient.exists({ _id: client.id }));
	assert.ok(await Auth.integration('Bearer ' + token.access_token));
	const authenticate = Auth.authenticateOAuthClient;
	t.mock.method(Auth, 'authenticateOAuthClient', async body => {
		const authenticated = await authenticate(body);
		await Auth.deleteOAuthClient(owner, client.id);
		return authenticated;
	});
	await assert.rejects(Auth.exchangeIntegration(pending), /Unregistered client/);
	assert.equal(await Integration.countDocuments({ client: client.client_id, revoked: false }), 0);
	await assert.rejects(Auth.integration('Bearer ' + token.access_token), error => error.status === 401);
});
test('personal-token migration is repeatable and normalizes legacy grants', async () => {
	const legacy = await Integration.create({ account: ApiFixture.owner.account, user: ApiFixture.owner.user, name: 'Legacy', kind: 'pat', scopes: ['content:read'], hash: Support.hash(Support.token()), expires: new Date(Date.now() + 86400000) });
	await Migration.deleteOne({ key: 'mailtwine-tokens-v1' }); await StorageMigration.tokens(); await StorageMigration.tokens();
	const migrated = await Integration.findById(legacy._id).lean(); assert.deepEqual(migrated.scopes, Auth.scopes); assert.equal(migrated.expires, null);
});
test('revocation and member removal invalidate integrations', async () => {
	const { token, grant } = await Auth.createIntegration(ApiFixture.outsider, { name: 'Revoke', scopes: ['content:read'] });
	await Integration.updateOne({ _id: grant._id }, { $set: { revoked: true } });
	await assert.rejects(Auth.integration('Token ' + token), /revoked/);
	const fresh = (await Auth.createIntegration(ApiFixture.outsider, { name: 'Removed', scopes: ['content:read'] })).token;
	await Member.deleteOne({ account: ApiFixture.outsider.account, user: ApiFixture.outsider.user });
	await assert.rejects(Auth.integration('Token ' + fresh), /denied/);
});
test('OpenAPI catalog covers every route and mutation has operation ID', () => {
	const docs = Object.values(spec.paths).flatMap(path => Object.values(path));
	const member = spec.paths['/team/members/{id}'].patch.requestBody.content['application/json'];
	assert.equal(member.example.role, 'member');
	assert.equal(member.schema.example.role, 'member');
	assert.match(member.schema.properties.role.description, /removes the member/);
	const direct = ['upload_asset', 'asset_presence', 'download_asset', 'cache_remote_asset', 'refresh_remote_asset', 'export_library_bundle', 'import_library_bundle'];
	assert.deepEqual(docs.map(doc => doc.operationId).sort(), [...operations.map(operation => operation.id), ...direct].sort());
	for (const operation of operations.filter(operation => operation.mutation)) assert.ok(ApiSchema.body(operation).required.includes('operation_id'));
});

test('MCP delegation enforces its secret and audience and follows grant revocation', async () => {
	const client = await Auth.registerIntegration({ client_name: 'Delegate', redirect_uris: ['https://example.test/callback'], token_endpoint_auth_method: 'none' });
	const verifier = Support.token();
	const request = { client_id: client.client_id, redirect_uri: client.redirect_uris[0], response_type: 'code', state: Support.token(), code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: Auth.mcpResource(), scope: 'content:read', account: ApiFixture.owner.account };
	const approval = new URL(await Auth.approveIntegration(ApiFixture.owner.user, request));
	const access = await Auth.exchangeIntegration({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: request.redirect_uri, resource: request.resource, code_verifier: verifier, code: approval.searchParams.get('code') });
	await assert.rejects(Auth.integration('Bearer ' + access.access_token), /invalid/);
	const url = ApiFixture.base + '/integrations/delegate';
	assert.equal((await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + access.access_token, 'X-MCP-Secret': 'wrong' } })).status, 401);
	const delegated = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + access.access_token, 'X-MCP-Secret': process.env.JWT_SECRET } });
	assert.equal(delegated.status, 200);
	const bridge = await delegated.json(); const ctx = await Auth.integration('Bearer ' + bridge.access_token); assert.deepEqual(ctx.scopes, ['content:read']);
	assert.equal(bridge.expires_in, 60);
	await Integration.updateOne({ _id: ctx.credential }, { $set: { revoked: true } });
	await assert.rejects(Auth.integration('Bearer ' + bridge.access_token), /revoked/);
});

test('the write response documents snippet IDs separately from conflict IDs', () => {
	const response = ApiSchema.response({ id: 'update_snippet' });
	assert.equal(response.properties.conflict_snippets.items.type, 'string');
	const validate = new Ajv({ strict: false }).compile(response);
	assert.ok(validate({ conflicts: ['conflict-id'], conflict_snippets: ['snippet-id'] }));
	assert.equal(validate({ conflicts: ['conflict-id'], conflict_snippets: [123] }), false);
});

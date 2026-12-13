import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mongoose, User, Account, Library, Snippet, SnippetAsset, Conflict, Change, Operation, UsageEvent, Device, Member, PersonalAbbreviation } from '../model/index.js';
import { Libraries } from '../services/libraries.js';
import Ajv from 'ajv';
import { ApiSchema } from '../api/openapi.js';
import { PublicApi } from '../api/public.js';
import { Statistics } from '../services/statistics.js';
import { Assets } from '../services/assets.js';
import { RichText } from '../services/rich_text.js';
import { Support, Yaml } from '../services/support.js';
import { AccountAccess } from '../services/account_access.js';
import { AdminAccounts } from '../services/admin_accounts.js';
import { WhiteLabel } from '../services/white_label.js';

class Fixture {
	static ctx = { account: '0123456789abcdef01234567', user: '1123456789abcdef01234567', role: 'owner', groups: [] };
	static library = { _id: '2123456789abcdef01234567', account: Fixture.ctx.account, creator: Fixture.ctx.user, state: 'active', shared: false, members: [], groups: [], revision: 1 };
	static image() { return { content: { version: 2, type: 'rich_text', markdown: '![](https://example.test/image.png)' } }; }
	static query(rows) { return { session() { return this; }, read() { return this; }, select() { return this; }, sort() { return this; }, lean() { return this; }, then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject) }; }
	static transaction(t) {
		t.mock.method(mongoose.connection, 'transaction', async action => action({ inTransaction: () => true }));
		t.mock.method(Account, 'updateOne', async () => ({ matchedCount: 1 }));
		t.mock.method(Support, 'context', async () => Fixture.ctx);
		t.mock.method(Operation, 'findOne', () => Fixture.query(null));
		t.mock.method(Operation, 'create', async () => []);
	}
}
test('pending domain cleanup cannot discover a domain verified during provider lookup', async t => {
	let verified = false;
	const account = { _id: Fixture.ctx.account, white_label: { hostname: 'pending.example.test' } };
	t.mock.method(WhiteLabel, 'mutation', async (id, action, team, purge) => { assert.equal(id, account._id); assert.equal(team, false); assert.equal(purge, true); return action(account); });
	t.mock.method(WhiteLabel, 'saveState', async (current, state) => ({ ...current, white_label: { ...current.white_label, ...state } }));
	const options = { listHostnames: async hostname => { verified = true; return [{ id: 'new-owner', hostname, custom_metadata: { catalog: 'typerelay' } }]; }, deleteHostname: async () => assert.fail('new owner domain deleted') };
	await AdminAccounts.removeDomain({ _id: Fixture.ctx.account, white_label: { hostname: 'pending.example.test' } }, options);
	assert.equal(verified, false, 'pending accounts must never discover provider resources');
});

test('device token and member lookup indexes match authentication queries', () => {
	for (const key of ['access', 'refresh']) assert.ok(Device.schema.indexes().some(([fields, options]) => fields[key] === 1 && options.sparse));
	assert.ok(Member.schema.indexes().some(([fields]) => fields.user === 1 && Object.keys(fields).length === 1));
});
for (const shape of ['create', 'upload', 'move', 'resolve', 'wrapped']) test(`${shape}: failed image fetch is not retried inside a transaction`, async t => {
	const value = Fixture.image(); const input = shape === 'create' ? { snippets: [value] } : shape === 'upload' ? { changes: [{ value }] } : shape === 'move' ? { items: [{ value }] } : { value };
	const body = shape === 'wrapped' ? { operation: 'update_snippet', params: {}, body: input } : input;
	t.mock.method(Operation, 'findOne', () => Fixture.query(null));
	t.mock.method(Assets, 'remote', async (ctx, url, session) => { assert.equal(session, null); throw new Error('fetch failed'); });
	t.mock.method(mongoose.connection, 'transaction', async () => assert.fail('transaction started'));
	await assert.rejects(Libraries.mutate(Fixture.ctx, randomUUID(), body, () => assert.fail('action ran')), /fetch failed/);
	assert.equal(Assets.remote.mock.callCount(), 1); assert.equal(mongoose.connection.transaction.mock.callCount(), 0);
});
test('prepared images preserve operation fingerprints and idempotent retries', async t => {
	Fixture.transaction(t); const value = Fixture.image(); const body = { snippets: [value] }; const serialized = JSON.stringify(body); let stored; let actions = 0;
	t.mock.method(Assets, 'remote', async (ctx, url, session) => { assert.equal(session, null); return { id: 'a'.repeat(64) }; });
	t.mock.method(Operation, 'findOne', () => Fixture.query(stored));
	t.mock.method(Operation, 'create', async rows => { [stored] = rows; });
	const operation = randomUUID(); const action = async (ctx, session) => { actions++; assert.match((await Libraries.prepared(ctx, value, session)).content.markdown, /typerelay-asset:/); return { ok: true }; };
	assert.deepEqual(await Libraries.mutate(Fixture.ctx, operation, body, action), { ok: true });
	assert.deepEqual(await Libraries.mutate(Fixture.ctx, operation, body, action), { ok: true });
	assert.equal(JSON.stringify(body), serialized); assert.equal(actions, 1); assert.equal(Assets.remote.mock.callCount(), 1);
});
test('YAML creation prepares parsed images before the action', async t => {
	Fixture.transaction(t); const entry = { type: 'rich_text', replace: '![](https://example.test/image.png)' }; const body = { yaml: 'source' };
	t.mock.method(Yaml, 'run', async () => ({ matches: [entry] })); t.mock.method(Assets, 'remote', async () => ({ id: 'a'.repeat(64) }));
	await Libraries.mutate(Fixture.ctx, randomUUID(), body, async (ctx, session) => { assert.match((await Libraries.prepared(ctx, body[Libraries.preparedYaml][0], session)).content.markdown, /typerelay-asset:/); return {}; });
	assert.equal(body.yaml, 'source'); assert.equal(Assets.remote.mock.callCount(), 1);
});
test('bundle import stages parsed snippets while retaining the archive fingerprint', async t => {
	Fixture.transaction(t); const value = Fixture.image(); const bundle = { snippets: [value] }; const body = { bundle: 'archive-hash' };
	t.mock.method(Assets, 'remote', async (ctx, url, session) => { assert.equal(session, null); return { id: 'a'.repeat(64) }; });
	t.mock.method(Operation, 'create', async ([operation]) => { assert.equal(operation.fingerprint, Support.hash(JSON.stringify(body))); });
	await Libraries.mutate(Fixture.ctx, randomUUID(), body, async (ctx, session) => { assert.match((await Libraries.prepared(ctx, value, session)).content.markdown, /typerelay-asset:/); return {}; }, { input: bundle });
	assert.equal(Assets.remote.mock.callCount(), 1);
});
for (const wrapped of [false, true]) test(`import stages selected images for ${wrapped ? 'API' : 'web'} callers`, async t => {
	Fixture.transaction(t); const input = { selected: [{ key: 'one' }] }; const body = wrapped ? { operation: 'commit_import', params: { format: 'yaml' }, body: input } : input;
	t.mock.method(Libraries, 'previewImport', async () => ({ entries: [{ key: 'one', ...Fixture.image() }, { key: 'two', ...Fixture.image() }] }));
	t.mock.method(Assets, 'remote', async () => ({ id: 'a'.repeat(64) }));
	await Libraries.mutate(Fixture.ctx, randomUUID(), body, async () => { assert.match(input[Libraries.importPreview].entries[0].content.markdown, /typerelay-asset:/); return {}; }, wrapped ? {} : { format: 'yaml' });
	assert.equal(Assets.remote.mock.callCount(), 1);
});
test('local conflict images prepare before the transaction', async t => {
	Fixture.transaction(t); const input = { choice: 'local' };
	t.mock.method(Conflict, 'findOne', () => Fixture.query({ library: Fixture.library._id, local: Fixture.image() })); t.mock.method(Libraries, 'get', async () => Fixture.library);
	t.mock.method(Assets, 'remote', async (ctx, url, session) => { assert.equal(session, null); return { id: 'a'.repeat(64) }; });
	await Libraries.mutate(Fixture.ctx, randomUUID(), { operation: 'resolve_conflict', params: { id: Fixture.library._id }, body: input }, async () => { assert.match(input[Libraries.conflictValue].content.markdown, /typerelay-asset:/); return {}; });
	assert.equal(Assets.remote.mock.callCount(), 1);
});
test('invalid import selection is rejected before staging any images', async t => {
	Fixture.transaction(t);
	t.mock.method(Libraries, 'previewImport', async () => ({ entries: [{ key: 'one', ...Fixture.image() }, { key: 'two', trigger: 'valid' }] }));
	t.mock.method(Assets, 'remote', async () => assert.fail('image staged'));
	const body = { selected: [{ key: 'one' }, { key: 'two', trigger: '#' }] };
	await assert.rejects(Libraries.mutate(Fixture.ctx, randomUUID(), body, () => assert.fail('action ran'), { format: 'yaml' }), /Invalid abbreviation/);
});
test('missed preflight cannot fetch images while holding a transaction', async t => {
	t.mock.method(Assets, 'remote', async () => assert.fail('remote fetched')); t.mock.method(Assets, 'put', async () => assert.fail('embedded image prepared'));
	for (const markdown of ['![](https://example.test/a)', '![](data:image/png;base64,AAAA)']) await assert.rejects(RichText.prepare(Fixture.ctx, { version: 2, type: 'rich_text', markdown }, {}), /before starting/);
});
test('usage batches discard invalid IDs/dates, deduplicate, and insert once per transaction attempt', async t => {
	const valid = { event_id: randomUUID(), library: Fixture.library._id, snippet: 'snippet-one', occurred_at: new Date().toISOString(), action: 'copy', client: 'web', characters: 5 };
	const invalid = [{ ...valid, event_id: randomUUID(), library: 'bad' }, ...[null, false, {}, 'invalid', '9999-01-01'].map(occurred_at => ({ ...valid, event_id: randomUUID(), occurred_at }))];
	const invalidIds = [null, false, {}, ['abcdefghijklmnop'], 1234567890123456].map(event_id => ({ ...valid, event_id }));
	t.mock.method(Library, 'find', () => Fixture.query([Fixture.library])); t.mock.method(Snippet, 'find', () => Fixture.query([{ id: valid.snippet, library: valid.library }])); t.mock.method(UsageEvent, 'find', () => Fixture.query([]));
	t.mock.method(UsageEvent, 'insertMany', async rows => { assert.equal(rows.length, 1); assert.equal(rows[0].account, Fixture.ctx.account); });
	t.mock.method(AccountAccess, 'write', async (id, action) => { const session = { inTransaction: () => true }; await action(session); return action(session); });
	assert.deepEqual(await Statistics.ingest(Fixture.ctx, { events: [...invalid, ...invalidIds, valid, valid] }), { accepted: [valid.event_id, valid.event_id], discarded: invalid.map(event => event.event_id) });
	assert.equal(UsageEvent.insertMany.mock.callCount(), 2); assert.equal(Library.find.mock.callCount(), 2); assert.equal(Snippet.find.mock.callCount(), 2);
});
test('resolved conflicts no longer retain image binaries', async t => {
	t.mock.method(Snippet, 'find', () => Fixture.query([]));
	t.mock.method(Conflict, 'find', filter => { assert.equal(filter.resolved, false); return Fixture.query([{ local: { content: { type: 'rich_text', assets: ['live'] } } }]); });
	t.mock.method(SnippetAsset, 'deleteMany', async filter => { assert.deepEqual(filter.$and[1], { id: { $nin: ['live'] } }); });
	await Libraries.cleanupAssets(Fixture.ctx.account, {}, { updatedAt: { $lte: new Date() } });
});
test('nightly cleanup selects accounts with expired trash or images', async t => {
	for (const model of [Library, Snippet]) t.mock.method(model, 'distinct', async (field, filter) => { assert.equal(filter.state, 'trashed'); assert.ok(filter.expires_at.$lte instanceof Date); return [Fixture.ctx.account]; });
	t.mock.method(SnippetAsset, 'distinct', async (field, filter) => { assert.ok(filter.updatedAt.$lte instanceof Date); return []; });
	t.mock.method(Account, 'find', filter => { assert.deepEqual(filter._id.$in, [Fixture.ctx.account]); return Fixture.query([]); });
	assert.deepEqual(await Libraries.cleanup(), { libraries: 0, snippets: 0, failed: 0 });
});
test('history pruning and cursor expiry share the change transaction', async t => {
	const session = {}; const sequence = Support.changeHistory + 10;
	t.mock.method(Account, 'findOneAndUpdate', () => Fixture.query({ sequence, sync_history_version: 1 }));
	t.mock.method(Account, 'updateOne', async (filter, update, options) => { assert.equal(update.$max.sync_floor, 10); assert.equal(options.session, session); });
	t.mock.method(Change, 'create', async () => []); t.mock.method(Change, 'deleteMany', async (filter, options) => { assert.deepEqual(filter.sequence, { $lte: 10 }); assert.equal(options.session, session); });
	assert.equal(await Support.change(Fixture.ctx.account, Fixture.library._id, 'snippets', session), sequence);
});
for (const cursor of [0, 1, 50, 100, 101]) test(`sync cursor ${cursor} uses a full snapshot only when needed`, async t => {
	Fixture.transaction(t); t.mock.method(Account, 'findById', () => Fixture.query({ sequence: 100, sync_history_version: 1, sync_floor: 50 })); t.mock.method(Change, 'find', () => Fixture.query([]));
	t.mock.method(Library, 'find', filter => Fixture.query(filter.state === 'purged' ? [] : [Fixture.library]));
	t.mock.method(Snippet, 'find', filter => { if (filter.state === 'purged') assert.deepEqual(filter.purge_sequence, cursor > 0 && cursor >= 50 && cursor <= 100 ? { $gt: cursor, $lte: 100 } : undefined); return Fixture.query([]); });
	t.mock.method(Conflict, 'find', () => Fixture.query([])); t.mock.method(Libraries, 'trash', async () => []);
	const result = await Libraries.download(Fixture.ctx, cursor);
	assert.equal(result.resync, cursor === 1 || cursor === 101); assert.equal(result.libraries.length, cursor === 0 || cursor === 1 || cursor === 101 ? 1 : 0);
});
test('helper failure does not spawn a process per entry', async t => {
	t.mock.method(Yaml, 'each', async () => { throw new Error('helper unavailable'); }); t.mock.method(Yaml, 'validate', async () => assert.fail('per-entry fallback ran'));
	await assert.rejects(Libraries.failures([{ replace: 'one' }, { replace: 'two' }]), /helper unavailable/); assert.equal(Yaml.each.mock.callCount(), 1);
});

test('personal state skips empty overrides and queries only their accessible snippet IDs', async t => {
	const overrides = [];
	t.mock.method(PersonalAbbreviation, 'find', () => Fixture.query(overrides));
	t.mock.method(Library, 'find', () => assert.fail('library visibility is already available'));
	t.mock.method(Snippet, 'find', filter => {
		assert.deepEqual(filter.id.$in, ['kept', 'removed']);
		assert.deepEqual(filter.library.$in, [Fixture.library._id]);
		assert.equal(filter.state.$ne, 'purged');
		return Fixture.query([{ id: 'kept' }]);
	});
	assert.deepEqual(await Libraries.personalState(Fixture.ctx), []);
	overrides.push({ snippet: 'kept' }, { snippet: 'removed' });
	assert.deepEqual(await Libraries.personalState(Fixture.ctx, null, [Fixture.library]), [overrides[0]]);
});

test('HTML and RTF commands stay literal until reviewed, ordinary rich text keeps formatting', async () => {
	const source = { folders: [{ name: 'Source', snippets: [
		{ shortcut: 'day', html: '<p>Hello &#123;&#123;date}}</p>' },
		{ shortcut: 'who', body: String.raw`{\rtf1 Hello \{\{name\}\}}` },
		{ shortcut: 'key', html: '<p>Hello {{key:enter}}</p>' },
		{ shortcut: 'safe', html: '<p>Hello <b>world</b></p>' }
	] }] };
	const { entries } = await Libraries.previewImport('textblaze', { source });
	for (const [index, marker] of ['date', 'name', 'key:enter'].entries()) {
		const item = entries[index];
		assert.equal(item.error, undefined);
		assert.equal(item.trigger, null);
		assert.equal(item.review, true);
		assert.equal(item.content.type, 'code');
		assert.equal(item.content.text.trim(), 'Hello {{' + marker + '}}');
	}
	assert.equal(entries[3].trigger, 'safe');
	assert.equal(entries[3].content.type, 'rich_text');
	assert.equal(entries[3].content.text, 'Hello world');
});

test('usage keeps valid long snippet IDs through the creation limit', () => {
	const event = { event_id: randomUUID(), library: Fixture.library._id, occurred_at: Date.now(), action: 'copy', client: 'web', characters: 1 };
	for (const length of [100, 101, 128]) assert.equal(Statistics.event({ ...event, snippet: 'x'.repeat(length) }).snippet.length, length);
	assert.throws(() => Statistics.event({ ...event, snippet: 'x'.repeat(129) }), /Invalid snippet ID/);
});

test('forms fetch one record and only the metadata used by that form', async t => {
	const previous = process.env.NODE_ENV;
	process.env.NODE_ENV = 'test';
	t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
	const { Server } = await import('../app.js');
	const { Team } = await import('../services/team.js');
	const library = { ...Fixture.library, name: 'Here', shared: true };
	const ctx = { ...Fixture.ctx, entitlements: { capabilities: { sharing: true } } };
	const snippet = { id: 'test-snippet-001', content: { version: 1, type: 'plain_text', text: 'Hello' } };
	t.mock.method(Library, 'findOne', () => Fixture.query(library));
	t.mock.method(Library, 'find', () => Fixture.query([library, { ...library, _id: 'other', name: 'Other' }, { ...library, _id: 'private', creator: 'another', shared: false }]));
	t.mock.method(Snippet, 'find', () => assert.fail('read the full snippet list'));
	t.mock.method(Snippet, 'findOne', filter => { assert.equal(filter.library, library._id); assert.equal(filter.id, snippet.id); return Fixture.query(snippet); });
	t.mock.method(PersonalAbbreviation, 'findOne', () => Fixture.query(null));
	t.mock.method(Team, 'list', async () => ({ members: [], groups: [] }));
	const render = async (kind, id) => {
		let html;
		await Server.form({ params: { kind }, ctx, query: { library: library._id, snippet: id } }, { render(view, data) { html = Support.render('./views/' + view + '.pug', data); } });
		return html;
	};
	await render('snippet');
	assert.equal(Snippet.findOne.mock.callCount(), 0);
	assert.match(await render('personal', snippet.id), /personal-trigger/);
	assert.equal(Library.find.mock.callCount(), 0);
	const html = await render('snippet', snippet.id);
	assert.match(html, /Hello/);
	assert.match(html, /Other/);
	assert.doesNotMatch(html, /value="private"/);
	assert.match(await render('move'), /Other/);
	assert.equal(Team.list.mock.callCount(), 0);
	await render('library');
	assert.equal(Team.list.mock.callCount(), 1);
	assert.equal(Library.find.mock.callCount(), 2);
	assert.equal(Snippet.findOne.mock.callCount(), 2);
});

test('v3 resolution requires the reviewed library even when a destination has the same revision', async t => {
	const validate = new Ajv({ strict: false }).compile(ApiSchema.body({ id: 'resolve_conflict', mutation: true }));
	const body = { operation_id: randomUUID(), base_revision: 1, choice: 'server' };
	assert.equal(validate(body), false);
	assert.equal(validate.errors[0].params.missingProperty, 'base_library');
	const { _id: id } = Fixture.library;
	t.mock.method(Conflict, 'findOne', () => Fixture.query({ _id: id, library: id }));
	t.mock.method(Libraries, 'get', async () => Fixture.library);
	t.mock.method(Conflict, 'deleteOne', async () => {});
	const resolve = base_library => PublicApi.run('resolve_conflict', Fixture.ctx, { id }, { ...body, base_library }, {}, {});
	await assert.rejects(resolve(Fixture.ctx.account), /Library changed/);
	assert.equal(Conflict.deleteOne.mock.callCount(), 0);
	assert.equal(validate({ ...body, base_library: id }), true);
	assert.equal((await resolve(id)).resolved, id);
});

test('missing SnippetsLab folders share one fallback and the active limit is checked before creating libraries', async t => {
	const contents = { snippets: ['missing1', 'missing2', ''].map(folder => ({ folder, fragments: [{ content: 'Text' }] })) };
	const preview = await Libraries.snippetsLab({ contents });
	assert.deepEqual(preview.entries.map(entry => entry.folder), ['', '', '']);
	assert.equal(preview.warnings.length, 1);
	const active = Array.from({ length: 255 }, () => ({ snippets: [] }));
	t.mock.method(Libraries, 'list', async () => active);
	t.mock.method(Library, 'find', () => Fixture.query([]));
	const create = t.mock.method(Libraries, 'create', async (ctx, body) => body);
	t.mock.method(Libraries, 'validateVisible', async () => {});
	const body = { [Libraries.importPreview]: preview, selected: preview.entries.map(({ key }) => ({ key })) };
	const result = await Libraries.commitImport(Fixture.ctx, 'snippetslab', body, {});
	assert.equal(result.libraries.length, 1);
	assert.equal(result.libraries[0].snippets.length, 3);
	active.push({ snippets: [] });
	await assert.rejects(Libraries.commitImport(Fixture.ctx, 'snippetslab', body, {}), /Active libraries exceed/);
	assert.equal(create.mock.callCount(), 1);
});

test('SnippetsLab rejects malformed nested records as invalid input', async () => {
	for (const contents of [{ folders: [null], snippets: [] }, { snippets: [null] }, { snippets: [{ fragments: [null] }] }]) {
		await assert.rejects(Libraries.snippetsLab({ contents }), error => error.status === 400);
	}
});

test('unconfirmed account cleanup advances past failures and retries them only on another run', async t => {
	const users = Array.from({ length: 50 }, (_, index) => ({ _id: index + 1 }));
	const seen = [];
	t.mock.method(User, 'find', filter => ({
		select() { return this; },
		sort(order) { assert.deepEqual(order, { _id: 1 }); return this; },
		limit(count) { return { lean: async () => users.filter(user => user._id > (filter._id?.$gt || 0)).slice(0, count) }; },
	}));
	t.mock.method(mongoose.connection, 'transaction', async action => action({}));
	t.mock.method(User, 'findOneAndUpdate', ({ _id }) => {
		seen.push(_id);
		if (_id <= 25) throw new Error('Retry this account');
		return { lean: async () => null };
	});
	t.mock.method(console, 'error', () => {});
	assert.deepEqual(await AdminAccounts.expireUnconfirmed(), { checked: 50, deleted: 0, kept: 0, failed: 25 });
	assert.deepEqual(seen, users.map(user => user._id));
});

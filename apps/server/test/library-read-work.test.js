import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mongoose, Account, Change, Conflict, Library, PersonalAbbreviation, Snippet, SnippetAsset } from '../model/index.js';
import { Libraries } from '../services/libraries.js';
import { Support } from '../services/support.js';

const ctx = { account: 'account', user: 'viewer', role: 'member', groups: ['viewers'] };
const library = (_id, fields = {}) => ({ _id, account: ctx.account, creator: ctx.user, name: _id, state: 'active', members: [], groups: [], ...fields });
const query = value => ({ select() { return this; }, session() { return this; }, read() { return this; }, lean() { return this; }, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });

test('web search batches active readable snippets in list order and stops at the truncation match', async t => {
	const group = library('group', { name: 'Needle group', creator: 'owner', shared: true, groups: ['viewers'] });
	const privateLibrary = library('private');
	const visible = [group, privateLibrary, ...Array.from({ length: 31 }, (_, index) => library('later-' + index))];
	const libraries = [library('hidden', { creator: 'owner' }), ...visible];
	let seen = 0;
	t.mock.method(Library, 'find', filter => {
		assert.deepEqual(filter, { account: ctx.account, state: 'active' });
		return query(libraries);
	});
	t.mock.method(Libraries, 'hydrate', () => assert.fail('Search must not hydrate libraries'));
	t.mock.method(Libraries, 'triggerCounts', () => assert.fail('Search does not need collision counts'));
	t.mock.method(PersonalAbbreviation, 'find', filter => {
		assert.deepEqual(filter, { account: ctx.account, user: ctx.user });
		return query([{ snippet: 'replaced', trigger: 'needle-custom' }, { snippet: 'masked', trigger: 'overridden' }, { snippet: 'fallback', trigger: null }, { snippet: 'private', trigger: 'needle-private' }]);
	});

	const markdown = '**NEEDLE** ' + 'a'.repeat(240);
	const snippets = new Map([
		[group._id, [
			{ id: 'masked', trigger: 'needle-hidden', content: { type: 'plain_text', text: '' }, updatedAt: 3 },
			{ id: 'replaced', trigger: 'old', content: { type: 'plain_text', text: '' }, updatedAt: 2 },
			{ id: 'rich', title: 'Rich', content: { type: 'rich_text', markdown, text: 'Rendered text' }, updatedAt: 1, position: 3 },
			{ id: 'fallback', trigger: 'needle-default', content: { type: 'code', text: 'source' }, updatedAt: 1, position: 2 },
		]],
		[privateLibrary._id, [
			{ id: 'private', trigger: 'old', content: { type: 'plain_text', text: '' }, updatedAt: 2 },
			...Array.from({ length: 70 }, (_, position) => ({ id: 'plain-' + position, title: position === 0 ? 'Needle title' : '', content: { type: 'plain_text', text: position === 0 ? 'title preview' : 'needle preview' }, updatedAt: 1, position })),
		]],
	]);
	const find = t.mock.method(Snippet, 'find', filter => {
		assert.deepEqual(filter, { account: ctx.account, library: { $in: visible.slice(0, 32).map(row => row._id) }, state: 'active' });
		const rows = [...snippets].flatMap(([library, entries]) => entries.map(({ content, ...row }) => ({ library, ...row, get content() { seen++; return content; } })));
		return {
			select(fields) { assert.deepEqual(new Set(fields.split(' ')), new Set('library id title trigger content.type content.markdown content.text -_id'.split(' '))); return this; },
			sort(order) {
				assert.deepEqual(Object.entries(order), [['updatedAt', -1], ['position', 1], ['id', 1]]);
				rows.sort((a, b) => b.updatedAt - a.updatedAt || a.position - b.position || a.id.localeCompare(b.id));
				return this;
			},
			async lean() { return rows; },
		};
	});
	const hits = await Libraries.search(ctx, 'needle', 61);
	assert.deepEqual(hits.slice(0, 5), [
		{ library: 'group', title: 'Needle group', name: 'Library' },
		{ library: 'group', snippet: 'replaced', title: 'needle-custom', name: 'Needle group', preview: '' },
		{ library: 'group', snippet: 'fallback', title: 'needle-default', name: 'Needle group', preview: 'source' },
		{ library: 'group', snippet: 'rich', title: 'Rich', name: 'Needle group', preview: markdown.slice(0, 240) },
		{ library: 'private', snippet: 'plain-0', title: 'Needle title', name: 'private', preview: 'title preview' },
	]);
	assert.equal(hits.length, 61);
	assert.equal(hits.at(-1).snippet, 'plain-56');
	assert.equal(seen, 62);
	assert.equal(find.mock.callCount(), 1);
});

test('image cleanup projects reference fields and retains current, trashed and conflict assets', async t => {
	const session = {};
	const rich = (...assets) => ({ type: 'rich_text', assets });
	const snippetRows = [{ content: rich('active') }, { content: rich('trashed') }, { content: { type: 'code', assets: ['unrelated'] } }];
	const conflictRows = [
		{ local: rich('flat-local'), base: { content: rich('nested-base') }, server: rich('flat-server') },
		{ local: { content: rich('nested-local') }, base: rich('flat-base'), server: { content: rich('nested-server') } },
	];
	const ids = ['active', 'trashed', 'flat-local', 'nested-base', 'flat-server', 'nested-local', 'flat-base', 'nested-server'];
	t.mock.method(Snippet, 'find', filter => {
		assert.deepEqual(filter, { account: ctx.account, state: { $ne: 'purged' } });
		return { ...query(snippetRows), select(fields) { assert.deepEqual(new Set(fields.split(' ')), new Set(['content.type', 'content.assets', '-_id'])); return this; } };
	});
	t.mock.method(Conflict, 'find', filter => {
		assert.deepEqual(filter, { account: ctx.account, resolved: false });
		return {
			...query(conflictRows),
			select(fields) {
				const expected = ['local', 'base', 'server'].flatMap(key => ['type', 'assets', 'content.type', 'content.assets'].map(path => key + '.' + path));
				assert.deepEqual(new Set(fields.split(' ')), new Set([...expected, '-_id']));
				return this;
			},
		};
	});
	const filter = { id: { $in: [...ids, 'unrelated', 'unused'] }, updatedAt: { $lte: new Date(0) } };
	const remove = t.mock.method(SnippetAsset, 'deleteMany', async (selector, options) => {
		assert.equal(selector.account, ctx.account);
		assert.equal(selector.$and[0], filter);
		assert.deepEqual(new Set(selector.$and[1].id.$nin), new Set(ids));
		assert.deepEqual(options, { session });
	});
	await Libraries.cleanupAssets(ctx.account, session, filter);
	assert.equal(remove.mock.callCount(), 1);
});

test('cleanup skips purge for image-only accounts and sweeps images after a trash failure', async t => {
	const calls = [];
	t.mock.method(Library, 'distinct', async () => ['trash-only', 'both']);
	t.mock.method(Snippet, 'distinct', async () => ['both']);
	t.mock.method(SnippetAsset, 'distinct', async () => ['image-only', 'both']);
	t.mock.method(Account, 'find', filter => {
		assert.deepEqual(filter._id.$in, ['trash-only', 'both', 'image-only']);
		return query(['trash-only', 'both', 'image-only'].map(_id => ({ _id })));
	});
	t.mock.method(Libraries, 'purgeExpired', async (id, summary) => {
		calls.push(['purge', id]);
		if (id === 'both') throw new Error('Synthetic trash failure');
		summary.libraries++;
	});
	t.mock.method(Libraries, 'sweepAssets', async id => { calls.push(['sweep', id]); });
	t.mock.method(console, 'error', () => {});
	assert.deepEqual(await Libraries.cleanup(), { libraries: 1, snippets: 0, failed: 1 });
	assert.deepEqual(calls, [['purge', 'trash-only'], ['purge', 'both'], ['sweep', 'both'], ['sweep', 'image-only']]);
});

test('incremental sync reuses the library snapshot for visible Trash entries', async t => {
	const expires = new Date(Date.now() + 60000);
	const privateLibrary = library('private');
	const trashed = library('trashed', { state: 'trashed', expires_at: expires, revision: 3 });
	const hidden = library('hidden', { creator: 'owner', state: 'trashed', expires_at: expires });
	const readonly = library('readonly', { creator: 'owner', shared: true, groups: ctx.groups });
	const session = { inTransaction: () => true };
	const snippet = { library: 'private', id: 'snippet', title: '', trigger: 'recover', revision: 2, expires_at: expires };
	t.mock.method(Support, 'context', async () => ctx);
	t.mock.method(mongoose.connection, 'transaction', action => action(session));
	t.mock.method(Account, 'findById', () => query({ sequence: 1, sync_history_version: 1 }));
	t.mock.method(Change, 'find', () => query([]));
	const findLibraries = t.mock.method(Library, 'find', filter => {
		assert.deepEqual(filter, { account: ctx.account, state: { $ne: 'purged' } });
		return query([privateLibrary, trashed, hidden, readonly]);
	});
	t.mock.method(Conflict, 'find', () => query([]));
	t.mock.method(Snippet, 'find', filter => {
		if (filter.state !== 'trashed') return { ...query([]), sort() { return this; } };
		assert.deepEqual(filter.library.$in, ['private']);
		return query([snippet]);
	});
	const result = await Libraries.download(ctx, 1);
	assert.deepEqual(result.libraries, []);
	assert.deepEqual(result.trash, [
		{ type: 'snippet', id: 'snippet', library: 'private', name: 'recover', library_name: 'private', revision: 2, expires_at: expires, can_restore: true, can_purge: true },
		{ type: 'library', id: 'trashed', library: 'trashed', name: 'trashed', revision: 3, expires_at: expires, can_restore: true, can_purge: true },
	]);
	assert.equal(findLibraries.mock.callCount(), 1);
	const trash = t.mock.method(Libraries, 'trash');
	const web = await Libraries.download(ctx, 1, false, true);
	assert.equal(trash.mock.callCount(), 0);
	assert.deepEqual(web.accessible, result.accessible);
	assert.equal(web.cursor, 1);
	assert.deepEqual(web.libraries, []);
	for (const key of ['trash', 'assets', 'purged', 'departures', 'tombstones']) assert.equal(key in web, false);
});

test('web responses omit duplicate records, keep copy data and preserve the native protocol', async t => {
	const { Server } = await import('../app.js');
	const text = 'x'.repeat(32000);
	const item = { id: 'entry', title: 'A', revision: 1, state: 'active', content: { version: 1, type: 'plain_text', text }, replace: text };
	const value = library('one', { permissions: { edit: true }, snippets: [item], records: [item] });
	t.mock.method(Libraries, 'personalize', async (ctx, libraries) => libraries);
	const response = {};
	const run = async headers => Server.result({ req: { headers }, json(result) { response.value = result; } }, ctx, { libraries: [value] });
	await run({ 'x-typerelay-web': '1' });
	const { library: compact, html, fragments } = response.value.updates[0];
	assert.equal(response.value.libraries, undefined);
	assert.equal(compact.records, undefined);
	assert.equal(compact.snippets[0].content.text, text);
	assert.equal(compact.snippets[0].replace, undefined);
	assert.doesNotMatch(html, /data-record=/);
	assert.ok(fragments[0].html.includes(text));
	assert.ok(JSON.stringify(response.value).length < 3 * text.length);
	await run({});
	assert.equal(response.value.libraries[0].records[0].content.text, text);
	assert.equal(response.value.updates[0].library.snippets[0].replace, text);
});

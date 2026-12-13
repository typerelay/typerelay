import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Library, Snippet, mongoose } from '../model/index.js';
import { Libraries } from '../services/libraries.js';
import { PublicApi } from '../api/public.js';

test('pagination visits mixed-case and punctuation IDs exactly once', () => {
	const ids = ['aaaaaaaaaaaaaaaa', 'AAAAAAAAAAAAAAAA', 'bbbbbbbbbbbbbbbb', '_aaaaaaaaaaaaaaa', '-aaaaaaaaaaaaaaa', '0000000000000001'];
	for (const limit of [1, 2, 3, 100]) {
		const seen = []; let cursor;
		do {
			const page = PublicApi.page(ids.map(id => ({ id })), { limit, cursor });
			seen.push(...page.items.map(row => row.id));
			assert.ok(seen.length <= ids.length, 'pagination must terminate without duplicates');
			cursor = page.next_cursor;
		} while (cursor);
		assert.deepEqual(seen, [...ids].sort());
	}
});

test('Trash cursors distinguish library and snippet IDs even across a page boundary', async t => {
	const id = '507f1f77bcf86cd799439011';
	const rows = [{ id, type: 'library' }, { id, type: 'snippet' }, { id: id + '-', type: 'snippet' }];
	t.mock.method(Libraries, 'trash', async () => [...rows].reverse());
	const page = cursor => PublicApi.run('list_trash', {}, {}, {}, { cursor, limit: 1 });
	const first = await page();
	const second = await page(first.next_cursor);
	const last = await page(second.next_cursor);
	assert.deepEqual([...first.items, ...second.items, ...last.items], rows);
	assert.equal(last.next_cursor, null);
	assert.deepEqual(await page(id), last);
});

test('page skips payloads outside the selected range and supports Mongo device IDs', () => {
	let reads = 0;
	const rows = Array.from({ length: 10000 }, (_, i) => ({ _id: new mongoose.Types.ObjectId(i.toString(16).padStart(24, '0')), get content() { reads++; return { text: 'saved' }; }, hash: 'hidden' }));
	const page = PublicApi.clean(PublicApi.page(rows, { cursor: String(rows[0]._id), limit: 1 }));
	assert.deepEqual(page, { items: [{ id: String(rows[1]._id), content: { text: 'saved' } }], next_cursor: String(rows[1]._id) });
	assert.equal(reads, 1);
});

test('API and MCP search matches default and personal abbreviations, titles, rich and plain bodies, and only renders one page', async t => {
	const ctx = { account: 'tenant', user: 'member', groups: [] };
	const rows = [
		{ library: 'shared', id: 'a', title: 'Heading', trigger: 'default', content: { type: 'rich_text', markdown: '**Needle**' } },
		{ library: 'personal', id: 'b', content: { type: 'plain_text', text: 'needle' } },
		{ library: 'shared', id: 'c', content: { type: 'plain_text', text: 'other' } }
	];
	t.mock.method(Library, 'find', filter => {
		assert.deepEqual(filter, PublicApi.libraryFilter(ctx));
		return { select: () => ({ lean: async () => [{ _id: 'shared', name: 'Shared', shared: true }, { _id: 'personal', name: 'Personal' }] }) };
	});
	let scanned = 0;
	const close = t.mock.fn(async () => {});
	t.mock.method(Snippet, 'find', filter => {
		assert.deepEqual(filter.library.$in, ['shared', 'personal']);
		assert.equal(filter.state, 'active');
		return { sort: order => {
			assert.deepEqual(order, { id: 1 });
			const cursor = {
				close,
				async *[Symbol.asyncIterator]() { for (const row of rows) if (!filter.id || row.id > filter.id.$gt) { scanned++; yield row; } }
			};
			return { lean: () => ({ cursor: () => cursor }) };
		} };
	});
	t.mock.method(Libraries, 'personalMap', async () => new Map([['a', { trigger: 'personal' }], ['b', { trigger: 'ignored' }]]));
	t.mock.method(Libraries, 'triggerCounts', async () => new Map([['personal', 2]]));
	const render = t.mock.method(Libraries, 'richHtml', async records => records.map(() => '<strong>Needle</strong>'));
	const page = async (q, cursor) => PublicApi.clean(await PublicApi.run('search_snippets', ctx, {}, {}, { q, cursor, limit: 1 }));
	const first = await page('needle');
	assert.equal(scanned, 2);
	assert.equal(close.mock.callCount(), 1);
	assert.equal(render.mock.calls[0].arguments[0].length, 1);
	assert.equal(first.next_cursor, 'a');
	assert.equal(first.items[0].rich_html, '<strong>Needle</strong>');
	assert.equal(first.items[0].library_name, 'Shared');
	assert.equal(first.items[0].effective_trigger, 'personal');
	assert.equal(first.items[0].abbreviation_collision, true);
	const last = await page('needle', first.next_cursor);
	assert.equal(last.items[0].id, 'b');
	assert.equal(last.next_cursor, null);
	for (const q of ['DEFAULT', 'PERSONAL', 'heading']) assert.deepEqual((await page(q)).items.map(row => row.id), ['a']);
	assert.deepEqual((await page('ignored')).items, []);
});

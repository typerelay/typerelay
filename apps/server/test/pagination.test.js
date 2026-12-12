import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('API and MCP search include rich text bodies alongside plain text', async t => {
	const rich = Libraries.entry({ id: 'rich', content: { type: 'rich_text', version: 2, markdown: '**Needle**', variables: {}, assets: [] } }, '<strong>Needle</strong>');
	const plain = Libraries.entry({ id: 'plain', content: { type: 'plain_text', version: 1, text: 'needle' } });
	t.mock.method(Libraries, 'list', async () => [{ name: 'Library', snippets: [rich, plain] }]);
	const result = await PublicApi.run('search_snippets', {}, {}, {}, { q: 'needle' });
	assert.deepEqual(result.items.map(item => item.id), ['plain', 'rich']);
});

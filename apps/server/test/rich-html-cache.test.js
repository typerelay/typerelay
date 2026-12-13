import test from 'node:test';
import assert from 'node:assert/strict';
import { Libraries } from '../services/libraries.js';
import { ApiRateLimit } from '../rate_limit.js';

const snippet = { id: 'a', account: 'acct', state: 'active', content: { version: 2, type: 'rich_text', markdown: '**bold** {{name}}', variables: {}, assets: [] } };

test('rich HTML is cached by input hash, identical on hit, and rendered when the cache fails', async t => {
	const store = new Map();
	const calls = { get: 0, set: 0 };
	t.after(() => { ApiRateLimit.cache = undefined; });
	ApiRateLimit.cache = ({ getMany: async keys => { calls.get++; return keys.map(key => store.get(key) ?? null); }, setMany: async entries => { calls.set++; for (const entry of entries) store.set(entry.key, entry.value); } });
	const direct = Libraries.entry(snippet).rich_html;
	const [first] = await Libraries.richHtml([snippet]);
	assert.equal(first, direct);
	assert.equal(store.size, 1);
	store.set([...store.keys()][0], '<p>cached</p>');
	assert.deepEqual(await Libraries.richHtml([snippet, { ...snippet, content: { ...snippet.content, type: 'plain_text' } }]), ['<p>cached</p>', undefined]);
	assert.equal(calls.set, 1);
	ApiRateLimit.cache = { getMany: async () => { throw new Error('down'); }, setMany: async () => { throw new Error('down'); } };
	assert.deepEqual(await Libraries.richHtml([snippet]), [direct]);
});

test('an old Enter action inside code stays editable and does not block another snippet', async t => {
	const { default: pug } = await import('pug');
	t.mock.method(ApiRateLimit, 'getCache', () => ({ getMany: async () => [], setMany: async () => {} }));
	const markdown = '<pre>\n{{key:enter}}\n</pre>';
	const legacy = { ...snippet, content: { ...snippet.content, markdown } };
	const [invalid, valid] = await Libraries.richHtml([legacy, snippet]);
	assert.equal(invalid, null);
	assert.equal(valid, Libraries.entry(snippet).rich_html);
	const entry = Libraries.entry(legacy);
	assert.equal(entry.replace, markdown);
	const row = pug.renderFile('./views/ajax/snippet.pug', { library: { permissions: { edit: true } }, snippet: entry });
	assert.match(row, /Move the Enter action/);
	assert.match(row, /&lt;pre&gt;/);
	assert.doesNotMatch(row, /<pre>/);
});

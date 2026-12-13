import { keyboardInsertion } from './keyboard-insertion.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const tick = () => new Promise(resolve => setImmediate(resolve));

function page(name) {
	const html = readFileSync(new URL('../dist/' + name + '.html', import.meta.url), 'utf8');
	const dom = new JSDOM(html, { url: 'https://extension.test', pretendToBeVisual: true });
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.localStorage = dom.window.localStorage;
	return dom;
}

test('popup stays empty until search and Enter copies the arrow-selected snippet', async () => {
	const dom = page('popup');
	const copied = [];
	Object.defineProperty(dom.window.navigator, 'clipboard', { value: { writeText: async text => copied.push(text) } });
	const items = [...Array.from({ length: 101 }, (_, index) => ({ id: 'generic-' + index, title: 'Snippet ' + index, trigger: 'snip' + index, library: 'Mine', library_id: 'mine', revision: 1 })), { id: 'alpha', title: 'Alpha', trigger: 'al', library: 'Mine', library_id: 'mine', revision: 1 }, { id: 'alpine', title: 'Alpine', trigger: 'alp', library: 'Mine', library_id: 'mine', revision: 1 }];
	let closed = 0;
	dom.window.close = () => { closed++; };
	globalThis.chrome = { storage: { onChanged: { addListener() {} } }, runtime: { sendMessage: async message => ({ ok: true, value: message.type === 'status' ? { connected: true } : message.type === 'snapshot' ? { items } : message.type === 'prepare' ? { item: { library_id: 'mine', revision: 1, content: { type: 'plain_text' } }, rendered: { text: message.id, fields: [] } } : message.type === 'ai-request' ? { status: { enabled: false, effective: {} } } : message.type === 'usage' ? {} : assert.fail('Unexpected request: ' + message.type) }), openOptionsPage: async () => {} } };
	await import('../dist/popup.js?ui=' + randomUUID());
	await tick();
	const search = document.querySelector('#search');
	const results = document.querySelector('#results');
	assert.equal(document.activeElement, search);
	assert.equal(results.children.length, 0);
	assert.equal(results.hidden, true);
	search.value = 'al';
	search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
	assert.equal(results.children.length, 2);
	assert.equal(results.children[0].getAttribute('aria-selected'), 'true');
	search.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
	assert.equal(results.children[1].getAttribute('aria-selected'), 'true');
	assert.equal(search.getAttribute('aria-activedescendant'), 'result-alpine');
	search.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
	assert.equal(results.children[0].getAttribute('aria-selected'), 'true');
	search.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
	search.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
	await tick();
	assert.deepEqual(copied, ['alpine']);
	assert.equal(closed, 1);
});

test('open popup follows synchronized items and clears private results and prompts on sign-out', async () => {
	const dom = page('popup');
	try {
		let listener, connected = true;
		const items = ['one', 'two'].map(id => ({ id, title: 'Test ' + id, library_id: 'mine', revision: 1 }));
		dom.window.close = () => {};
		globalThis.chrome = { storage: { onChanged: { addListener(callback) { listener = callback; } } }, runtime: { openOptionsPage: async () => {}, sendMessage: async message => {
			if (message.type === 'prepare') return { ok: true, value: { item: items[1], rendered: { text: 'private', fields: ['name'] } } };
			return { ok: true, value: message.type === 'snapshot' ? { items } : { connected } };
		} } };
		await import('../dist/popup.js?ui=' + randomUUID()); await tick();
		const search = document.querySelector('#search');
		search.value = 'test'; search.dispatchEvent(new dom.window.Event('input'));
		search.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown' }));
		for (const item of items) {
			const button = document.createElement('button');
			Object.assign(button.dataset, { aiResult: '', snippet: item.id, library: item.library_id, revision: item.revision });
			document.querySelector('[data-ai-results]').append(button);
		}
		const retained = document.querySelector('#result-two');
		document.querySelector('#result-one .detail').click();
		search.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown' }));
		listener({ items: { newValue: [items[1], { ...items[0], id: 'three' }] } }, 'local');
		await tick();
		assert.equal(search.value, 'test'); assert.equal(search.getAttribute('aria-activedescendant'), 'result-two');
		assert.deepEqual([...document.querySelectorAll('[data-ai-result]')].map(row => row.dataset.snippet), ['two']);
		assert.equal(document.querySelector('#result-two'), retained); assert.equal(document.querySelector('#result-one'), null); assert.ok(document.querySelector('#result-three'));
		assert.doesNotMatch(document.querySelector('#results').textContent, /private/);
		document.querySelector('#result-two .result-summary').click(); await tick();
		assert.equal(document.querySelector('#copy-prompt').hidden, false);
		connected = false;
		listener({ tokens: { oldValue: { account: 'a' } } }, 'local');
		await tick();
		assert.equal(search.value, ''); assert.equal(document.querySelector('#results').childElementCount, 0);
		assert.equal(document.querySelector('#signed-in').hidden, true); assert.equal(document.querySelector('#copy-prompt').childElementCount, 0);
	} finally { dom.window.close(); }
});

test('signed-out popup opens the options page', async () => {
	const dom = page('popup');
	let opened = 0;
	let closed = 0;
	dom.window.close = () => { closed++; };
	globalThis.chrome = { storage: { onChanged: { addListener() {} } }, runtime: { sendMessage: async () => ({ ok: true, value: { connected: false } }), openOptionsPage: async () => { opened++; } } };
	await import('../dist/popup.js?ui=' + randomUUID());
	await tick();
	assert.equal(opened, 1);
	assert.equal(closed, 1);
});

test('options preserve the configured HTTP localhost but use HTTPS for a different hostname', async () => {
	const dom = page('options');
	const origins = [];
	const connections = [];
	globalThis.chrome = {
		permissions: { request: async request => { origins.push(...request.origins); return true; } },
		storage: { onChanged: { addListener() {} } },
		runtime: { getManifest: () => ({ version: '1.2.0' }), sendMessage: async message => {
			if (message.type === 'connect') connections.push(message.origin);
			return { ok: true, value: { connected: false, origin: 'http://localhost:3000', prefix: ';' } };
		} },
	};
	await import('../dist/options.js?ui=' + randomUUID());
	await tick();
	assert.equal(document.querySelector('#server').value, 'localhost:3000');
	document.querySelector('#connect').click();
	await tick();
	document.querySelector('#server').value = 'custom.example.com';
	document.querySelector('#connect').click();
	await tick();
	assert.deepEqual(connections, ['http://localhost:3000', 'https://custom.example.com']);
	assert.deepEqual(origins, connections.map(origin => origin + '/*'));
	dom.window.close();
});

test('options page updates account, sync and prefix controls in place', async () => {
	page('options');
	let state = { connected: false, authPending: false, count: 0, prefix: ';', origin: 'https://tr.n.lan' };
	const listeners = [];
	globalThis.chrome = { permissions: { request: async ({ origins }) => { if (origins[0] === 'https://app-eu.typerelay.com/*') return false; assert.deepEqual(origins, ['https://custom.example.com/*']); return true; } }, storage: { onChanged: { addListener: listener => { listeners.push(listener); } } }, runtime: { getManifest: () => ({ version: '1.2.0' }), sendMessage: async message => {
		if (message.type === 'prefix' && message.value === '.') return { ok: false, error: 'Save failed' };
		if (message.type === 'cancel-connect') {
			state.authPending = false;
			for (const changed of listeners) changed({ browserAuth: {} }, 'session');
			await tick();
		}
		if (message.type === 'connect' && !message.origin) return { ok: false, error: 'Tab failed to open' };
		if (message.type === 'connect') state = { ...state, authPending: true, origin: message.origin };
		if (message.type === 'sync') state = { ...state, count: 4, lastSync: Date.now() };
		if (message.type === 'prefix') state = { ...state, prefix: message.value };
		if (message.type === 'disconnect') { state = { ...state, connected: false, count: 0 }; return { ok: true, value: { disconnected: true, revoked: false } }; }
		return { ok: true, value: message.type === 'status' ? state : {} };
	} } };
	await import('../dist/options.js?ui=' + randomUUID());
	await tick();
	assert.equal(document.querySelector('#version').textContent, 'Typerelay Extension Version 1.2.0');
	assert.equal(document.querySelector('a[href="mailto:hi@typerelay.com"]').textContent, 'Email');
	const accountSection = document.querySelector('section');
	const prefix = document.querySelector('#prefix');
	assert.equal(document.querySelector('#server-form').hidden, false);
	assert.equal(document.querySelector('#server').value, 'tr.n.lan');
	const advanced = document.querySelector('.server-advanced');
	assert.equal(advanced.getAttribute('aria-expanded'), 'true');
	document.querySelector('[data-region=eu]').click();
	assert.ok(document.querySelector('[data-region=us]').disabled);
	assert.ok(advanced.disabled);
	await tick();
	assert.match(document.querySelector('#auth-error').textContent, /Allow access/);
	assert.equal(document.querySelector('[data-custom-server]').hidden, true);
	advanced.click();
	assert.equal(document.querySelector('#server').value, 'tr.n.lan');
	document.querySelector('#server').value = 'custom.example.com';
	assert.equal(document.querySelector('#sync').disabled, true);
	document.querySelector('#connect').click();
	await tick();
	assert.equal(document.querySelector('#restart-connect').hidden, false);
	assert.equal(state.origin, 'https://custom.example.com');
	assert.equal(document.querySelector('section'), accountSection);
	document.querySelector('#restart-connect').click();
	await tick(); await tick();
	assert.match(document.querySelector('#auth-error').textContent, /Tab failed/);
	assert.equal(document.querySelector('#server-form').hidden, false);
	for (const control of document.querySelectorAll('[data-region], .server-advanced, #connect')) assert.equal(control.disabled, false);
	state = { ...state, connected: true, authPending: false, count: 3 };
	for (const changed of listeners) changed({ tokens: {} }, 'local');
	await tick();
	assert.equal(document.querySelector('section'), accountSection);
	assert.equal(document.querySelector('#sync').disabled, false);
	document.querySelector('#sync').click();
	await tick();
	assert.match(document.querySelector('#sync-summary').textContent, /4 snippets/);
	assert.equal(document.querySelector('#sync-status').textContent, 'Synced');
	prefix.value = ',';
	prefix.dispatchEvent(new window.Event('change', { bubbles: true }));
	await tick();
	assert.equal(document.querySelector('#prefix'), prefix);
	assert.equal(document.querySelector('#prefix-status').textContent, 'Saved');
	prefix.value = '.';
	prefix.dispatchEvent(new window.Event('change', { bubbles: true }));
	await tick();
	assert.equal(prefix.value, ',');
	assert.equal(document.querySelector('#prefix-status').textContent, 'Save failed');
	document.querySelector('#disconnect').click();
	await tick();
	assert.equal(document.querySelector('section'), accountSection);
	assert.equal(document.querySelector('#account-state').textContent, '');
	window.dispatchEvent(new window.Event('focus')); await tick();
	assert.equal(document.querySelector('#auth-error').hidden, false);
	assert.match(document.querySelector('#auth-error').textContent, /Revoke this extension/);
});

for (const timing of ['during save', 'after save']) test('an old options status cannot overwrite a prefix ' + timing, async () => {
	const dom = page('options');
	try {
		let stale, finishSave, delay = false;
		globalThis.chrome = { storage: { onChanged: { addListener() {} } }, runtime: { getManifest: () => ({ version: '1.2.0' }), sendMessage: async message => {
			if (message.type === 'status') {
				const response = { ok: true, value: { connected: false, prefix: ';', origin: 'https://server.test' } };
				return delay ? new Promise(resolve => { stale = () => resolve(response); }) : response;
			}
			if (message.type === 'prefix') {
				assert.equal(message.value, '/');
				return new Promise(resolve => { finishSave = () => resolve({ ok: true, value: { prefix: '/' } }); });
			}
			throw Error('Unexpected request ' + message.type);
		} } };
		await import('../dist/options.js?ui=' + randomUUID());
		await tick();
		const prefix = document.querySelector('#prefix');
		if (timing === 'during save') {
			delay = true;
			window.dispatchEvent(new window.Event('focus'));
		}
		prefix.value = '/';
		prefix.dispatchEvent(new window.Event('change', { bubbles: true }));
		if (timing === 'after save') {
			delay = true;
			window.dispatchEvent(new window.Event('focus'));
			finishSave();
			await tick();
		}
		stale();
		await tick();
		assert.equal(prefix.value, '/');
		if (timing === 'during save') { finishSave(); await tick(); }
		assert.equal(prefix.value, '/');
		assert.equal(document.querySelector('#prefix-status').textContent, 'Saved');
	} finally { dom.window.close(); }
});

test('Detail previews toggle independently without inserting and ignore stale responses', async () => {
	const dom = page('popup');
	const inserted = [];
	const pending = [];
	const items = [{ id: 'one', title: 'One', library: 'Mine' }, { id: 'two', title: 'Two', library: 'Mine' }];
	dom.window.close = () => {};
	globalThis.chrome = { storage: { onChanged: { addListener() {} } }, runtime: { sendMessage: async message => {
		if (message.type === 'status') return { ok: true, value: { connected: true, origin: 'https://custom.example.com' } };
		if (message.type === 'snapshot') return { ok: true, value: { items } };
		if (message.type === 'prepare') { assert.equal(message.preview, true); return new Promise(resolve => pending.push(resolve)); }
		if (message.type === 'insert') inserted.push(message.id);
		return { ok: true, value: {} };
	} } };
	await import('../dist/popup.js?ui=' + randomUUID());
	await tick();
	const search = document.querySelector('#search');
	const results = document.querySelector('#results');
	search.value = 'Mine';
	search.dispatchEvent(new dom.window.Event('input'));
	const [one, two] = results.children;
	results.scrollTop = 15;
	one.querySelector('.detail').click();
	assert.equal(document.activeElement, search);
	assert.equal(one.querySelector('.preview-status').textContent, 'Loading…');
	pending.shift()({ ok: true, value: { item: { content: { type: 'rich_text' } }, rendered: { html: '<p><strong>Bold</strong><a href="https://example.com">Link</a><img src="data:image/png;base64,AQID"><img src="https://example.com/track"><script>alert(1)</script></p>' } } });
	await tick();
	const frame = one.querySelector('iframe');
	assert.equal(frame.hidden, false);
	assert.equal(frame.getAttribute('sandbox'), '');
	assert.match(frame.srcdoc, /default-src 'none'/);
	assert.match(frame.srcdoc, /<strong>Bold<\/strong>/);
	assert.match(frame.srcdoc, /data:image\/png/);
	assert.doesNotMatch(frame.srcdoc, /href=|https:\/\/example.com|<script/);
	one.querySelector('.preview').click();
	assert.deepEqual(inserted, []);
	two.querySelector('.detail').click();
	pending.shift()({ ok: true, value: { item: { content: { type: 'template' } }, rendered: { text: 'Hello\n[name]' } } });
	await tick();
	assert.equal(two.querySelector('pre').textContent, 'Hello\n[name]');
	assert.equal(one.querySelector('.preview').hidden, false);
	assert.equal(two.querySelector('.preview').hidden, false);
	assert.equal(results.children[0], one);
	assert.equal(results.scrollTop, 15);
	one.querySelector('.detail').click();
	assert.equal(one.querySelector('.preview').hidden, true);
	one.querySelector('.detail').click();
	pending.shift()({ ok: false, error: 'Preview failed' });
	await tick();
	assert.equal(one.querySelector('.preview-status').textContent, 'Preview failed');
	one.querySelector('.detail').click();
	one.querySelector('.detail').click();
	const stale = pending.shift();
	search.value = 'Two';
	search.dispatchEvent(new dom.window.Event('input'));
	stale({ ok: true, value: { item: { content: { type: 'plain_text' } }, rendered: { text: 'Stale preview' } } });
	await tick();
	assert.equal(results.children.length, 1);
	assert.equal(results.querySelector('.preview').hidden, true);
	assert.doesNotMatch(results.textContent, /Stale preview/);
	assert.deepEqual(inserted, []);
});

for (const url of ['https://docs.google.com/document/d/example/edit', 'about:blank']) test(`Google Docs guard covers ${url}`, async () => {
	const fixture = await keyboardInsertion('<textarea></textarea>', { url, ancestors: url === 'about:blank' ? ['https://docs.google.com'] : [], rendered: { text: 'Hello' } });
	try {
		assert.equal(fixture.event.prevented, undefined);
		assert.deepEqual(fixture.sent.map(message => message.type), ['snapshot']);
		assert.equal(fixture.editor.value, ';brb');
	} finally { fixture.dom.window.close(); }
});

async function copyPopup(rendered, type = 'plain_text', write = async () => {}, revision = () => 1) {
	const dom = page('popup');
	const messages = [];
	const writes = [];
	let closed = 0;
	dom.window.close = () => { closed++; };
	Object.defineProperty(dom.window.navigator, 'clipboard', { value: { writeText: async text => { await write(); writes.push(text); }, write: async items => { await write(); writes.push(items); } } });
	dom.window.ClipboardItem = class { constructor(data) { this.data = data; } };
	globalThis.chrome = { storage: { onChanged: { addListener() {} } }, runtime: { sendMessage: async message => {
		messages.push(message);
		if (message.type === 'status') return { ok: true, value: { connected: true } };
		if (message.type === 'snapshot') return { ok: true, value: { items: [{ id: 'copy', title: 'Copy', library: 'Mine', library_id: 'mine', revision: 1 }] } };
		if (message.type === 'ai-request') { assert.equal(message.path, '/settings'); return { ok: true, value: { status: { enabled: false, effective: {} } } }; }
		if (message.type === 'usage') return { ok: true, value: {} };
		assert.equal(message.type, 'prepare', 'copy must never send page insertion messages');
		return { ok: true, value: { item: { library_id: 'mine', revision: revision(message), content: { type } }, rendered: typeof rendered === 'function' ? rendered(message) : rendered } };
	} } };
	await import('../dist/popup.js?ui=' + randomUUID());
	await tick();
	const search = document.querySelector('#search');
	search.value = 'copy';
	search.dispatchEvent(new dom.window.Event('input'));
	return { dom, messages, writes, closed: () => closed, click: () => document.querySelector('.result-summary').click() };
}

test('click copies multiline Unicode text without a desktop bridge and closes only after success', async () => {
	let finish;
	const fixture = await copyPopup({ text: 'Hello\n世界 👋', fields: [] }, 'code', () => new Promise(resolve => { finish = resolve; }));
	fixture.click();
	fixture.click();
	await tick();
	assert.equal(fixture.closed(), 0);
	assert.equal(fixture.messages.filter(message => message.type === 'prepare').length, 2);
	finish();
	await tick();
	assert.deepEqual(fixture.writes, ['Hello\n世界 👋']);
	assert.equal(fixture.closed(), 1);
});

test('rich copy includes HTML with links and images plus plain text in one item', async () => {
	const html = '<p><strong>Bold</strong><a href="https://example.com">Link</a><img src="data:image/png;base64,AQID"></p>';
	const fixture = await copyPopup({ text: 'Bold Link', html, fields: [] }, 'rich_text');
	fixture.click();
	await tick();
	assert.equal(fixture.writes[0].length, 1);
	const data = fixture.writes[0][0].data;
	assert.equal(await data['text/html'].text(), html);
	assert.equal(await data['text/plain'].text(), 'Bold Link');
	assert.equal(fixture.closed(), 1);
});

test('clipboard failures keep search open and permit retry', async () => {
	let fail = true;
	const fixture = await copyPopup({ text: 'Test', fields: [] }, 'plain_text', async () => { if (fail) throw new Error('Clipboard denied'); });
	fixture.click();
	await tick();
	assert.equal(fixture.closed(), 0);
	assert.deepEqual(fixture.writes, []);
	assert.equal(document.querySelector('#status').textContent, 'Clipboard denied');
	fail = false;
	fixture.click();
	await tick();
	assert.equal(fixture.closed(), 1);
});

for (const type of ['template', 'rich_text']) test(type + ' form shares required/default/multiline handling and copies resolved values', async () => {
	const variables = { name: { label: 'Name', default: 'Sam' }, notes: { multiline: true, required: false } };
	const preview = { fields: ['name', 'notes'], ...(type === 'template' ? { template: { variables } } : { variables }) };
	const fixture = await copyPopup(message => message.preview ? preview : { text: message.values.name + '\n' + message.values.notes }, type);
	fixture.click();
	await tick();
	const form = document.querySelector('#copy-prompt form');
	assert.equal(form.querySelector('[type="submit"]').textContent, 'Copy');
	assert.equal(form.elements.namedItem('name').value, 'Sam');
	assert.equal(form.elements.namedItem('name').required, true);
	assert.equal(form.elements.namedItem('notes').tagName, 'TEXTAREA');
	assert.equal(form.elements.namedItem('notes').required, false);
	form.elements.namedItem('notes').value = 'Details';
	form.dispatchEvent(new fixture.dom.window.Event('submit', { cancelable: true }));
	await tick();
	assert.deepEqual(fixture.writes, ['Sam\nDetails']);
	assert.equal(fixture.closed(), 1);
});

for (const action of ['cancel', 'escape']) test('variable ' + action + ' returns to search without copying', async () => {
	const fixture = await copyPopup({ text: '', fields: ['name'] }, 'template');
	fixture.click();
	await tick();
	const panel = document.querySelector('#copy-prompt');
	if (action === 'cancel') panel.querySelector('[data-cancel]').click();
	else panel.querySelector('input').dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	await tick();
	assert.deepEqual(fixture.writes, []);
	assert.equal(fixture.closed(), 0);
	assert.equal(panel.hidden, true);
	assert.equal(document.activeElement, document.querySelector('#search'));
	assert.equal(document.querySelector('#search').value, 'copy');
});

for (const [key, stage] of [['Enter', 'preview'], ['Tab', 'preview'], ['Tab', 'final']]) test(key + ' key actions at ' + stage + ' are rejected without writing the clipboard', async () => {
	const fixture = await copyPopup(message => ({ text: 'Test', fields: [], [(key.toLowerCase() + '_actions')]: Number(message.preview === (stage === 'preview')) }), 'template');
	fixture.click();
	await tick();
	assert.deepEqual(fixture.writes, []);
	assert.equal(fixture.closed(), 0);
	assert.match(document.querySelector('#status').textContent, new RegExp(key + ' key action'));
});

test('rendering failure leaves the clipboard unchanged and popup open', async () => {
	const fixture = await copyPopup(() => { throw new Error('Image unavailable offline'); }, 'rich_text');
	fixture.click();
	await tick();
	assert.deepEqual(fixture.writes, []);
	assert.equal(fixture.closed(), 0);
	assert.equal(document.querySelector('#status').textContent, 'Image unavailable offline');
});

test('copying a cursor snippet strips marker output and explains omitted positioning', async () => {
 const fixture = await copyPopup({ text: 'Hello world', fields: [], cursor: { utf16: 6, backward_graphemes: 5, backward_utf16: 5 } }, 'template');
 fixture.click(); await tick();
 assert.deepEqual(fixture.writes, ['Hello world']); assert.match(fixture.dom.window.document.querySelector('#status').textContent, /Cursor positioning was omitted/);
 fixture.dom.window.close();
});

test('AI results use library IDs and refresh old cached revisions before copying', async () => {
	const dom = page('popup');
	globalThis.DOMParser = dom.window.DOMParser;
	const copied = []; const requests = [];
	let changedDuringCopy = false;
	Object.defineProperty(dom.window.navigator, 'clipboard', { value: { writeText: async text => copied.push(text) } });
	dom.window.close = () => {};
	const state = { enabled: true, identity: { account: 'account', user: 'user' }, effective: { search: {} }, revisions: {} };
	let items = [{ id: 'snippet', library: 'Team', library_id: 'library', content: { type: 'plain_text' } }];
	globalThis.chrome = { storage: { onChanged: { addListener() {} } }, runtime: { sendMessage: async message => {
		requests.push(message);
		if (message.type === 'status') return { ok: true, value: { connected: true, origin: 'https://server.test' } };
		if (message.type === 'snapshot') return { ok: true, value: { items } };
		if (message.type === 'sync') { items = [{ ...items[0], revision: 4 }]; return { ok: true, value: {} }; }
		if (message.type === 'prepare') return { ok: true, value: { item: changedDuringCopy && !message.preview ? { ...items[0], revision: 5 } : items[0], rendered: { text: 'copied', fields: [] } } };
		if (message.type === 'usage') return { ok: true, value: {} };
		if (message.type === 'ai-request' && message.path === '/settings') return { ok: true, value: { status: state } };
		if (message.type === 'ai-request' && message.path === '/search') return { ok: true, value: { status: state, results: [{ id: 'snippet', library: 'library', revision: 4, source: 'server' }], html: '<div><button data-ai-result data-snippet="snippet" data-library="library" data-source="server">Copy</button></div>' } };
		throw Error('Unexpected request ' + message.type);
	} } };
	await import('../dist/popup.js?ai=' + randomUUID()); await tick(); await tick();
	document.querySelector('[data-ai-search] details').open = true;
	document.querySelector('[data-ai-query]').value = 'find it';
	document.querySelector('[data-ai-search-run]').click(); await tick(); await tick();
	assert.deepEqual(requests.find(message => message.path === '/search').body.libraries, ['library']);
	document.querySelector('[data-ai-result]').click(); await tick(); await tick();
	assert.equal(requests.filter(message => message.type === 'sync').length, 1);
	assert.deepEqual(copied, ['copied']);
	changedDuringCopy = true;
	document.querySelector('[data-ai-search-run]').click(); await tick(); await tick();
	document.querySelector('[data-ai-result]').click(); await tick(); await tick();
	assert.deepEqual(copied, ['copied']);
	assert.match(document.querySelector('#status').textContent, /changed/);
	dom.window.close();
});

test('copy stops when the selected revision changes after preview', async () => {
 const fixture = await copyPopup({ text: 'Changed', fields: [] }, 'plain_text', undefined, message => message.preview ? 1 : 2);
 fixture.click();
 await tick();
 assert.deepEqual(fixture.writes, []);
 assert.equal(fixture.closed(), 0);
 assert.match(document.querySelector('#status').textContent, /snippet changed/);
});

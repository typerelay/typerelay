import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { BrowserSource } from './browser-source.js';

class Fixture {
	static async open() {
		const dom = new JSDOM('<meta name="csrf-token" content="csrf"><div id="search-modal" class="modal show"><input id="search"><div id="search-results"></div></div>', { url: 'https://app.example.test/', runScripts: 'outside-only' });
		dom.window.eval((await BrowserSource.script()).replace('export { client };', 'window.testClient = client;'));
		const client = dom.window.testClient;
		client.account = 'account';
		const search = dom.window.document.getElementById('search');
		search.focus();
		return { dom, client, search };
	}
}

test('Enter during search debounce selects the first result of the current query', async t => {
	const { dom, client, search } = await Fixture.open();
	t.after(() => dom.window.close());
	const pending = Promise.withResolvers();
	const calls = [];
	client.request = async path => {
		calls.push(path);
		return path === 'search?q=old' ? '<div><button class="search-result">Old</button></div>' : pending.promise;
	};
	const selected = [];
	client.onClick = async event => { if (event.target.matches('.search-result')) selected.push(event.target.textContent); };
	search.value = 'old';
	await client.filter();
	search.value = 'new';
	search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
	const enter = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
	search.dispatchEvent(enter);
	assert.equal(enter.defaultPrevented, true);
	assert.deepEqual(selected, []);
	assert.deepEqual(calls, ['search?q=old', 'search?q=new']);
	pending.resolve('<div><button class="search-result">New</button></div>');
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(selected, ['New']);
});

test('web AI abort signals reach fetch', async t => {
	const { dom, client } = await Fixture.open();
	t.after(() => dom.window.close());
	const controller = new dom.window.AbortController();
	const observed = Promise.withResolvers();
	dom.window.fetch = (path, options) => {
		observed.resolve({ path, signal: options.signal });
		return new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
	};
	const request = client.ai.request('/author', 'POST', { action: 'generate' }, controller.signal);
	const result = await observed.promise;
	assert.equal(result.path, '/api/v2/ai/author');
	assert.equal(result.signal, controller.signal);
	controller.abort();
	await assert.rejects(request, { name: 'AbortError' });
});

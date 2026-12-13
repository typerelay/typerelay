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

for (const outcome of ['second pick', 'dismissal']) test(`a late search selection cannot change the editor after ${outcome}`, async t => {
	const { dom, client } = await Fixture.open();
	t.after(() => dom.window.close());
	const { document, Event } = dom.window;
	const modal = document.querySelector('#search-modal');
	document.body.insertAdjacentHTML('beforeend', '<div id="libraries"></div><div id="editor">Starting editor</div>');
	document.querySelector('#search-results').innerHTML = '<button data-search-library="first" data-search-snippet="one">One</button><button data-search-library="second" data-search-snippet="two">Two</button>';
	const hide = () => { modal.dispatchEvent(new Event('hide.bs.modal')); modal.classList.remove('show'); modal.dispatchEvent(new Event('hidden.bs.modal')); };
	dom.window.bootstrap = { Modal: { getInstance: () => ({ hide }) } };
	const first = Promise.withResolvers(), second = Promise.withResolvers();
	const paths = [];
	client.request = path => { paths.push(path); return path === 'editor/first?format=json' ? first.promise : second.promise; };
	const reply = (id, snippet, edit) => ({
		library: { _id: id, state: 'active', revision: 1, permissions: { edit }, snippets: [{ id: snippet, revision: 3 }] },
		html: '<div>' + id + '</div>', card: '<button class="library" data-id="' + id + '"></button>',
	});
	const edited = [];
	client.editSnippet = async (library, id) => edited.push({ id, canEdit: library.permissions.edit });
	const pick = id => client.onClick({ target: document.querySelector('[data-search-library="' + id + '"]') });
	const slow = pick('first');
	if (outcome === 'second pick') {
		const latest = pick('second');
		second.resolve(reply('second', 'two', false));
		await latest;
	} else hide();
	first.resolve(reply('first', 'one', true));
	await slow;
	assert.deepEqual(paths, outcome === 'second pick' ? ['editor/first?format=json', 'editor/second?format=json'] : ['editor/first?format=json']);
	assert.equal(document.querySelector('#editor').textContent, outcome === 'second pick' ? 'second' : 'Starting editor');
	assert.deepEqual(edited, outcome === 'second pick' ? [{ id: 'two', canEdit: false }] : []);
});

test('a stale AI result leaves the current editor and search modal open', async t => {
	const { dom, client } = await Fixture.open();
	t.after(() => dom.window.close());
	const { document } = dom.window;
	document.body.insertAdjacentHTML('beforeend', '<div id="editor">Starting editor</div>');
	client.request = async path => {
		assert.equal(path, 'editor/library?format=json');
		return { library: { _id: 'library', revision: 1, state: 'active', snippets: [{ id: 'snippet', revision: 2 }] } };
	};
	await assert.rejects(client.openSearchResult('library', 'snippet', 1), /This snippet changed/);
	assert.equal(document.querySelector('#editor').textContent, 'Starting editor');
	assert.equal(document.querySelector('#search-modal').classList.contains('show'), true);
});

test('a personal abbreviation from polling updates open search and invalidates the old query response', async t => {
	const { dom, client, search } = await Fixture.open();
	t.after(() => dom.window.close());
	const stale = Promise.withResolvers();
	const snippet = { id: 'snippet', trigger: 'shared', personal: { revision: 0 } };
	client.libraries.set('library', { _id: 'library', shared: true, snippets: [snippet] });
	const paths = [];
	client.request = async path => {
		paths.push(path);
		if (path === 'sync?cursor=0') return { accessible: ['library'], libraries: [], conflicts: [], cursor: 1, personal_abbreviations: [{ snippet: 'snippet', trigger: 'mine', revision: 1 }] };
		if (paths.length === 1) return stale.promise;
		return '<div><button data-search-library="library" data-search-snippet="snippet">mine</button></div>';
	};
	search.value = 'mine';
	dom.window.document.querySelector('#search-results').innerHTML = '<button data-search-library="library" data-search-snippet="snippet">Old preview</button>';
	dom.window.document.querySelector('[data-search-snippet]').focus();
	const searching = client.filter();
	await client.poll();
	assert.equal(snippet.effective_trigger, 'mine');
	assert.equal(dom.window.document.querySelector('#search-results').textContent, 'mine');
	assert.equal(dom.window.document.activeElement, dom.window.document.querySelector('[data-search-snippet]'));
	stale.resolve('<div>No matches</div>');
	await searching;
	assert.equal(dom.window.document.querySelector('#search-results').textContent, 'mine');
	assert.deepEqual(paths, ['search?q=mine', 'sync?cursor=0', 'search?q=mine']);
});

for (const action of ['library', 'search']) test('a delayed snippet form cannot cover newer navigation to ' + action, async t => {
	const { dom, client } = await Fixture.open();
	t.after(() => dom.window.close());
	const { document, Event } = dom.window;
	document.body.insertAdjacentHTML('beforeend', '<div id="libraries"></div><div id="editor"></div>');
	const modal = document.querySelector('#search-modal');
	const instance = { hide() { modal.dispatchEvent(new Event('hide.bs.modal')); modal.classList.remove('show'); modal.dispatchEvent(new Event('hidden.bs.modal')); }, show() { modal.classList.add('show'); } };
	dom.window.bootstrap = { Modal: { getInstance: () => instance, getOrCreateInstance: () => instance } };
	const form = Promise.withResolvers(), started = Promise.withResolvers();
	client.request = async path => {
		if (path.startsWith('forms/snippet')) { started.resolve(); return form.promise; }
		const id = path.split('/')[1].split('?')[0];
		return { library: { _id: id, state: 'active', revision: 1, permissions: { edit: true }, snippets: [{ id: 'one' }] }, html: '<div>' + id + '</div>', card: '<button data-id="' + id + '"></button>' };
	};
	const opening = client.openSearchResult('first', 'one');
	await started.promise;
	if (action === 'library') await client.open('second'); else client.openSearch();
	form.resolve('<div>Late form</div>'); await opening;
	assert.equal(client.submit, null);
	assert.equal(document.querySelector('#editor').textContent, action === 'library' ? 'second' : 'first');
	assert.equal(modal.classList.contains('show'), action === 'search');
});

test('removing an unrelated library reruns an interrupted search and ignores the canceled reply', async t => {
	const { dom, client, search } = await Fixture.open();
	t.after(() => dom.window.close());
	const stale = Promise.withResolvers();
	search.value = 'keep';
	let calls = 0;
	client.request = async path => {
		assert.equal(path, 'search?q=keep');
		return ++calls === 1 ? stale.promise : '<div>Current</div>';
	};
	const pending = client.filter();
	await client.apply({ library: { _id: 'other', revision: 2, deleted: true } });
	stale.resolve('<div>Old</div>');
	await pending;
	assert.equal(calls, 2);
	assert.equal(dom.window.document.querySelector('#search-results').textContent, 'Current');
});

test('a failed personal search refresh is retried on the next unchanged poll', async t => {
	const { dom, client, search } = await Fixture.open();
	t.after(() => dom.window.close());
	client.libraries.set('one', { shared: true, snippets: [{ id: 'entry', trigger: 'team' }] });
	search.value = 'mine';
	let searches = 0;
	client.toast = () => {};
	client.request = async path => {
		if (path.startsWith('sync?')) return { accessible: ['one'], cursor: 2, updates: [], conflicts: [], personal_abbreviations: [{ snippet: 'entry', trigger: 'mine', revision: 1 }] };
		if (++searches === 1) throw Error('Offline');
		return '<div>Found</div>';
	};
	await client.poll();
	await client.poll();
	await client.poll();
	assert.equal(searches, 2);
	assert.equal(dom.window.document.querySelector('#search-results').textContent, 'Found');
});

test('one sync response applies multiple libraries and refilters just once', async t => {
	const { dom, client, search } = await Fixture.open();
	t.after(() => dom.window.close());
	dom.window.document.body.insertAdjacentHTML('beforeend', '<div id="libraries"></div>');
	const updates = Array.from({ length: 6 }, (_, index) => ({ library: { _id: String(index), state: 'active', shared: true, revision: 3, snippets: [{ id: 'item' + index, trigger: 'team' }] }, html: '<article data-id="' + index + '"></article>', fragments: [] }));
	const calls = [];
	search.value = 'mine';
	client.request = async path => {
		calls.push(path);
		if (path.startsWith('sync?')) return { updates, accessible: updates.map(item => item.library._id), cursor: 1, conflicts: [], personal_abbreviations: [{ snippet: 'item1', trigger: 'mine', revision: 1 }] };
		return '<div>Found</div>';
	};
	await client.poll();
	assert.deepEqual(calls, ['sync?cursor=0', 'search?q=mine']);
	assert.equal(client.libraries.size, 6);
	assert.equal(client.libraries.get('1').snippets[0].effective_trigger, 'mine');
	assert.equal(client.libraries.get('2').snippets[0].abbreviation_collision, true);
});

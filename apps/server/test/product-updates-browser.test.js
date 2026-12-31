import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import pug from 'pug';

class Fixture {
	static post(id = 'one') { return { _id: id, title: 'Update ' + id, excerpt: 'Safe excerpt', published_at: new Date('2026-09-16'), link: 'https://typerelay.com/blog/' + id + '/', feature_image: '' }; }
	static archive(updates = [Fixture.post()], cursor = '') { return pug.renderFile('./views/ajax/section/news.pug', { product_updates: { updates, latest_update_id: updates[0]?._id || '', next_cursor: cursor } }); }
	static modal(updates = [Fixture.post()], total_count = updates.length) { return pug.renderFile('./views/ajax/product_updates_modal.pug', { product_updates: { updates, total_count, through_update_id: 'one' } }); }
	static async create(request, path = '/?account=account', archive = '') {
		const dom = new JSDOM(`<script id="managani-widget"></script><a class="brand-link" href="/">Home</a><a href="/news" data-product-updates-nav>News</a><span id="product-updates-badge" class="d-none"></span><div id="workspace-content"><input id="draft" value="unsaved"><input type="checkbox" checked></div><div id="conflicts"></div><div id="product-updates-modal-root"></div><div id="product-updates-drawer"><div id="news-view">${archive}</div></div>`, { url: 'https://app.typerelay.com' + path, runScripts: 'outside-only', pretendToBeVisual: true });
		const { window } = dom;
		const tracked = [];
		window.Managani = { track: (event, metadata) => { tracked.push({ event, ...metadata }); } };
		window.scrollTo = (x, y) => { Object.defineProperty(window, 'scrollX', { configurable: true, value: x }); Object.defineProperty(window, 'scrollY', { configurable: true, value: y }); };
		const instances = new Map();
		window.bootstrap = {
			Modal: { getInstance: node => instances.get(node), getOrCreateInstance: node => { if (!instances.has(node)) instances.set(node, { show: () => node.classList.add('show'), hide: () => { node.classList.remove('show'); node.dispatchEvent(new window.Event('hidden.bs.modal', { bubbles: true })); }, dispose: () => instances.delete(node) }); return instances.get(node); } },
			Offcanvas: { getOrCreateInstance: node => { if (!instances.has(node)) instances.set(node, { show: () => node.classList.add('show'), hide: () => { const shown = node.classList.contains('show'); node.classList.remove('show'); if (shown) node.dispatchEvent(new window.Event('hidden.bs.offcanvas', { bubbles: true })); } }); return instances.get(node); } },
		};
		const errors = []; const calls = [];
		const app = { account: 'account', request: async (...args) => { calls.push(args); return request(...args); }, fragment: html => { const template = window.document.createElement('template'); template.innerHTML = html; return template.content.firstElementChild; }, toast: message => errors.push(message) };
		window.eval((await readFile('./public/product-updates.js', 'utf8')).replace('export class ProductNews', 'window.ProductNews = class ProductNews'));
		const news = new window.ProductNews(app);
		await Fixture.flush();
		return { dom, window, news, calls, errors, tracked };
	}
	static async flush() { await new Promise(resolve => setImmediate(resolve)); }
}

test('drawer navigation preserves workspace nodes and draft while URL history and pagination stay incremental', async () => {
	const fixture = await Fixture.create(async path => {
		if (path.endsWith('/status')) return { new_count: 2, has_modal: false };
		if (path === '/ajax/section/news') return Fixture.archive([Fixture.post()], 'cursor');
		if (path.endsWith('/seen')) return { new_count: 0 };
		if (path.includes('/items?')) return pug.renderFile('./views/ajax/product_update_items.pug', { product_updates: { updates: [Fixture.post(), Fixture.post('two')], next_cursor: '' } });
		assert.fail('Unexpected reload: ' + path);
	});
	try {
		const { news, window, calls, tracked } = fixture; const { document } = window;
		const workspace = document.querySelector('#workspace-content'); const input = document.querySelector('#draft');
		input.value = 'unsaved changes'; input.focus(); input.setSelectionRange(2, 5); window.scrollTo(0, 450);
		await news.navigate(true, true);
		assert.equal(window.location.pathname, '/news'); assert.equal(workspace.hidden, false);
		assert.equal(document.querySelector('#product-updates-drawer').classList.contains('show'), true);
		const root = document.querySelector('#product-updates-news'); const list = root.querySelector('#product-updates-list');
		await news.more(root, root.querySelector('button'));
		assert.equal(list.children.length, 2); assert.equal(root.querySelector('button').classList.contains('d-none'), true);
		const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
		await news.navigate(false, true);
		await popped; await Fixture.flush();
		assert.equal(document.querySelector('#workspace-content'), workspace); assert.equal(workspace.hidden, false);
		assert.equal(document.querySelector('#draft'), input); assert.equal(input.value, 'unsaved changes'); assert.equal(input.selectionStart, 2); assert.equal(document.activeElement, input);
		assert.equal(document.querySelector('input[type=checkbox]').checked, true); assert.equal(window.scrollY, 450);
		assert.equal(window.location.pathname, '/'); assert.equal(document.querySelector('#product-updates-drawer').classList.contains('show'), false);
		const forwarded = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
		window.history.forward(); await forwarded; await Fixture.flush();
		assert.equal(window.location.pathname, '/news'); assert.equal(document.querySelector('#product-updates-drawer').classList.contains('show'), true);
		assert.equal(document.querySelector('#product-updates-list'), list);
		assert.equal(calls.filter(([path]) => path === '/ajax/section/news').length, 1);
		assert.deepEqual(tracked, ['news', 'workspace', 'news'].map(feature => ({ event: 'pageview', page: feature === 'news' ? '/news' : '/', feature, section: feature, surface: 'in_app', workspace_id: 'account', app_instance: 'typerelay' })));
	} finally { fixture.dom.window.close(); }
});

test('direct news URL opens the populated drawer and closing restores the workspace URL', async () => {
	const archive = Fixture.archive([Fixture.post()]);
	const fixture = await Fixture.create(async path => {
		if (path.endsWith('/status')) return { new_count: 1, has_modal: false };
		if (path.endsWith('/seen')) return { new_count: 0 };
		assert.fail(path);
	}, '/news?account=account', archive);
	try {
		const { news, window, tracked } = fixture;
		assert.equal(news.active, true);
		assert.equal(tracked.length, 0);
		assert.equal(window.document.querySelector('#product-updates-drawer').classList.contains('show'), true);
		assert.equal(window.document.querySelector('#workspace-content').hidden, false);
		window.bootstrap.Offcanvas.getOrCreateInstance(news.drawer).hide();
		assert.equal(window.location.pathname, '/');
		assert.equal(news.active, false);
		assert.deepEqual(tracked.map(event => event.feature), ['workspace']);
	} finally { fixture.dom.window.close(); }
});

test('modal defers behind another modal; failed dismissal preserves UI; successful dismissal updates badge only', async () => {
	let fail = true;
	const fixture = await Fixture.create(async path => {
		if (path.endsWith('/status')) return { new_count: 1, has_modal: false };
		if (path.endsWith('/seen')) { if (fail) throw new Error('Save failed'); return { new_count: 0 }; }
		assert.fail(path);
	});
	try {
		const { news, window, errors } = fixture; const { document } = window;
		const other = document.createElement('div'); other.className = 'modal show'; document.body.append(other);
		news.root.append(news.app.fragment(Fixture.modal())); news.queued = true; news.showQueued();
		const modal = news.root.firstElementChild;
		assert.equal(modal.classList.contains('show'), false);
		other.remove(); news.showQueued(); assert.equal(modal.classList.contains('show'), true);
		const button = modal.querySelector('[data-product-updates-dismiss]');
		await news.dismiss(button, false);
		assert.deepEqual(errors, ['Save failed']); assert.equal(modal.classList.contains('show'), true); assert.equal(button.disabled, false);
		assert.equal(document.querySelector('#product-updates-badge').textContent, '1');
		fail = false; await news.dismiss(button, false);
		assert.equal(document.querySelector('#product-updates-badge').classList.contains('d-none'), true);
		assert.equal(document.querySelector('#draft').value, 'unsaved');
	} finally { fixture.dom.window.close(); }
});

test('late status and modal responses cannot restore a dismissed update', async () => {
	let release; let delayed = false;
	const fixture = await Fixture.create(async path => {
		if (path.endsWith('/status')) return delayed ? new Promise(resolve => { release = resolve; }) : { new_count: 0, has_modal: false };
		if (path.endsWith('/seen')) return { new_count: 0 };
		assert.fail('Stale response triggered modal: ' + path);
	});
	try {
		const { news } = fixture;
		delayed = true; news.lastCheck = 0; const checking = news.check();
		await news.seen('one'); release({ new_count: 10, has_modal: true }); await checking;
		assert.equal(news.root.children.length, 0);
		assert.equal(fixture.window.document.querySelector('#product-updates-badge').textContent, '0');
	} finally { fixture.dom.window.close(); }
});

test('empty archive and escaped Ghost content render with Mailtwine modal controls', async () => {
	assert.match(Fixture.archive([]), /No product updates yet/);
	const post = { ...Fixture.post(), title: '<img src=x onerror=alert(1)>', excerpt: '<script>alert(1)</script>' };
	const html = Fixture.modal([post]);
	assert.doesNotMatch(html, /product-updates-count|product-update-card|product-updates-summary/);
	assert.ok(html.includes('&lt;script&gt;')); assert.ok(!html.includes('<script>'));
	assert.match(html, /modal-dialog-centered modal-dialog-scrollable modal-lg/);
	assert.match(html, /Got it/); assert.match(html, /Read more/); assert.match(html, /data-bs-keyboard="false"/);
	assert.match(await readFile('./public/app.css', 'utf8'), /--bs-offcanvas-width:\s*40vw/);
});

test('two updates link to their articles and the footer opens the product archive', async () => {
	const posts = [Fixture.post(), Fixture.post('two')];
	const fixture = await Fixture.create(async path => {
		if (path.endsWith('/status')) return { new_count: 2, has_modal: true };
		if (path.endsWith('/modal')) return Fixture.modal(posts);
		if (path.endsWith('/seen')) return { new_count: 0 };
		assert.fail(path);
	});
	try {
		const { news, window, calls } = fixture;
		const modal = news.root.firstElementChild;
		assert.deepEqual([...modal.querySelectorAll('.product-update-card')].map(card => card.href), posts.map(post => post.link));
		assert.equal(modal.querySelector('.product-updates-summary'), null);
		const popup = { location: {} };
		window.open = () => popup;
		const instance = window.bootstrap.Modal.getInstance(modal);
		const hide = instance.hide;
		// Bootstrap ignores the first hide during the opening animation.
		instance.hide = () => { instance.hide = hide; };
		const button = modal.querySelector('[data-product-updates-read-more]');
		assert.equal(button.textContent, 'View all updates');
		button.click();
		await Fixture.flush();
		assert.equal(button.disabled, true);
		modal.dispatchEvent(new window.Event('shown.bs.modal'));
		await Fixture.flush();
		assert.equal(popup.location.href, 'https://typerelay.com/blog/tag/product/');
		assert.equal(calls.filter(([path]) => path.endsWith('/seen')).length, 1);
		assert.equal(news.root.children.length, 0);
	} finally { fixture.window.close(); }
});

test('extra updates show a bounded preview and card or summary clicks acknowledge once', async () => {
	const posts = Array.from({ length: 10 }, (_, index) => ({ ...Fixture.post(index), feature_image: index === 2 ? '' : 'https://example.test/' + index + '.jpg' }));
	for (const selector of ['.product-update-card', '.product-updates-summary']) {
		const fixture = await Fixture.create(async path => {
			if (path.endsWith('/status')) return { new_count: 13, has_modal: true };
			if (path.endsWith('/modal')) return Fixture.modal(posts, 13);
			if (path.endsWith('/seen')) return { new_count: 0 };
			assert.fail(path);
		});
		try {
			const { news, window, calls } = fixture;
			const modal = news.root.firstElementChild;
			assert.match(modal.querySelector('.product-updates-count').textContent, /^13\b/);
			const summary = modal.querySelector('.product-updates-summary');
			assert.match(summary.textContent, /\+11 more updates/);
			assert.match(summary.textContent, /Update 2, Update 3/);
			assert.deepEqual([...summary.querySelectorAll('img')].map(image => image.src), posts.slice(3, 6).map(post => post.feature_image));
			assert.equal(summary.href, 'https://typerelay.com/blog/tag/product/');
			const link = modal.querySelector(selector);
			assert.equal(link.target, '_blank');
			const click = () => link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
			assert.equal(click(), true);
			assert.equal(click(), false);
			await Fixture.flush();
			assert.deepEqual(calls.filter(([path]) => path.endsWith('/seen')).map(call => call[2].update_id), ['one']);
			assert.equal(news.root.children.length, 0);
		} finally { fixture.window.close(); }
	}
});

test('concurrent acknowledgements cannot restore an older badge count', async () => {
	const pending = [];
	const fixture = await Fixture.create(async path => {
		if (path.endsWith('/status')) return { new_count: 9, has_modal: false };
		if (path.endsWith('/seen')) return new Promise(resolve => pending.push(resolve));
		assert.fail(path);
	});
	try {
		const older = fixture.news.seen('old'); const newer = fixture.news.seen('new');
		pending[0]({ new_count: 5 }); await older;
		pending[1]({ new_count: 0 }); await newer;
		assert.equal(fixture.window.document.querySelector('#product-updates-badge').textContent, '0');
		const first = fixture.news.seen('old'); const second = fixture.news.seen('new');
		pending[3]({ new_count: 0 }); await second;
		pending[2]({ new_count: 5 }); await first;
		assert.equal(fixture.window.document.querySelector('#product-updates-badge').textContent, '0');
	} finally { fixture.dom.window.close(); }
});

test('new arrivals refresh the archive on explicit navigation, never during polling', async () => {
	let latest = 'one'; let archiveLoads = 0;
	const fixture = await Fixture.create(async path => {
		if (path.endsWith('/status')) return { new_count: 1, has_modal: false };
		if (path.endsWith('/seen')) return { new_count: 0 };
		if (path === '/ajax/section/news') { archiveLoads++; return Fixture.archive([Fixture.post(latest)]); }
		assert.fail(path);
	});
	try {
		const { news, window } = fixture;
		await news.navigate(true, true); await news.navigate(false, true);
		latest = 'two'; news.lastCheck = 0; await news.check();
		assert.equal(archiveLoads, 1);
		assert.equal(window.document.querySelector('[data-product-update-id]').dataset.productUpdateId, 'one');
		await news.navigate(true, true);
		assert.equal(archiveLoads, 2);
		assert.equal(window.document.querySelector('[data-product-update-id]').dataset.productUpdateId, 'two');
	} finally { fixture.dom.window.close(); }
});

test('a view transition while the widget is loading queues one event', async () => {
	const fixture = await Fixture.create(async path => {
		if (path.endsWith('/status')) return { new_count: 1, has_modal: false };
		if (path === '/ajax/section/news') return Fixture.archive();
		if (path.endsWith('/seen')) return { new_count: 0 };
		assert.fail(path);
	});
	try {
		const { news, window, tracked } = fixture;
		const widget = window.Managani;
		const queue = [];
		window.Managani = { _queue: queue };
		await news.navigate(true, true);
		await news.navigate(true, true);
		assert.equal(tracked.length, 0);
		assert.equal(queue.length, 1);
		window.Managani = widget;
		for (const { method, args } of queue.splice(0)) window.Managani[method](...args);
		assert.deepEqual(tracked.map(event => event.feature), ['news']);
	} finally { fixture.dom.window.close(); }
});

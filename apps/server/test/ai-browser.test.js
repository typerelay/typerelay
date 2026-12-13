// Frontend regression tests: intentionally left for user execution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import pug from 'pug';
import { TemplateRuntime } from '../public/template-runtime.js';
import { AiProvider } from '../ai/index.js';

class BrowserFixture {
	static status = { identity: { account: 'account', user: 'user' }, revisions: { personal: 0, team: 0, installation: 0 }, enabled: true, personal_enabled: true, team_enabled: true, installation_enabled: true, effective: { authoring: { name: 'Test', model: 'test', managed: false }, search: { name: 'Test', model: 'test', managed: false } } };
	static settings = { enabled: true, revision: 0, routes: {}, connections: [{ id: 'a', name: 'A', provider: 'openai', key_configured: true }, { id: 'b', name: 'B', provider: 'openai', key_configured: true }], private_endpoints: [] };
	static create(request, admin = false) {
		const html = pug.renderFile('views/ajax/ai-settings.pug', { canManageTeam: false });
		const dom = new JSDOM(html, { url: 'https://example.test', runScripts: 'outside-only', pretendToBeVisual: true }); const window = dom.window;
		window.structuredClone = structuredClone; window.AbortController = AbortController; window.crypto.randomUUID = randomUUID; window.Swal = { fire: async () => ({ isConfirmed: true }) };
		window.eval(readFileSync('node_modules/tom-select/dist/js/tom-select.complete.min.js', 'utf8'));
		window.eval(readFileSync('public/ai.js', 'utf8').replace('export class AiClient', 'class AiClient') + '\nwindow.AiClient = AiClient;');
		const errors = []; const client = new window.AiClient({ request, identity: () => 'fixture', notify: (message, icon) => { if (icon === 'error') errors.push(message); }, manage: () => {}, admin }); client.acceptStatus(structuredClone(BrowserFixture.status));
		return { dom, window, document: window.document, client, errors };
	}
	static html(settings, scope = 'personal') { return pug.renderFile('views/ajax/ai-configuration.pug', { settings, scope, hosted: true, providers: AiProvider.catalog, protocols: AiProvider.protocols }); }
	static tick() { return new Promise(resolve => setTimeout(resolve, 0)); }
	static async editor(fixture, snippet = null) {
		const library = { _id: 'library', name: 'Library', shared: false, permissions: { edit: true } };
		const form = fixture.document.createElement('form'); form.id = 'record-form'; form.innerHTML = pug.renderFile('views/ajax/form.pug', { kind: 'snippet', library, snippet, destinations: [] }); fixture.document.body.append(form);
		const style = fixture.document.createElement('style'); style.textContent = readFileSync('public/ai.css', 'utf8'); fixture.document.head.append(style);
		fixture.window.TemplateRuntime = TemplateRuntime;
		fixture.window.eval(readFileSync('public/app.js', 'utf8').replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;'));
		const web = Object.create(fixture.window.TypeRelay.prototype); web.ai = fixture.client; web.templateEditor = { variables: {} }; web.form = async () => {}; web.codeEditor = async () => {};
		await web.editSnippet(library, snippet?.id);
		web.form = web.request = web.poll = () => { throw new Error('No save, page, section, or library reload allowed'); };
		return { form, root: form.querySelector('[data-ai-author]'), web };
	}
}

test('new web snippets show only the compact AI prompt and Submit above regular fields', async () => {
	const fixture = BrowserFixture.create(async () => ({ status: BrowserFixture.status }));
	try {
		const { form, root } = await BrowserFixture.editor(fixture);
		assert.equal(form.firstElementChild, root); assert.equal(form.querySelectorAll('[data-ai-author]').length, 1); assert.equal(root.classList.contains('ai-author-compact'), true); assert.equal(root.hidden, false);
		assert.equal(root.classList.contains('card'), true); assert.equal(form.querySelector('#replace').closest('.card'), root.nextElementSibling); assert.equal(root.nextElementSibling.classList.contains('card-body'), true);
		assert.equal(root.querySelector('[data-ai-action]'), null); assert.equal(root.querySelector('[data-ai-effective]'), null); assert.equal(root.querySelector('h3'), null);
		const prompt = root.querySelector('[data-ai-prompt]'); assert.equal(prompt.closest('label').querySelector('span').textContent, 'What would you like to do?'); assert.equal(prompt.closest('.col-12') !== null, true);
		const button = root.querySelector('[data-ai-generate]'); assert.equal(button.textContent, 'Submit'); assert.equal(button.type, 'button'); assert.equal(button.parentElement.classList.contains('justify-content-end'), true);
		assert.equal(button.querySelector('[data-ai-spinner]').hidden, true);
		assert.equal(fixture.window.getComputedStyle(root.querySelector('[data-ai-author-status]')).display, 'none'); assert.equal(root.querySelector('[data-ai-proposal]').hidden, true);
		for (const selector of ['#trigger', '#snippet-title', '#snippet-type', '#replace']) assert.ok(form.querySelector(selector));
	} finally { fixture.dom.window.close(); }
});

test('saved web snippets have collapsed AI choices', async () => {
	const fixture = BrowserFixture.create(async () => ({ status: BrowserFixture.status }));
	try {
		const { form, root } = await BrowserFixture.editor(fixture, { id: 'saved', trigger: 'hello', title: 'Greeting', replace: 'Hello', content: { version: 1, type: 'plain_text', text: 'Hello' } });
		assert.notEqual(form.firstElementChild, root); assert.equal(form.querySelectorAll('[data-ai-author]').length, 1); assert.equal(root.classList.contains('ai-author-compact'), false);
		assert.equal(root.tagName, 'DETAILS'); assert.equal(root.open, false); assert.equal(root.querySelector('summary').textContent, 'Use AI'); assert.equal(root.querySelector('[data-ai-effective]'), null); assert.equal(root.querySelector('[data-ai-action]'), null);
		assert.deepEqual([...root.querySelectorAll('[data-ai-edit-action]')].map(button => button.dataset.aiEditAction), ['improve', 'translate', 'template']);
		assert.equal(root.querySelector('[aria-pressed="true"]').dataset.aiEditAction, 'improve'); assert.equal(root.querySelector('[data-ai-generate]').textContent, 'Preview changes');

	} finally { fixture.dom.window.close(); }
});

test('saved snippet AI choices preserve inputs, validate translation, and preview/apply without reloads', async () => {
	const requests = []; const fixture = BrowserFixture.create(async (path, method, body) => { requests.push({ path, body }); return path === '/author' ? { status: BrowserFixture.status, proposal: { title: 'Greeting', content: { version: 1, type: 'plain_text', text: 'Updated greeting' } } } : { status: BrowserFixture.status }; });
	try {
		const { form, root } = await BrowserFixture.editor(fixture, { id: 'saved', trigger: 'hello', title: 'Greeting', replace: 'Hello', content: { version: 1, type: 'plain_text', text: 'Hello' } });
		root.open = true; const preview = root.querySelector('[data-ai-generate]'); const prompt = root.querySelector('[data-ai-prompt]'); const language = root.querySelector('[data-ai-language]'); const area = form.querySelector('#replace');
		await fixture.client.click({ target: preview }); assert.equal(requests.at(-1).body.action, 'improve');
		await fixture.client.click({ target: root.querySelector('[data-ai-discard]') });
		for (const action of ['improve', 'template']) {
			const before = requests.length; await fixture.client.click({ target: root.querySelector('[data-ai-edit-action="' + action + '"]') });
			assert.equal(prompt.value, ''); assert.equal(requests.length, before);
			await fixture.client.click({ target: preview }); assert.equal(requests.at(-1).body.action, action); assert.ok(requests.at(-1).body.prompt.length); assert.equal(area.value, 'Hello');
			await fixture.client.click({ target: root.querySelector('[data-ai-discard]') }); assert.equal(root.querySelector('[data-ai-proposal]').hidden, true); assert.equal(area.value, 'Hello');
		}
		const before = requests.length; await fixture.client.click({ target: root.querySelector('[data-ai-edit-action="translate"]') }); assert.equal(requests.length, before);
		assert.equal(root.querySelector('[data-ai-language-field]').hidden, false); assert.equal(root.querySelector('[data-ai-author-hint]').textContent, 'Use an informal tone.');
		language.value = '   '; await fixture.client.click({ target: preview }); assert.equal(requests.length, before); assert.match(fixture.errors.at(-1), /language/); assert.equal(fixture.document.activeElement, language);
		language.value = 'French (Canada)'; prompt.value = 'Use an informal tone.'; root.open = false; root.open = true;
		await fixture.client.click({ target: root.querySelector('[data-ai-edit-action="improve"]') }); assert.equal(root.querySelector('[data-ai-language-field]').hidden, true);
		await fixture.client.click({ target: root.querySelector('[data-ai-edit-action="translate"]') }); assert.equal(language.value, 'French (Canada)'); assert.equal(prompt.value, 'Use an informal tone.'); assert.equal(requests.length, before);
		form.scrollTop = 175; await fixture.client.click({ target: preview }); assert.equal(requests.at(-1).body.action, 'translate'); assert.match(requests.at(-1).body.prompt, /French \(Canada\)/); assert.match(requests.at(-1).body.prompt, /Use an informal tone/); assert.equal(area.value, 'Hello');
		root.querySelector('[data-ai-draft]').value = 'Reviewed greeting'; await fixture.client.click({ target: root.querySelector('[data-ai-apply]') }); assert.equal(area.value, 'Reviewed greeting'); assert.equal(root.hidden, false); assert.equal(root.open, true); assert.equal(form.scrollTop, 175);
		language.value = ''; assert.equal(form.checkValidity(), true, 'AI language must not prevent normal Save');
	} finally { fixture.dom.window.close(); }
});

test('saved snippet AI retains edits on failure and rejects stale proposals', async () => {
	let fail = true; const fixture = BrowserFixture.create(async path => { if (path === '/author') { if (fail) throw Error('Provider unavailable'); return { status: BrowserFixture.status, proposal: { title: 'Greeting', content: { version: 1, type: 'plain_text', text: 'AI greeting' } } }; } return { status: BrowserFixture.status }; });
	try {
		const { form, root } = await BrowserFixture.editor(fixture, { id: 'saved', trigger: 'hello', title: 'Greeting', replace: 'Hello', content: { version: 1, type: 'plain_text', text: 'Hello' } }); root.open = true;
		const area = form.querySelector('#replace'); const prompt = root.querySelector('[data-ai-prompt]'); const preview = root.querySelector('[data-ai-generate]'); prompt.value = 'Make it shorter';
		await fixture.client.click({ target: preview }); assert.equal(area.value, 'Hello'); assert.equal(prompt.value, 'Make it shorter'); assert.equal(preview.disabled, false); assert.equal(preview.hasAttribute('aria-busy'), false); assert.match(fixture.errors.at(-1), /Provider unavailable/);
		fail = false; await fixture.client.click({ target: preview }); area.value = 'Manual changes'; await fixture.client.click({ target: root.querySelector('[data-ai-apply]') }); assert.equal(area.value, 'Manual changes'); assert.match(fixture.errors.at(-1), /snippet changed/);
	} finally { fixture.dom.window.close(); }
});

test('compact Submit generates an editable proposal and Use draft updates fields without saving or reloading', async () => {
	let resolveAuthor; const requests = []; const fixture = BrowserFixture.create(async (path, method, body) => { requests.push({ path, method, body }); if (path === '/author') return new Promise(resolve => { resolveAuthor = resolve; }); assert.equal(path, '/settings'); return { status: BrowserFixture.status }; });
	try {
		const { form, root } = await BrowserFixture.editor(fixture); const area = form.querySelector('#replace'); const title = form.querySelector('#snippet-title'); const trigger = form.querySelector('#trigger');
		area.value = 'Original'; title.value = 'Original title'; trigger.value = 'reply'; trigger.focus(); form.scrollTop = 175;
		root.querySelector('[data-ai-prompt]').value = 'Write a friendly reply'; const button = root.querySelector('[data-ai-generate]'); const generation = fixture.client.click({ target: button }); await BrowserFixture.tick();
		assert.equal(button.disabled, true); assert.equal(trigger.disabled, false); assert.equal(area.disabled, false); assert.equal(requests.at(-1).body.action, 'generate'); assert.equal(requests.at(-1).body.prompt, 'Write a friendly reply'); assert.equal(requests.at(-1).body.entry.content.text, 'Original');
		assert.equal(button.querySelector('[data-ai-spinner]').hidden, false); assert.equal(button.getAttribute('aria-busy'), 'true');
		resolveAuthor({ proposal: { title: 'Reply', trigger: 'reply', content: { version: 1, type: 'plain_text', text: 'AI draft' } }, status: BrowserFixture.status }); await generation;
		assert.equal(button.querySelector('[data-ai-spinner]').hidden, true); assert.equal(button.hasAttribute('aria-busy'), false);
		assert.equal(area.value, 'Original'); assert.equal(root.querySelector('[data-ai-proposal]').hidden, false); assert.equal(root.querySelector('[data-ai-draft]').value, 'AI draft'); assert.notEqual(fixture.window.getComputedStyle(root.querySelector('[data-ai-author-status]')).display, 'none');
		root.querySelector('[data-ai-draft]').value = 'Reviewed reply'; await fixture.client.click({ target: root.querySelector('[data-ai-apply]') });
		assert.equal(area.value, 'Reviewed reply'); assert.equal(title.value, 'Reply'); assert.equal(trigger.value, 'reply'); assert.equal(root.querySelector('[data-ai-proposal]').hidden, true);
		assert.equal(root.hidden, true); assert.equal(fixture.window.getComputedStyle(root).display, 'none');
		assert.equal(form.querySelector('#replace'), area); assert.equal(fixture.document.querySelector('#record-form'), form); assert.equal(fixture.document.activeElement, trigger); assert.equal(form.scrollTop, 175);
		assert.deepEqual(requests.map(request => request.path), ['/settings', '/author', '/settings']); assert.deepEqual(fixture.errors, []);
	} finally { fixture.dom.window.close(); }
});

test('compact generation errors preserve the editor and report an error', async () => {
	const fixture = BrowserFixture.create(async path => { if (path === '/author') throw Error('Provider unavailable'); assert.equal(path, '/settings'); return { status: BrowserFixture.status }; });
	try {
		const { form, root } = await BrowserFixture.editor(fixture); const area = form.querySelector('#replace'); area.value = 'Keep my edits'; root.querySelector('[data-ai-prompt]').value = 'Write a reply';
		const button = root.querySelector('[data-ai-generate]'); await fixture.client.click({ target: button });
		assert.equal(form.querySelector('#replace'), area); assert.equal(area.value, 'Keep my edits'); assert.equal(root.querySelector('[data-ai-proposal]').hidden, true); assert.equal(root.hidden, false); assert.equal(button.disabled, false); assert.deepEqual(fixture.errors, ['Provider unavailable']);
		assert.equal(button.querySelector('[data-ai-spinner]').hidden, true); assert.equal(button.hasAttribute('aria-busy'), false);
	} finally { fixture.dom.window.close(); }
});

test('empty rich-text creation reaches AI generation without rendering an empty template', async () => {
	let submitted; const fixture = BrowserFixture.create(async (path, method, body) => { if (path === '/author') { submitted = body; return { proposal: { title: 'Greeting', content: { version: 2, type: 'rich_text', markdown: '**Hello**', variables: {} } }, status: BrowserFixture.status }; } assert.equal(path, '/settings'); return { status: BrowserFixture.status }; });
	try {
		const { form, root } = await BrowserFixture.editor(fixture); form.querySelector('#snippet-type').value = 'rich_text'; form.querySelector('#replace').value = ''; root.querySelector('[data-ai-prompt]').value = 'Write a greeting';
		await fixture.client.click({ target: root.querySelector('[data-ai-generate]') });
		assert.equal(submitted.action, 'generate'); assert.equal(submitted.entry.content.type, 'rich_text'); assert.equal(submitted.entry.content.markdown, ''); assert.equal(root.querySelector('[data-ai-draft]').value, '**Hello**'); assert.equal(form.querySelector('#replace').value, ''); assert.deepEqual(fixture.errors, []);
	} finally { fixture.dom.window.close(); }
});

test('connection updates affect one row and preserve other fields, focus and scroll', async () => {
	const settings = structuredClone(BrowserFixture.settings); const changed = { ...settings, revision: 1, connections: settings.connections.map(connection => connection.id === 'b' ? { ...connection, name: 'Changed B' } : connection) };
	const response = { id: 'b', settings: changed, connection: changed.connections[1], html: pug.renderFile('views/ajax/ai-connection.pug', { connection: changed.connections[1], scope: 'personal', providers: AiProvider.catalog }), status: { ...BrowserFixture.status, revisions: { personal: 1 } } };
	const fixture = BrowserFixture.create(async path => path.startsWith('/settings') ? { settings, html: BrowserFixture.html(settings), status: BrowserFixture.status } : response);
	try {
		await fixture.client.loadSettings(fixture.document.querySelector('[data-ai-settings]'));
		const root = fixture.document.querySelector('[data-ai-configuration]'); const a = root.querySelector('[data-ai-connection="a"]'); const b = root.querySelector('[data-ai-connection="b"]');
		a.querySelector("form").hidden = false; const other = a.querySelector('[name="api_key"]'); other.value = 'unsaved-other-key'; other.focus(); root.scrollTop = 175;
		const form = b.querySelector('form'); form.hidden = false; form.elements.name.value = 'Changed B'; await fixture.client.submit(form);
		assert.equal(root.querySelector('[data-ai-connection="a"]'), a); assert.equal(other.value, 'unsaved-other-key'); assert.equal(fixture.document.activeElement, other); assert.equal(root.scrollTop, 175);
		assert.match(root.querySelector('[data-ai-connection="b"]').textContent, /Changed B/); assert.deepEqual(fixture.errors, []);
	} finally { fixture.dom.window.close(); }
});

test('AI cards show providers and settings together without losing unsaved fields when selecting managed AI', async () => {
	let saved; const settings = structuredClone(BrowserFixture.settings); const status = { ...BrowserFixture.status, managed: { available: true } };
	const fixture = BrowserFixture.create(async (path, method, body) => { if (method === 'PATCH') { saved = body; return { settings: { ...settings, use_managed: body.use_managed, revision: 1 }, status: { ...status, revisions: { personal: 1 } } }; } return { settings, html: BrowserFixture.html(settings), status }; });
	try {
		await fixture.client.loadSettings(fixture.document.querySelector('[data-ai-settings]')); const root = fixture.document.querySelector('[data-ai-configuration]'); const key = root.querySelector('[name="api_key"]'); key.value = 'unsaved-key'; root.scrollTop = 120;
		assert.equal(fixture.document.querySelector('[data-ai-controls] h2'), null); assert.equal(fixture.document.querySelector('[data-ai-manage]'), null); assert.match(pug.renderFile('views/ajax/ai-controls.pug'), /data-ai-manage/); assert.equal(root.classList.contains('card'), true); assert.equal(root.querySelector('h2').textContent, 'AI for me'); assert.equal(root.querySelector('[role="tab"]'), null); assert.equal(root.querySelector('[data-ai-config-panel="defaults"]').hidden, false);
		const control = root.querySelector('[data-ai-managed]'); control.checked = true; await fixture.client.change({ target: control });
		assert.deepEqual(JSON.parse(JSON.stringify(saved)), { scope: 'personal', use_managed: true, revision: 0 }); assert.equal(key.value, 'unsaved-key'); assert.equal(root.scrollTop, 120); assert.equal(fixture.document.querySelector('[data-ai-configuration]'), root); assert.equal(control.checked, true);
		fixture.client.request = async () => { throw Error('Save failed'); }; control.checked = false; await fixture.client.change({ target: control }); assert.equal(control.checked, true); assert.match(fixture.errors.at(-1), /Save failed/); assert.equal(key.value, 'unsaved-key');
		for (const input of fixture.document.querySelectorAll('input[type="checkbox"]')) assert.equal(input.getAttribute('role'), 'switch');
	} finally { fixture.dom.window.close(); }
});

test('both model selectors discover automatically and discard delayed replies after switching providers', async () => {
	const pending = []; const fixture = BrowserFixture.create(async (path, method, body, signal) => path === '/models' ? new Promise(resolve => pending.push({ body, signal, resolve })) : { settings: BrowserFixture.settings, html: BrowserFixture.html(BrowserFixture.settings), status: BrowserFixture.status });
	try {
		await fixture.client.loadSettings(fixture.document.querySelector('[data-ai-settings]')); const root = fixture.document.querySelector('[data-ai-configuration]'); const author = root.querySelector('[data-ai-route="authoring"]'); const search = root.querySelector('[data-ai-route="search"]'); const model = author.querySelector('[data-ai-model]'); assert.ok(model.tomselect); assert.ok(search.querySelector('[data-ai-model]').tomselect);
		const provider = author.querySelector('[name="authoring_connection"]'); provider.value = 'a'; provider.dispatchEvent(new fixture.window.Event('change', { bubbles: true })); assert.equal(pending.length, 1);
		provider.value = 'b'; provider.dispatchEvent(new fixture.window.Event('change', { bubbles: true })); assert.equal(pending.length, 2); assert.equal(pending[0].signal.aborted, true);
		pending[1].resolve({ models: [{ id: 'b-model', name: 'B model' }] }); await BrowserFixture.tick(); pending[0].resolve({ models: [{ id: 'a-model', name: 'A model' }] }); await BrowserFixture.tick(); assert.ok(model.tomselect.options['b-model']); assert.equal(model.tomselect.options['a-model'], undefined);
		model.tomselect.createItem('manual-model'); assert.equal(model.value, 'manual-model'); const searchProvider = search.querySelector('[name="search_connection"]'); searchProvider.value = 'a'; searchProvider.dispatchEvent(new fixture.window.Event('change', { bubbles: true })); assert.equal(pending.length, 3); pending[2].resolve({ models: [{ id: 'search-model', name: 'Search model' }] }); await BrowserFixture.tick(); assert.ok(search.querySelector('[data-ai-model]').tomselect.options['search-model']);
		searchProvider.value = ''; searchProvider.dispatchEvent(new fixture.window.Event('change', { bubbles: true })); assert.equal(search.querySelector('[data-ai-model]').tomselect.isDisabled, true); assert.equal(search.querySelector('[data-ai-models]').disabled, true); assert.deepEqual(fixture.errors, []);
	} finally { fixture.dom.window.close(); }
});

test('model discovery failure preserves a saved model and allows refresh without replacing the form', async () => {
	const settings = { ...BrowserFixture.settings, routes: { authoring: { connection: 'a', model: 'saved-model', protocol: 'auto' } } }; let discoveries = 0;
	const fixture = BrowserFixture.create(async path => { if (path !== '/models') return { settings, html: BrowserFixture.html(settings), status: BrowserFixture.status }; if (++discoveries === 1) throw Error('Provider unavailable'); return { models: [{ id: 'new-model', name: 'New model' }] }; });
	try {
		await fixture.client.loadSettings(fixture.document.querySelector('[data-ai-settings]')); await BrowserFixture.tick(); const root = fixture.document.querySelector('[data-ai-configuration]'); const row = root.querySelector('[data-ai-route="authoring"]'); const model = row.querySelector('[data-ai-model]'); assert.equal(model.value, 'saved-model'); assert.deepEqual(fixture.errors, ['Provider unavailable']);
		model.tomselect.clear(); model.tomselect.createItem('@cf/google/gemma-4-26b-a4b-it'); assert.equal(model.value, '@cf/google/gemma-4-26b-a4b-it'); assert.equal(row.querySelector('[data-ai-verify]').disabled, false); model.tomselect.setValue('saved-model');
		row.querySelector('[data-ai-models]').click(); await BrowserFixture.tick(); assert.equal(model.value, 'saved-model'); assert.ok(model.tomselect.options['new-model']); assert.equal(fixture.document.querySelector('[data-ai-configuration]'), root);
	} finally { fixture.dom.window.close(); }
});

test('saving endpoint approvals sends only approvals and preserves unsaved defaults and editor fields', async () => {
	const settings = { ...BrowserFixture.settings, daily_limit: 50 }; let saved; const fixture = BrowserFixture.create(async (path, method, body) => { if (method === 'PATCH') { saved = body; return { settings: { ...settings, revision: 1, private_endpoints: ['http://127.0.0.1:11434'] } }; } return { settings, html: BrowserFixture.html(settings, 'installation') }; }, true);
	try {
		await fixture.client.loadSettings(fixture.document.querySelector('[data-ai-settings]')); const root = fixture.document.querySelector('[data-ai-configuration]'); const quota = root.querySelector('[name="daily_limit"]'); quota.value = '90'; const key = root.querySelector('[name="api_key"]'); key.value = 'unsaved-key'; const form = root.querySelector('[data-ai-endpoints-form]'); form.elements.private_endpoints.value = 'http://127.0.0.1:11434'; await fixture.client.submit(form);
		assert.deepEqual(JSON.parse(JSON.stringify(saved)), { scope: 'installation', revision: 0, private_endpoints: 'http://127.0.0.1:11434' }); assert.equal(quota.value, '90'); assert.equal(key.value, 'unsaved-key'); assert.equal(fixture.document.querySelector('[data-ai-configuration]'), root); assert.equal(root.querySelector('[data-ai-config-panel="defaults"]').hidden, false);
	} finally { fixture.dom.window.close(); }
});

test('late HTTP responses cannot restore deleted rows or older enabled policies', async () => {
	const fixture = BrowserFixture.create(async () => ({ settings: BrowserFixture.settings, html: BrowserFixture.html(BrowserFixture.settings), status: BrowserFixture.status }));
	try {
		await fixture.client.loadSettings(fixture.document.querySelector('[data-ai-settings]')); const root = fixture.document.querySelector('[data-ai-configuration]');
		fixture.client.updateConfig(root, { id: 'b', deleted: true, settings: { ...BrowserFixture.settings, revision: 2, connections: [BrowserFixture.settings.connections[0]] } });
		fixture.client.updateConfig(root, { id: 'b', settings: { ...BrowserFixture.settings, revision: 1 }, html: pug.renderFile('views/ajax/ai-connection.pug', { connection: BrowserFixture.settings.connections[1], scope: 'personal', providers: AiProvider.catalog }) });
		assert.equal(root.querySelector('[data-ai-connection="b"]'), null); assert.equal(root.querySelector('option[value="b"]'), null);
		fixture.client.acceptStatus({ ...BrowserFixture.status, enabled: false, personal_enabled: false, revisions: { personal: 3 } }); fixture.client.acceptStatus(BrowserFixture.status);
		assert.equal(fixture.client.status.enabled, false);
	} finally { fixture.dom.window.close(); }
});

test('app opt-out during status loading prevents authoring dispatch', async () => {
	let resolveStatus; let calls = 0; const fixture = BrowserFixture.create(async () => { calls++; return new Promise(resolve => { resolveStatus = resolve; }); });
	try {
		const ready = fixture.client.ready('authoring'); await BrowserFixture.tick(); fixture.window.localStorage.setItem(fixture.client.localKey(), 'false'); fixture.client.update();
		resolveStatus({ status: BrowserFixture.status }); await assert.rejects(ready, /disabled in this app/); assert.equal(calls, 1);
	} finally { fixture.dom.window.close(); }
});

for (const compact of [false, true]) test(`${compact ? 'compact' : 'full'} editor discards delayed proposals without saving or replacing surrounding UI`, async () => {
	let resolveAuthor; let submitted = false; const fixture = BrowserFixture.create(async path => path === '/author' ? new Promise(resolve => { submitted = true; resolveAuthor = resolve; }) : { status: BrowserFixture.status });
	try {
		const { form, root } = await BrowserFixture.editor(fixture, compact ? null : { id: 'saved', title: 'Title', replace: 'Original', content: { version: 1, type: 'plain_text', text: 'Original' } });
		const area = form.querySelector('#replace'); area.value = 'Original';
		root.querySelector('[data-ai-prompt]').value = 'Improve this';
		root.querySelector('[data-ai-generate]').click(); for (let count = 0; count < 10 && !submitted; count++) await BrowserFixture.tick(); assert.equal(submitted, true);
		area.value = 'New user edit'; area.dispatchEvent(new fixture.window.Event('input', { bubbles: true })); assert.equal(fixture.client.bindings.get(root).job.signal.aborted, true);
		resolveAuthor({ proposal: { title: 'Title', content: { version: 1, type: 'plain_text', text: 'Delayed proposal' } }, status: BrowserFixture.status }); await BrowserFixture.tick();
		assert.equal(root.querySelector('[data-ai-proposal]').hidden, true); assert.equal(area.value, 'New user edit'); assert.equal(form.querySelector('#replace'), area); assert.equal(form.isConnected, true); assert.deepEqual(fixture.errors, []);
	} finally { fixture.dom.window.close(); }
});


test('managed selection status survives a conflicting concurrent account policy save', async () => {
	let finishPolicy; const settings = structuredClone(BrowserFixture.settings); const initial = { ...BrowserFixture.status, managed: { available: true } }; const managed = { ...initial, revisions: { personal: 1 }, effective: { authoring: { managed: true, name: 'Included', model: 'gemma' }, search: { managed: true, name: 'Included', model: 'gemma' } } };
	const fixture = BrowserFixture.create(async (path, method, body) => { if (method !== 'PATCH') return { settings, html: BrowserFixture.html(settings), status: initial }; if (body.use_managed) return { settings: { ...settings, use_managed: true, revision: 1 }, status: managed }; return new Promise((resolve, reject) => { finishPolicy = () => reject(Error('AI settings changed')); }); });
	try {
		await fixture.client.loadSettings(fixture.document.querySelector('[data-ai-settings]')); const policy = fixture.document.querySelector('[data-ai-personal]'); policy.checked = false; const pending = fixture.client.change({ target: policy }); await BrowserFixture.tick();
		const control = fixture.document.querySelector('[data-ai-managed]'); control.checked = true; await fixture.client.change({ target: control }); finishPolicy(); await assert.rejects(pending, /settings changed/);
		assert.equal(control.checked, true); assert.equal(fixture.client.status.effective.authoring.managed, true); assert.equal(fixture.client.status.revisions.personal, 1); assert.equal(policy.checked, true);
	} finally { fixture.dom.window.close(); }
});


for (const stage of ['read', 'saved reply', 'failed reply']) test('personal AI policy ignores an old connection ' + stage, async () => {
	let complete, patches = 0;
	const oldResponse = { settings: BrowserFixture.settings, status: BrowserFixture.status };
	const fixture = BrowserFixture.create(async (path, method, body) => {
		if (method !== 'PATCH') return stage === 'read' ? new Promise(resolve => { complete = () => resolve(oldResponse); }) : oldResponse;
		patches++;
		assert.equal(body.enabled, false);
		return new Promise((resolve, reject) => { complete = () => stage === 'failed reply' ? reject(Error('Old connection failed')) : resolve(oldResponse); });
	});
	try {
		const { client, document } = fixture;
		const control = document.querySelector('[data-ai-personal]');
		control.checked = false;
		const pending = client.change({ target: control });
		await BrowserFixture.tick();
		client.reset();
		const next = { ...BrowserFixture.status, identity: { account: 'second', user: 'second' }, enabled: false, personal_enabled: false };
		client.acceptStatus(next);
		complete();
		await pending;
		assert.equal(patches, stage === 'read' ? 0 : 1);
		assert.equal(client.status, next);
		assert.equal(control.checked, false);
		assert.equal(control.disabled, false);
	} finally { fixture.dom.window.close(); }
});

test('an AI refresh starting before reset cannot restore the old status', async () => {
	let complete;
	const fixture = BrowserFixture.create(() => new Promise(resolve => { complete = resolve; }));
	try {
		const pending = fixture.client.refresh();
		fixture.client.reset();
		complete({ status: BrowserFixture.status });
		await pending;
		assert.equal(fixture.client.status, null);
		assert.equal(fixture.document.querySelector('[data-ai-personal]').disabled, true);
	} finally { fixture.dom.window.close(); }
});

test('web AI header has one account switch and ignores legacy browser opt-out while apps retain it', async () => {
	const fixture = BrowserFixture.create(async () => ({ status: BrowserFixture.status }));
	try {
		const header = fixture.document.querySelector('.ai-settings-header'); assert.equal(header.querySelectorAll('[role="switch"]').length, 1); assert.equal(header.querySelector('label').textContent.trim(), 'Enable AI'); assert.equal(fixture.document.querySelector('[data-ai-local]'), null);
		fixture.window.localStorage.setItem(fixture.client.localKey(), 'false'); assert.equal(fixture.client.localEnabled(), false); fixture.client.local = false; assert.equal(fixture.client.localEnabled(), true); fixture.client.request = async () => ({ status: { ...BrowserFixture.status, enabled: false, personal_enabled: false } }); fixture.client.acceptStatus({ ...BrowserFixture.status, enabled: false, personal_enabled: false }); assert.equal(header.querySelector('[data-ai-personal]').checked, false); await assert.rejects(fixture.client.ready('authoring'), /disabled/);
		assert.match(readFileSync('public/app.js', 'utf8'), /new AiClient\(\{ local: false,/); assert.match(pug.renderFile('views/ajax/ai-controls.pug'), /data-ai-local/);
	} finally { fixture.dom.window.close(); }
});


test('included Typerelay AI controls appear only on hosted settings', () => {
	for (const scope of ['personal', 'team']) {
		const render = hosted => pug.renderFile('views/ajax/ai-configuration.pug', { settings: BrowserFixture.settings, scope, hosted, providers: AiProvider.catalog, protocols: AiProvider.protocols });
		assert.match(render(true), /data-ai-managed/); assert.doesNotMatch(render(false), /data-ai-managed|Use private Typerelay AI/); assert.match(render(false), /data-ai-connections/);
	}
});

test('removing a library clears its AI previews and invalidates an in-flight result', async t => {
	const results = ['one', 'two'].map(library => ({ library, id: library, preview: library, source: 'server' }));
	const response = { status: BrowserFixture.status, results, html: pug.renderFile('views/ajax/ai-search-results.pug', { results }) };
	const pending = Promise.withResolvers();
	let calls = 0;
	const fixture = BrowserFixture.create(async () => ++calls === 1 ? response : pending.promise);
	t.after(() => fixture.dom.window.close());
	const { document, client } = fixture;
	document.body.insertAdjacentHTML('beforeend', pug.renderFile('views/ajax/ai-search.pug'));
	const root = document.querySelector('[data-ai-search]');
	root.querySelector('details').open = true;
	client.bindSearch(root, async () => ({}), () => {});
	client.ready = async () => {};
	const search = () => client.click({ target: root.querySelector('[data-ai-search-run]') });
	await search();
	assert.equal(root.querySelectorAll('[data-ai-result]').length, 2);
	const slow = search();
	await BrowserFixture.tick();
	client.removeLibrary('one');
	pending.resolve(response);
	await slow;
	assert.equal(calls, 2);
	assert.deepEqual([...root.querySelectorAll('[data-ai-result]')].map(row => row.dataset.library), ['two']);
	assert.deepEqual(client.results.get(root).map(row => row.library), ['two']);
});

test('settings requests shared by overlapping opens render one configuration per slot', async () => {
	const pending = Promise.withResolvers();
	const requests = [];
	const fixture = BrowserFixture.create(path => { requests.push(path); return pending.promise; });
	try {
		const root = fixture.document.querySelector('[data-ai-settings]');
		const first = fixture.client.loadSettings(root);
		const second = fixture.client.loadSettings(root);
		pending.resolve({ html: BrowserFixture.html(BrowserFixture.settings), status: BrowserFixture.status });
		await Promise.all([first, second]);
		assert.deepEqual(requests, ['/settings?scope=personal']);
		assert.equal(root.querySelectorAll('[data-ai-configuration="personal"]').length, 1);
		assert.equal(root.querySelectorAll('[data-ai-routes-form]').length, 1);
	} finally { fixture.dom.window.close(); }
});

test('editing an ordinary field invalidates only the current AI binding on the persistent form', async () => {
	const fixture = BrowserFixture.create(async () => ({ status: BrowserFixture.status }));
	try {
		const { form, root } = await BrowserFixture.editor(fixture);
		const original = fixture.client.bindings.get(root);
		const aborts = [];
		original.job = { abort: () => aborts.push('old') };
		const next = root.cloneNode(true);
		root.replaceWith(next);
		fixture.client.bindAuthor(next, () => {}, () => {});
		const binding = fixture.client.bindings.get(next);
		binding.job = { abort: () => aborts.push('current') };
		binding.proposal = {};
		next.querySelector('[data-ai-proposal]').hidden = false;
		form.querySelector('#replace').dispatchEvent(new fixture.window.Event('input', { bubbles: true }));
		assert.deepEqual(aborts, ['current']);
		assert.equal(binding.proposal, null);
		assert.equal(next.querySelector('[data-ai-proposal]').hidden, true);
	} finally { fixture.dom.window.close(); }
});

for (const change of ['close', 'replace form', 'rebind author', 'change identity', 'edit snippet']) test(`authoring never reads a stale form after settings when users ${change}`, async () => {
	const settings = Promise.withResolvers();
	const calls = [];
	const fixture = BrowserFixture.create((path, method, body, signal) => { calls.push({ path, signal }); return settings.promise; });
	try {
		const { form, root } = await BrowserFixture.editor(fixture);
		let reads = 0;
		const read = () => { reads++; return { library: 'library', entry: {} }; };
		fixture.client.bindAuthor(root, read, () => {});
		const generation = fixture.client.click({ target: root.querySelector('[data-ai-generate]') });
		assert.equal(calls.length, 1);
		assert.equal(calls[0].path, '/settings');
		assert.ok(calls[0].signal);
		if (change === 'close') fixture.client.cancel();
		if (change === 'replace form') root.replaceWith(root.cloneNode(true));
		if (change === 'rebind author') fixture.client.bindAuthor(root, read, () => {});
		if (change === 'change identity') fixture.client.identity = () => 'another account';
		if (change === 'edit snippet') form.querySelector('#replace').dispatchEvent(new fixture.window.Event('input', { bubbles: true }));
		settings.resolve({ status: BrowserFixture.status });
		await generation;
		assert.equal(reads, 0);
		assert.equal(calls.length, 1);
		assert.deepEqual(fixture.errors, []);
	} finally { fixture.dom.window.close(); }
});

test('authoring rechecks cancellation after an asynchronous snippet read', async () => {
	let authors = 0;
	const fixture = BrowserFixture.create(async path => { if (path === '/author') authors++; return { status: BrowserFixture.status }; });
	try {
		const { root } = await BrowserFixture.editor(fixture);
		const reading = Promise.withResolvers(); const entry = Promise.withResolvers();
		fixture.client.bindAuthor(root, () => { reading.resolve(); return entry.promise; }, () => {});
		const generation = fixture.client.click({ target: root.querySelector('[data-ai-generate]') });
		await reading.promise;
		fixture.client.cancel();
		entry.resolve({ library: 'library', entry: {} });
		await generation;
		assert.equal(authors, 0);
		assert.deepEqual(fixture.errors, []);
	} finally { fixture.dom.window.close(); }
});

test('regenerating a draft preserves edits and discard remains unavailable during apply', async () => {
	const regeneration = Promise.withResolvers(); const applying = Promise.withResolvers();
	const proposal = text => ({ status: BrowserFixture.status, proposal: { title: text, content: { type: 'plain_text', text } } });
	let authors = 0; let pauseSettings = false;
	const fixture = BrowserFixture.create(async path => {
		if (path === '/author') return ++authors === 1 ? proposal('First proposal') : regeneration.promise;
		return pauseSettings ? applying.promise : { status: BrowserFixture.status };
	});
	try {
		const { form, root } = await BrowserFixture.editor(fixture);
		const generate = root.querySelector('[data-ai-generate]'); const draft = root.querySelector('[data-ai-draft]');
		const discard = root.querySelector('[data-ai-discard]'); const apply = root.querySelector('[data-ai-apply]');
		await fixture.client.click({ target: generate });
		const generation = fixture.client.click({ target: generate });
		await BrowserFixture.tick();
		assert.equal(authors, 2);
		draft.value = 'Reviewed original draft';
		regeneration.resolve(proposal('Delayed regeneration'));
		await generation;
		assert.equal(draft.value, 'Reviewed original draft');
		pauseSettings = true;
		const pending = fixture.client.click({ target: apply });
		assert.equal(discard.disabled, true); assert.equal(draft.readOnly, true);
		await fixture.client.click({ target: discard });
		assert.equal(root.querySelector('[data-ai-proposal]').hidden, false);
		applying.resolve({ status: BrowserFixture.status });
		await pending;
		assert.equal(form.querySelector('#replace').value, 'Reviewed original draft');
		assert.equal(form.querySelector('#snippet-title').value, 'First proposal');
		assert.equal(discard.disabled, false); assert.equal(draft.readOnly, false);
		assert.deepEqual(fixture.errors, []);
	} finally { fixture.dom.window.close(); }
});

for (const change of ['edit', 'collapse', 'close modal', 'rebind', 'cancel', 'detach', 'identity', 'unchanged']) test('AI search checks the original submission after settings: ' + change, async t => {
	const settings = Promise.withResolvers(), queries = [];
	const fixture = BrowserFixture.create(async (path, method, body) => {
		if (path === '/settings') return settings.promise;
		queries.push(body.query);
		return { status: BrowserFixture.status, results: [], html: '<div></div>' };
	});
	t.after(() => fixture.dom.window.close());
	const { document, client, window } = fixture;
	const modal = document.createElement('div'); modal.className = 'modal';
	modal.innerHTML = pug.renderFile('views/ajax/ai-search.pug'); document.body.append(modal);
	const root = modal.firstElementChild, field = root.querySelector('[data-ai-query]'), details = root.querySelector('details');
	details.open = true; field.value = 'Submitted';
	let reads = 0;
	client.bindSearch(root, async () => { reads++; return {}; }, () => {});
	const pending = client.click({ target: root.querySelector('[data-ai-search-run]') });
	if (change === 'edit') { field.value = 'Unsubmitted'; field.dispatchEvent(new window.Event('input')); }
	if (change === 'collapse') details.open = false;
	if (change === 'close modal') modal.dispatchEvent(new window.Event('hide.bs.modal'));
	if (change === 'rebind') client.bindSearch(root, async () => ({}), () => {});
	if (change === 'cancel') client.cancel();
	if (change === 'detach') root.remove();
	if (change === 'identity') client.identity = () => 'other';
	settings.resolve({ status: BrowserFixture.status });
	await pending;
	assert.equal(reads, change === 'unchanged' ? 1 : 0);
	assert.deepEqual(queries, change === 'unchanged' ? ['Submitted'] : []);
	assert.deepEqual(fixture.errors, []);
	assert.equal(client.jobs.size, 0);
});

for (const change of ['prompt', 'language', 'action']) test('AI proposals cannot replace newer instructions: ' + change, async t => {
	const author = Promise.withResolvers();
	const fixture = BrowserFixture.create(async path => path === '/author' ? author.promise : { status: BrowserFixture.status });
	t.after(() => fixture.dom.window.close());
	const { root } = await BrowserFixture.editor(fixture, { id: 'saved', trigger: 'hi', title: 'Greeting', replace: 'Hello', content: { type: 'plain_text', text: 'Hello' } });
	root.open = true;
	await fixture.client.click({ target: root.querySelector('[data-ai-edit-action="translate"]') });
	root.querySelector('[data-ai-language]').value = 'French';
	const pending = fixture.client.click({ target: root.querySelector('[data-ai-generate]') });
	await BrowserFixture.tick();
	if (change === 'action') await fixture.client.click({ target: root.querySelector('[data-ai-edit-action="improve"]') });
	else {
		const field = root.querySelector('[data-ai-' + change + ']');
		field.value = 'Spanish'; field.dispatchEvent(new fixture.window.Event('input', { bubbles: true }));
	}
	author.resolve({ status: BrowserFixture.status, proposal: { content: { type: 'plain_text', text: 'Bonjour' } } });
	await pending;
	assert.equal(root.querySelector('[data-ai-proposal]').hidden, true);
	assert.equal(root.querySelector('[data-ai-draft]').value, '');
	assert.deepEqual(fixture.errors, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import pug from 'pug';
import { BrowserSource } from './browser-source.js';
import { TemplateRuntime } from '../public/template-runtime.js';
import { RichTextRuntime } from '../public/rich-text-runtime.js';

async function page(t, html) {
	const dom = new JSDOM(html, { runScripts: 'outside-only' });
	t.after(() => dom.window.close());
	const win = dom.window;
	win.eval((await BrowserSource.script()).replace('const client = new TypeRelay();', '').replace('export { client };', 'Object.assign(window, { TypeRelay, TemplateEditor, TemplateFill, TemplateRuntime, RichTextRuntime });'));
	win.bootstrap = { Modal: { getOrCreateInstance: () => ({ show() {} }), getInstance: () => ({ hide() { throw Error('Unexpected close'); } }) } };
	return win;
}

for (const stage of ['revalidation', 'render', 'rich render', 'error']) test('closing a fill during ' + stage + ' leaves the next template alone', async t => {
	const win = await page(t, '<div id="form-modal"></div>' + pug.renderFile('./views/ajax/template-fill.pug'));
	const doc = win.document;
	const writes = [];
	const recorded = [];
	const deferred = Promise.withResolvers();
	const entered = Promise.withResolvers();
	const wait = () => { entered.resolve(); return deferred.promise; };
	win.navigator.clipboard = { writeText: text => writes.push(text), write: () => writes.push('rich') };
	const client = Object.create(win.TypeRelay.prototype);
	client.toast = () => assert.fail('Unexpected toast');
	client.richAssets = async () => ({});
	win.TemplateRuntime.render = win.RichTextRuntime.render = async (source, values, preview) => {
		if (!preview && stage.includes('render')) await wait();
		const variables = { name: { default: '', label: 'Name' } };
		return { fields: ['name'], variables, template: { ...source, variables }, text: source.text + (values.name || '') };
	};
	const fill = new win.TemplateFill(client);
	await fill.open({ type: stage === 'rich render' ? 'rich_text' : 'template', text: 'A' }, stage.includes('render') ? null : wait, () => recorded.push('A'));
	doc.querySelector('[data-answer]').value = 'Alice';
	const form = doc.querySelector('#template-fill-form');
	const submitter = form.querySelector('[type=submit]');
	const pending = form.onsubmit({ preventDefault() {}, submitter });
	await entered.promise;
	fill.modal.dispatchEvent(new win.Event('hidden.bs.modal'));
	await fill.open({ text: 'B' }, null, () => recorded.push('B'));
	if (stage === 'error') deferred.reject(Error('stale error')); else deferred.resolve();
	await pending;
	assert.deepEqual(writes, []);
	assert.deepEqual(recorded, []);
	assert.equal(doc.querySelector('#template-fill-preview').textContent, 'B');
	assert.equal(doc.querySelector('#template-fill-error').textContent, '');
	assert.equal(submitter.disabled, false);
});

test('only a merged resolution validates and sends the edited fields', async t => {
	const win = await page(t, '<div id="settings"></div><div id="form-modal"><h2 id="form-title"></h2><form id="record-form"><div id="form-fields"></div><button type="submit"></button><button data-bs-dismiss="modal"></button></form></div>');
	const doc = win.document;
	const client = Object.create(win.TypeRelay.prototype);
	const markup = pug.renderFile('./views/ajax/form.pug', { kind: 'conflict', library: { revision: 3 }, conflict: { local: {} }, current: {} });
	const requests = [];
	client.request = async (path, method, data) => method === 'GET' ? markup : requests.push(data);
	client.codeEditor = client.apply = async () => {};
	client.snippetValue = () => { throw Error('Invalid merged text'); };
	await client.reviewConflict('one', 'abc');
	const form = doc.querySelector('#record-form');
	const choice = doc.querySelector('#choice');
	doc.querySelector('#trigger').value = 'invalid space';
	assert.equal(form.checkValidity(), false);
	for (const value of ['server', 'local']) {
		choice.value = value;
		choice.dispatchEvent(new win.Event('change'));
		assert.equal(form.checkValidity(), true);
		await client.submit(new win.FormData(form));
		assert.deepEqual({ ...requests.at(-1) }, { base_library: 'one', base_revision: 3, choice: value });
	}
	choice.value = 'merged';
	choice.dispatchEvent(new win.Event('change'));
	assert.equal(form.checkValidity(), false);
	await assert.rejects(client.submit(new win.FormData(form)), /Invalid merged text/);
	assert.equal(requests.length, 2);
});

test('the two renderers share a retryable download', async t => {
	const original = globalThis.fetch;
	t.after(() => { globalThis.fetch = original; TemplateRuntime.module = undefined; });
	let requests = 0;
	globalThis.fetch = async () => {
		if (++requests === 1) throw Error('offline');
		return new Response(await readFile(process.env.TYPERELAY_WASM || '/usr/local/share/typerelay/template.wasm'), { headers: { 'Content-Type': 'application/wasm' } });
	};
	await assert.rejects(RichTextRuntime.render({ markdown: 'Hi' }), /offline/);
	const [plain, rich] = await Promise.all([TemplateRuntime.render({ text: 'Hi', variables: {} }), RichTextRuntime.render({ markdown: '**Hi**' })]);
	assert.equal(plain.text, 'Hi');
	assert.match(rich.html, /<strong>Hi<\/strong>/);
	assert.equal(requests, 2);
});

test('renaming a literal snippet keeps key markers out of the preview and saved template', async t => {
	const text = '{{key:enter}} {{invalid:literal}}';
	const win = await page(t, '<form><input id="snippet-type" name="type" value="plain_text"><input name="title" value="Renamed"><textarea id="replace" name="replace" data-original-type="plain_text">' + text + '</textarea>' + pug.renderFile('./views/ajax/template-editor.pug', { snippet: null }) + '</form>');
	const client = Object.create(win.TypeRelay.prototype);
	client.templateEditor = new win.TemplateEditor(client);
	win.TemplateRuntime.render = t.mock.fn(() => { throw Error('Unexpected parsing'); });
	client.templateEditor.attach();
	const saved = await client.snippetValue(new win.FormData(win.document.querySelector('form')));
	assert.equal(saved.title, 'Renamed');
	assert.equal(saved.content.type, 'plain_text');
	assert.equal(saved.content.text, text);
	assert.equal(win.TemplateRuntime.render.mock.callCount(), 0);
	assert.equal(win.document.querySelector('#template-preview').hidden, true);
});

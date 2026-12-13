// Frontend checks are supplied for the user to run; they are not part of agent-run backend checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Items } from '../src/items.ts';
import { TemplateRuntime } from '../../server/public/template-runtime.js';
const require = createRequire(new URL('../../server/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const pug = require('pug');
const render = pug.compileFile(fileURLToPath(new URL('../views/ajax/row.pug', import.meta.url)));

class Fixture {
 constructor(options) {
  this.dom = new JSDOM('<main><input id="filter" value="greeting"><section id="panel"><div id="snippets"></div></section><textarea id="draft">Unsaved draft</textarea></main>', options);
  this.list = this.dom.window.document.getElementById('snippets');
  this.libraries = [{ _id: 'library', name: 'Team', editor_revision: 1, permissions: { read: true, edit: true }, records: ['one','two'].map(id => ({ id, title: id, trigger: id, revision: 1, record_key: id + '-original', content: { version: 1, type: 'plain_text', text: 'Original' } })) }];
 }
 update() { Items.update(this.list, this.libraries, render); }
}

test('save updates one item while keeping panel, other rows, filter and draft', () => {
 const fixture = new Fixture(); fixture.update();
 const panel = fixture.list.parentElement; const first = fixture.list.children[0]; const second = fixture.list.children[1]; fixture.list.scrollTop = 75;
 fixture.libraries[0].records[0].content.text = 'Edited immediately'; fixture.update();
 assert.equal(fixture.list.parentElement, panel); assert.equal(fixture.list.children[1], second); assert.notEqual(fixture.list.children[0], first);
 assert.match(fixture.list.children[0].textContent, /Edited immediately/); assert.equal(fixture.list.scrollTop, 75);
 assert.equal(fixture.dom.window.document.getElementById('filter').value, 'greeting'); assert.equal(fixture.dom.window.document.getElementById('draft').value, 'Unsaved draft'); fixture.dom.window.close();
});

test('duplicate snapshots do not duplicate rows; create/delete preserve the list', () => {
 const fixture = new Fixture(); fixture.update(); const first = fixture.list.firstElementChild;
 fixture.update(); assert.equal(fixture.list.firstElementChild, first); assert.equal(fixture.list.children.length, 2);
 fixture.libraries[0].records.push({ ...fixture.libraries[0].records[0], id: 'three' }); fixture.update(); assert.equal(fixture.list.children.length, 3);
 fixture.libraries[0].records.splice(1, 1); fixture.update(); assert.equal(fixture.list.children.length, 2); assert.equal(fixture.list.firstElementChild, first); fixture.dom.window.close();
});

test('updating a focused row preserves its initiating control', () => {
 const fixture = new Fixture(); fixture.update(); fixture.list.querySelector('[data-use]').focus();
 fixture.libraries[0].records[0].title = 'Renamed'; fixture.update();
 assert.equal(fixture.dom.window.document.activeElement.dataset.use, 'one'); fixture.dom.window.close();
});

test('synced rows move into snapshot order without losing focused controls or unchanged nodes', () => {
 const fixture = new Fixture();
 try {
  fixture.update(); const [one, two] = fixture.list.children;
  const edit = two.querySelector('[data-swipe-side]'); edit.focus();
  const library = fixture.libraries[0]; const [a, b] = library.records;
  library.records = [{ ...a, id: 'three' }, b, a]; fixture.update();
  assert.deepEqual([...fixture.list.children].map(row => row.dataset.key), ['library:three', 'library:two', 'library:one']);
  assert.equal(fixture.list.children[1], two); assert.equal(fixture.list.children[2], one);
  assert.equal(fixture.dom.window.document.activeElement, edit);
 } finally { fixture.dom.window.close(); }
});

test('body-mounted SweetAlert toasts and dialogs use all four safe-area insets', async () => {
 const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');
 const dom = new JSDOM('<body><div class="swal2-container swal2-top-end"></div><div class="swal2-container swal2-center"></div></body>');
 const style = dom.window.document.createElement('style');
 style.textContent = css.match(/\.swal2-container\s*\{[^}]+}/)?.[0] ?? '';
 dom.window.document.head.append(style);
 try {
  const sides = ['top', 'right', 'bottom', 'left'];
  sides.forEach((side, i) => dom.window.document.documentElement.style.setProperty(`--app-inset-${side}`, `${i + 1}rem`));
  const padding = sides.map((_, i) => `calc(0.625em + ${i + 1}rem)`).join(' ');
  for (const overlay of dom.window.document.body.children) assert.equal(dom.window.getComputedStyle(overlay).getPropertyValue('--swal2-container-padding'), padding);
 } finally { dom.window.close(); }
});


async function detailFixture() {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const methods = source.slice(source.indexOf(' static reconcile('), source.indexOf(' static searchTimer')) + source.slice(source.indexOf(' static switchScreen('), source.indexOf(' static configureEditor(')) + source.slice(source.indexOf(' static findDetail('), source.indexOf(' static showSettings(')) + source.slice(source.indexOf(' static swipeAction ='), source.indexOf(' static async deleteSnippet('));
 const shell = pug.renderFile(fileURLToPath(new URL('../views/ajax/shell.pug', import.meta.url)));
 const dom = new JSDOM(shell, { runScripts: 'outside-only' });
 const { document, Event } = dom.window;
 const detail = document.querySelector('#detail-modal');
 const modal = node => ({
  show() { node.classList.add('show'); },
  hide() { node.dispatchEvent(new Event('hide.bs.modal')); node.classList.remove('show'); node.dispatchEvent(new Event('hidden.bs.modal')); },
 });
 const Auth = { version: 1, tokens: {}, assert(version) { assert.equal(version, Auth.version); } };
 const templates = Object.fromEntries(['edit', 'fill', 'review'].map(name => [name, pug.compileFile(fileURLToPath(new URL('../views/ajax/' + name + '.pug', import.meta.url)))]));
 Object.assign(dom.window, { ...templates, Auth, Modal: { getInstance: modal, getOrCreateInstance: modal }, Preview: {}, TemplateEditor: class {}, TemplateRuntime, Items: { update() {} }, SwipeRows: { bind() {} }, libraryFilter: () => '<button></button>', row: () => '' });
 const events = source.slice(source.indexOf("  const detail = MobileApp.$('detail-modal');", source.indexOf(' static async start()')), source.indexOf("  MobileApp.$('form-modal').addEventListener('hide.bs.modal'"));
 dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static detailRequest = 0; static $(id) { return document.getElementById(id); } static filter() {} static configureEditor() {} static enhanceEditorSelects() {} static scheduleDraft() {} static fragment(html) { const template = document.createElement("template"); template.innerHTML = html; return template.content.firstElementChild; } static error(error) { throw error; } ' + methods + '}\n' + events));
 const app = dom.window.MobileApp;
 const [a, b] = ['one', 'two'].map(id => ({ id, title: id, trigger: id, revision: 1, record_key: id + '-original' }));
 const library = { _id: 'library', name: 'Personal', permissions: { read: true, edit: false }, records: [a, b] };
 const state = { generation: 'one', libraries: [library], conflicts: [], pending: 0 };
 app.state = state;
 return { dom, app, Auth, document, detail, state, library, a, b };
}

for (const change of ['signed out', 'revoked', 'removed', 'edited', 'equal revision', 'unrelated']) test('swipe Copy during sync when ' + change, async () => {
 const { dom, app, Auth, state, library, a } = await detailFixture();
 try {
  const pending = Promise.withResolvers(); const usage = []; const copied = [];
  a.content = {}; app.toast = () => {};
  dom.window.Native = {
   call: async (action, request) => {
    assert.equal(request.generation, 'one');
    if (action === 'keyboard_render') return pending.promise;
    usage.push([action, request.generation, request.selection_key]);
   },
   plugin: { copy: async output => copied.push(output.text) },
  };
  const copy = app.copySnippet(library, a);
  state.generation = 'two';
  if (change === 'signed out') ++Auth.version;
  if (change === 'revoked') library.permissions.read = false;
  if (change === 'removed') library.records.shift();
  if (change === 'edited') ++a.revision;
  if (change === 'equal revision') a.record_key = 'new-content';
  pending.resolve({ text: 'Private', selection_key: 'bound' }); await copy;
  assert.deepEqual(copied, change === 'unrelated' ? ['Private'] : []);
  assert.deepEqual(usage, change === 'unrelated' ? [['keyboard_usage', 'one', 'bound']] : []);
 } finally { dom.window.close(); }
});

test('a fill preview cannot copy an unseen replacement before the drawer closes', async () => {
 const { dom, app, library, a, state, document } = await detailFixture();
 try {
  const requests = [];
  app.busy = (_button, run) => run();
  dom.window.Native = { call: async (_action, request) => { requests.push(request); return { text: 'Offline A', fields: [] }; } };
  await app.use(library, a);
  assert.equal(requests[0].record_key, a.record_key);
  library.records[0] = { ...a, record_key: 'remote', content: { type: 'plain_text', text: 'Server B' } };
  state.generation = 'two';
  document.querySelector('#fill-form').requestSubmit();
  assert.equal(requests.length, 1);
 } finally { dom.window.close(); }
});

test('a delayed swipe never acts on a replacement with the same ID and revision', async () => {
 const { dom, app, library, a } = await detailFixture();
 try {
  library.permissions.edit = true;
  a.content = { type: 'plain_text', text: 'Offline A' };
  const row = JSDOM.fragment(render({ library, snippet: a })).firstElementChild;
  const seen = [];
  app.copySnippet = app.openEditor = app.deleteSnippet = async (_library, snippet) => seen.push(snippet.content.text);
  app.swipeAction('copy', row);
  library.records[0] = { ...a, record_key: 'replacement', content: { type: 'plain_text', text: 'Server B' } };
  for (const action of ['copy', 'edit', 'delete']) app.swipeAction(action, row);
  assert.deepEqual(seen, ['Offline A']);
 } finally { dom.window.close(); }
});

test('resuming a legacy or conflicted draft never adopts the current record key', async () => {
 const { dom, app, state, library, a } = await detailFixture();
 try {
  library.permissions.edit = true;
  for (const record_key of [undefined, 'older', a.record_key]) {
   state.draft = { editing: { id: a.id, library: library._id, record_revision: a.revision, record_key } };
   app.openEditor = async (_library, snippet, draft) => {
    assert.equal(draft.editing.record_key, record_key);
    assert.equal(snippet, record_key === a.record_key ? a : undefined);
   };
   await app.resumeDraft();
  }
 } finally { dom.window.close(); }
});

test('a stale or pre-upgrade draft cannot change libraries through the editor selector', async () => {
 const { dom, app, state, library, a, document } = await detailFixture();
 try {
  app.input = app.$;
  library.permissions.edit = true;
  state.libraries.push({ ...library, _id: 'other', name: 'Other' });
  for (const record_key of [undefined, 'stale']) {
   const editing = { id: a.id, operation_id: 'existing', library: library._id, record_revision: a.revision, record_key };
   state.draft = { editing, fields: { trigger: 'original', replace: 'Offline draft' } };
   await app.resumeDraft();
   const selector = document.querySelector('#edit-library');
   assert.equal(selector.disabled, true);
   assert.ok(document.querySelector('#save-as-new'));
   selector.value = 'other';
   selector.dispatchEvent(new dom.window.Event('change'));
   assert.equal(app.editing.id, a.id);
   assert.equal(app.editing.library, library._id);
   assert.equal(app.editing.record_key, record_key);
   app.editing = null;
  }
 } finally { dom.window.close(); }
});

test('fill fields preserve an initial newline in a multiline default', async () => {
 const { dom, app, document, library, a } = await detailFixture();
 try {
  const value = '\nFirst line\nSecond line';
  dom.window.Native = { call: async () => ({ fields: ['notes'], template: { variables: { notes: { default: value, multiline: true } } }, text: value }) };
  await app.use(library, a);
  assert.equal(new dom.window.FormData(document.querySelector('#fill-form')).get('notes'), value);
 } finally { dom.window.close(); }
});

test('right swipe releases the displayed action at the threshold and falls back when far is unavailable', async () => {
 const fixture = new Fixture({ runScripts: 'outside-only' }); fixture.update();
 const { dom, list } = fixture;
 try {
  const source = await readFile(new URL('../src/swipes.ts', import.meta.url), 'utf8');
  dom.window.eval(stripTypeScriptTypes(source).replace('export class SwipeRows', 'window.SwipeRows = class SwipeRows'));
  const { SwipeRows } = dom.window;
  const row = list.firstElementChild; Object.defineProperty(row, 'clientWidth', { value: 400 });
  const actions = []; SwipeRows.bind(list, action => actions.push(action));
  const swipe = (offset, expected) => {
   const event = { target: row, pointerId: 1, clientX: 0, clientY: 0, preventDefault() {} };
   SwipeRows.start(event); SwipeRows.move({ ...event, clientX: offset });
   SwipeRows.refresh(list);
   assert.equal(row.querySelector('[data-swipe-side="right"] [data-swipe-label]').textContent, SwipeRows.meta(expected).label);
   SwipeRows.finish(event); assert.equal(actions.pop(), expected);
  };
  const threshold = SwipeRows.commitThreshold(row);
  swipe(threshold - 1, 'edit'); swipe(threshold, 'delete');
  SwipeRows.preferences.rightFar = 'none'; swipe(threshold + 10, 'edit');
  row.dataset.editable = 'false'; SwipeRows.preferences.right = 'copy'; SwipeRows.preferences.rightFar = 'delete';
  swipe(threshold + 10, 'copy');
 } finally { dom.window.close(); }
});

test('template answers refresh only the current drawer preview and ignore stale renders', async () => {
 const { dom, app, library, a } = await detailFixture();
 try {
  const renders = [];
  const tabPreview = text => ({ text, tab_actions: 1, steps: [{ kind: 'text', text }, { kind: 'tab' }] });
  dom.window.Native = { call: async (action, request) => { assert.equal(action, 'keyboard_render'); if (!request.values) return { ...tabPreview('Hello [name]'), fields: ['name'], variables: {} }; return new Promise((resolve, reject) => renders.push({ request, resolve, reject })); } };
  await app.use(library, a);
  const form = dom.window.document.querySelector('#fill-form'); const field = form.querySelector('textarea'); const preview = form.querySelector('#insert-preview');
  assert.equal(preview.textContent, 'Hello [name]⇥ [Tab key]');
  assert.match(form.textContent, /Tab key actions cannot run on mobile/);
  assert.equal(form.querySelector('[type=submit]').disabled, true);
  field.focus(); field.value = 'First'; field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  field.value = 'Latest'; field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(renders[1].request.values.name, 'Latest'); assert.equal(renders[1].request.preview, true);
  renders[1].resolve(tabPreview('Hello Latest')); await new Promise(resolve => setImmediate(resolve));
  assert.equal(preview.textContent, 'Hello Latest⇥ [Tab key]'); assert.equal(dom.window.document.activeElement, field);
  renders[0].resolve({ text: 'Hello First' }); await new Promise(resolve => setImmediate(resolve)); assert.equal(preview.textContent, 'Hello Latest⇥ [Tab key]');
  field.value = 'Closed'; field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  dom.window.document.querySelector('#detail-modal').classList.remove('show'); renders[2].resolve({ text: 'Closed drawer' }); await new Promise(resolve => setImmediate(resolve)); assert.equal(preview.textContent, 'Hello Latest⇥ [Tab key]');
  dom.window.document.querySelector('#detail-modal').classList.add('show'); field.value = 'Replaced'; field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await app.use(library, a); renders[3].resolve({ text: 'Old drawer' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(dom.window.document.querySelector('#insert-preview').textContent, 'Hello [name]⇥ [Tab key]');
 } finally { dom.window.close(); }
});

for (const outcome of ['slow', 'removed', 'rejected']) test(`a ${outcome} first preview never replaces the latest drawer`, async () => {
 const { dom, app, document, library, a, b } = await detailFixture();
 try {
  const pending = Promise.withResolvers();
  dom.window.Native = { call: async (_action, { id }) => id === a.id ? pending.promise : { text: 'Second answer', fields: [] } };
  const first = app.use(library, a);
  await app.use(library, b);
  const form = document.querySelector('#fill-form');
  if (outcome === 'removed') { library.records.shift(); app.reconcile(app.state); }
  if (outcome === 'rejected') pending.reject(Error('Stale render'));
  else pending.resolve({ text: 'First answer', fields: [] });
  await first;
  assert.ok(form);
  assert.equal(document.querySelector('#fill-form'), form);
  assert.equal(document.querySelector('#insert-preview').textContent, 'Second answer');
 } finally { dom.window.close(); }
});

for (const access of ['removed', 'revoked', 'signed out', 'equal revision']) test(`a ${access} snippet preview is discarded and its open drawer is cleared`, async () => {
 const { dom, app, Auth, document, detail, state, library, a } = await detailFixture();
 try {
  const pending = Promise.withResolvers();
  const rendered = { text: 'Private answer', fields: [] };
  const removeAccess = () => {
   if (access === 'removed') library.records.shift();
   if (access === 'equal revision') a.record_key = 'new-content';
   if (access === 'revoked') library.permissions.read = false;
   if (access === 'signed out') { ++Auth.version; Auth.tokens = null; }
   app.reconcile(state);
  };
  dom.window.Native = { call: async () => rendered };
  await app.use(library, a);
  assert.equal(detail.classList.contains('show'), true);
  dom.window.Native = { call: async () => pending.promise };
  const preview = app.use(library, a);
  removeAccess();
  assert.equal(document.querySelector('#fill-form'), null);
  assert.equal(detail.classList.contains('show'), false);
  await app.showReview('conflicts');
  const review = document.querySelector('#detail-content').firstElementChild;
  assert.ok(review);
  pending.resolve(rendered);
  await preview;
  assert.equal(document.querySelector('#detail-content').firstElementChild, review);
  assert.equal(document.querySelector('#fill-form'), null);
  assert.equal(detail.classList.contains('show'), true);
 } finally { dom.window.close(); }
});

test('removing an open snippet lets a newer preview open after the drawer closes', async () => {
 const { dom, app, document, detail, state, library, a, b } = await detailFixture();
 try {
  const { Event, Modal } = dom.window;
  const second = Promise.withResolvers();
  dom.window.Native = { call: async (_action, { id }) => id === a.id ? { text: 'First answer', fields: [] } : second.promise };
  await app.use(library, a);
  const replacement = app.use(library, b);
  Modal.getInstance = () => ({ hide() { detail.dispatchEvent(new Event('hide.bs.modal')); detail.classList.remove('show'); } });
  library.records.shift();
  app.reconcile(state);
  second.resolve({ text: 'Second answer', fields: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.querySelector('#fill-form'), null);
  detail.dispatchEvent(new Event('hidden.bs.modal'));
  await replacement;
  assert.equal(detail.classList.contains('show'), true);
  assert.equal(document.querySelector('#insert-preview').textContent, 'Second answer');
 } finally { dom.window.close(); }
});

for (const destination of ['settings', 'editor']) test(`navigating to the ${destination} discards a pending snippet drawer`, async () => {
 const { dom, app, document, detail, library, a } = await detailFixture();
 try {
  const preview = Promise.withResolvers();
  dom.window.Native = { call: async () => preview.promise };
  const rendering = app.use(library, a);
  if (destination === 'editor') {
   library.permissions.edit = true;
   await app.openEditor(library);
   assert.equal(document.querySelector('#form-modal').classList.contains('show'), true);
  } else {
   app.switchScreen('settings');
   assert.equal(document.querySelector('#settings-screen').hidden, false);
  }
  preview.resolve({ text: 'Late answer', fields: [] });
  await rendering;
  assert.equal(document.querySelector('#fill-form'), null);
  assert.equal(detail.classList.contains('show'), false);
 } finally { dom.window.close(); }
});


test('a resumed stale draft saves as new without overwriting the original or duplicating a retry', async () => {
 const dom = new JSDOM('<div id="form-modal"><div id="editor-content"><button id="save"></button><button id="save-as-new"></button><button id="delete-editor-item"></button></div></div>', { runScripts: 'outside-only' });
 try {
  for (const [id, value] of Object.entries({ title: 'Local draft', trigger: 'shared', 'snippet-type': 'plain_text', language: 'plain_text', replace: 'Hello {{name}}', 'edit-library': 'library' })) { const field = dom.window.document.createElement('input'); field.id = id; field.value = value; dom.window.document.body.append(field); }
  const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  const methods = source.slice(source.indexOf(' static async persistDraft('), source.indexOf(' static async use('));
  dom.window.TemplateRuntime = TemplateRuntime;
  const remote = { id: 'original', revision: 2, text: 'Remote version' }; const saves = []; let draft; let failCopy = true; const copies = new Map();
  dom.window.Native = { call: async (action, request) => {
   if (action === 'draft') { draft = structuredClone(request.draft); return {}; }
   assert.equal(action, 'save'); assert.equal(dom.window.document.getElementById('editor-content').inert, true); assert.equal(dom.window.MobileApp.editorSaving, true); saves.push(structuredClone(request));
   if (request.id) throw new Error('This snippet changed');
   assert.equal(draft.editing.operation_id, request.operation_id); assert.equal(draft.editing.id, undefined);
   if (failCopy) { assert.equal(dom.window.document.querySelector('#save').disabled, true); failCopy = false; throw new Error('Connection unavailable'); }
   if (!copies.has(request.operation_id)) copies.set(request.operation_id, { id: 'new-snippet', ...request.entry });
   return { id: 'new-snippet' };
  } };
  dom.window.Modal = { getInstance: () => ({ hide() {} }) };
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static draftJob = Promise.resolve(); static editorDirty = true; static template = { variables: { name: { required: true } }, content: async () => ({ variables: { name: { required: true } } }) }; static $(id) { return document.getElementById(id); } static input(id) { return this.$(id); } static async load() {} static switchScreen() {} static toast() {} static async sync() {} ' + methods + '}'));
  const app = dom.window.MobileApp; app.editing = { library: 'library', id: 'original', record_revision: 1, revision: 1, operation_id: 'old-operation' };
  const saveButton = dom.window.document.querySelector('#save'); saveButton.disabled = true; await app.saveAsNew(); assert.equal(app.editing.id, 'original'); assert.equal(saves.length, 0); saveButton.disabled = false;
  let finishEdit;
  app.richView = { pending: [new Promise(resolve => { finishEdit = resolve; })], content: () => app.input('replace').value };
  const attempt = app.save();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saves.length, 0);
  assert.equal(dom.window.document.getElementById('editor-content').inert, true);
  finishEdit(); await assert.rejects(attempt, /This snippet changed/); assert.equal(dom.window.document.getElementById('editor-content').inert, false); assert.equal(app.editorSaving, false); assert.equal(saves[0].id, 'original'); assert.equal(saves[0].record_revision, 1);
  const copy = app.saveAsNew(); await app.saveAsNew(); await assert.rejects(copy, /Connection unavailable/);
  assert.equal(dom.window.document.querySelector('#save').disabled, false); assert.equal(saves.length, 2); const pending = saves[1]; assert.equal(pending.id, undefined); assert.equal(pending.record_revision, undefined); assert.notEqual(pending.operation_id, 'old-operation');
  assert.equal(pending.source_library, 'library');
  assert.equal(pending.entry.trigger, ''); assert.equal(pending.entry.replace, 'Hello {{name}}'); assert.equal(pending.entry.variables.name.required, true);
  assert.equal(draft.fields.replace, 'Hello {{name}}'); assert.equal(draft.fields.trigger, '');
  await app.save(); assert.equal(dom.window.document.getElementById('editor-content').inert, false); assert.equal(app.editorSaving, false); assert.equal(saves[2].operation_id, pending.operation_id); assert.equal(copies.size, 1); assert.equal(draft, null);
  assert.deepEqual(remote, { id: 'original', revision: 2, text: 'Remote version' });
 } finally { dom.window.close(); }
});

test('email confirmation banner follows the status and Resend posts once', async () => {
 const dom = new JSDOM('<div id="email-confirmation" hidden><button id="email-confirmation-resend"></button></div>', { runScripts: 'outside-only' });
 try {
  const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  const refresh = source.slice(source.indexOf(' static async refreshEmailConfirmation('), source.indexOf(' static subscribe')); const busy = source.slice(source.indexOf(' static async busy('), source.indexOf(' static subscribe'));
  const handler = source.split('\n').find(line => line.includes("MobileApp.$('email-confirmation-resend').onclick")).replace(/^\s*MobileApp\.\$\('email-confirmation-resend'\)\.onclick = /, 'window.resend = ').replace(/ as HTMLButtonElement/, '');
  const calls = []; let confirmed = false; const toasts = [];
  dom.window.Auth = { tokens: {}, request: async (path, method) => { calls.push(method); return method === 'GET' ? { confirmed } : { message: 'Sent' }; } };
  dom.window.Preview = { enabled: false };
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static $(id) { return document.getElementById(id); } static toast(message) { window.toasts.push(message); } static error(error) { throw error; } ' + refresh + busy + '}') + '\n' + stripTypeScriptTypes(handler.replace(/^\s+/, '')));
  dom.window.toasts = toasts; const banner = dom.window.document.getElementById('email-confirmation');
  await dom.window.MobileApp.refreshEmailConfirmation(); assert.equal(banner.hidden, false);
  dom.window.resend(); await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(calls, ['GET', 'POST']); assert.deepEqual(toasts, ['Sent']);
  confirmed = true; await dom.window.MobileApp.refreshEmailConfirmation(); assert.equal(banner.hidden, true);
  dom.window.Auth.tokens = null; confirmed = false; await dom.window.MobileApp.refreshEmailConfirmation(); assert.equal(banner.hidden, true);
 } finally { dom.window.close(); }
});

test('updates map rows by key: renders only the changed row and removes stale ones', () => {
 const fixture = new Fixture(); fixture.update(); const [first, second] = fixture.list.children; let renders = 0;
 const counting = values => { renders++; return render(values); };
 fixture.libraries[0].records[1].title = 'Changed'; Items.update(fixture.list, fixture.libraries, counting);
 assert.equal(renders, 1); assert.equal(fixture.list.children[0], first); assert.notEqual(fixture.list.children[1], second);
 fixture.libraries[0].records.shift(); Items.update(fixture.list, fixture.libraries, counting); assert.equal(fixture.list.children.length, 1); fixture.dom.window.close();
});

test('mobile signup shares the sign-in guard and restores the EU server on return', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const shell = pug.renderFile(fileURLToPath(new URL('../views/ajax/shell.pug', import.meta.url)));
 const dom = new JSDOM(shell, { runScripts: 'outside-only' });
 const { document } = dom.window;
 const hostedServers = { us: 'https://app.typerelay.com', eu: 'https://app-eu.typerelay.com' };
 const calls = [];
 let finish;
 const Auth = { begin: async (server, signup) => {
  calls.push({ server, signup });
  Auth.lastServer = server;
  await new Promise(resolve => { finish = resolve; });
 } };
 Object.assign(dom.window, { Auth, hostedServers, Items, row: render, SwipeRows: { bind() {} }, Preview: { enabled: false } });
 const restore = source.slice(source.indexOf(' static restoreLoginServer()'), source.indexOf(' static async start()'));
 const handlers = source.slice(source.indexOf("  const form = MobileApp.$('login-form')"), source.indexOf("  MobileApp.$('settings-sync').onclick"));
 dom.window.eval(stripTypeScriptTypes("window.MobileApp = class MobileApp { static $(id) { return document.getElementById(id); } static input(id) { return this.$(id); }" + restore + source.slice(source.indexOf(" static reconcile("), source.indexOf(" static searchTimer")) + "static filter() {} };" + handlers));
 document.querySelector('#signup-eu').click();
 document.querySelector('#signup-us').click();
 document.querySelector('#login-form').requestSubmit();
 assert.deepEqual(calls, [{ server: hostedServers.eu, signup: true }]);
 finish();
 await new Promise(resolve => setImmediate(resolve));
 const state = { libraries: [], conflicts: [], pending: 0 };
 Auth.tokens = {};
 dom.window.MobileApp.reconcile(state);
 Auth.tokens = null;
 dom.window.MobileApp.reconcile(state);
 document.querySelector('#login-form').requestSubmit();
 assert.deepEqual(calls[1], { server: hostedServers.eu, signup: false });
 finish();
 dom.window.close();
});

test('title edits preserve plain literal markers and new marker edits use the template renderer', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const methods = source.slice(source.indexOf(' static async persistDraft('), source.indexOf(' static async use('));
 const edit = pug.compileFile(fileURLToPath(new URL('../views/ajax/edit.pug', import.meta.url)));
 const library = new Fixture().libraries[0];
 const snippet = library.records[0];
 snippet.content = { type: 'plain_text', text: 'literal {{key:tab}} {{name}} {{bad' };
 const dom = new JSDOM('<div id="editor-content">' + edit({ libraries: [library], library, snippet }) + '</div>', { runScripts: 'outside-only' });
 try {
  const saved = []; const drafts = [];
  dom.window.TemplateRuntime = TemplateRuntime;
  dom.window.Native = { call: async (action, request) => { if (action === 'save') saved.push(request.entry); if (action === 'draft' && request.draft) drafts.push(request.draft); } };
  dom.window.Modal = { getInstance: () => null };
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static $(id) { return document.getElementById(id); } static input(id) { return this.$(id); } static draftJob = Promise.resolve(); static async load() {} static switchScreen() {} static toast() {} static async sync() {} ' + methods + '}'));
  const app = dom.window.MobileApp;
  const area = app.input('replace');
  let parsed = 0;
  const templateEditor = await readFile(new URL('../../server/public/template-editor.js', import.meta.url), 'utf8');
  dom.window.eval(templateEditor.slice(templateEditor.indexOf('export class TemplateEditor'), templateEditor.indexOf('export class TemplateFill')).replace('export class TemplateEditor', 'window.TemplateEditor = class TemplateEditor'));
  app.template = new dom.window.TemplateEditor(app);
  app.template.attach();
  assert.equal(app.$('template-preview').hidden, true);
  assert.equal(app.$('template-error').textContent, '');
  app.template.content = async () => { parsed++; return { variables: {} }; };
  app.input('title').value = 'Renamed';
  for (const text of [snippet.content.text, String.raw`\{{key:tab}}`, '{{name}}']) {
   app.editing = { id: snippet.id, record_key: snippet.record_key }; app.editorDirty = true;
   area.value = text;
   await app.save();
  }
  assert.equal(parsed, 2);
  assert.deepEqual(saved.map(entry => entry.type), ['plain_text', 'template', 'template']);
  assert.equal(drafts[0].editing.record_key, snippet.record_key);
  assert.equal(drafts[0].original.text, snippet.content.text);
  const resumed = JSDOM.fragment(edit({ library, libraries: [library], draft: drafts[0] })).querySelector('#replace');
  assert.equal(resumed.defaultValue, snippet.content.text);
  assert.equal(resumed.dataset.originalType, 'plain_text');
 } finally { dom.window.close(); }
});

test('saving locks the editor and dismissal until completion or failure', async () => {
 const dom = new JSDOM('<div id="form-modal"><div id="editor-content"></div></div>', { runScripts: 'outside-only' });
 try {
  for (const [id, value] of Object.entries({ title: 'Title', trigger: 'trigger', 'snippet-type': 'plain_text', language: 'plain_text', replace: 'Text', 'edit-library': 'library' })) { const field = dom.window.document.createElement('input'); field.id = id; field.value = value; dom.window.document.getElementById('editor-content').append(field); }
  const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  const methods = source.slice(source.indexOf(' static async persistDraft('), source.indexOf(' static async use('));
  const dismissal = stripTypeScriptTypes(source.slice(source.indexOf("  MobileApp.$('form-modal').addEventListener('hide.bs.modal'"), source.indexOf("  const form = MobileApp.$('login-form')", source.indexOf(' static async start()'))));
  dom.window.TemplateRuntime = TemplateRuntime;
  let rejectSave; dom.window.Native = { call: async action => { if (action === 'save') return new Promise((_, reject) => { rejectSave = reject; }); return {}; } };
  dom.window.Modal = { getInstance: () => ({ hide() { throw Error('Must remain open'); } }) };
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static draftJob = Promise.resolve(); static editorDirty = true; static editing = { library: "library" }; static template = { variables: {}, content: async () => ({ variables: {} }) }; static $(id) { return document.getElementById(id); } static input(id) { return this.$(id); } ' + methods + '}') + '\n' + dismissal);
  const app = dom.window.MobileApp; const save = app.save(); await new Promise(resolve => setImmediate(resolve));
  const editor = dom.window.document.getElementById('editor-content'); const modal = dom.window.document.getElementById('form-modal');
  assert.equal(editor.inert, true); assert.equal(modal.dispatchEvent(new dom.window.Event('hide.bs.modal', { cancelable: true })), false);
  rejectSave(Error('Save failed')); await assert.rejects(save, /Save failed/);
  assert.equal(editor.inert, false); assert.equal(modal.dispatchEvent(new dom.window.Event('hide.bs.modal', { cancelable: true })), true);
 } finally { dom.window.close(); }
});

test('saving a mobile rich snippet caches the image and preserves the same URL in text and links', async () => {
 const dom = new JSDOM('<div id="editor-content"></div>', { runScripts: 'outside-only' });
 try {
  const url = 'https://example.test/picture';
  const prefix = '🌲 ' + url + '\n\n[Original](' + url + ') ';
  const markdown = prefix + '![Tree](' + url + ')';
  const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
  const save = source.slice(source.indexOf(' static async persistDraft('), source.indexOf(' static async use('));
  const calls = [];
  dom.window.ImageSources = (await import('../../server/browser/image-sources.js')).ImageSources;
  dom.window.TemplateRuntime = { storageType: TemplateRuntime.storageType, call: async (operation, input) => {
   assert.equal(operation, 'rich_text_images');
   assert.equal(input, markdown);
   return [{ html: '<img src="' + url + '" alt="Tree">', label: 'Tree', start: Buffer.byteLength(prefix), end: Buffer.byteLength(markdown) }];
  } };
  dom.window.Native = { call: async (action, request) => { if (action === 'save') calls.push(request.entry.replace); } };
  dom.window.Modal = { getInstance: () => null };
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static $(id) { return document.getElementById(id); } static input(id) { return { value: id === "snippet-type" ? "rich_text" : "" }; } static draftJob = Promise.resolve(); static async load() {} static switchScreen() {} static toast() {} static async sync() {} ' + save + '}'));
  const app = dom.window.MobileApp;
  app.template = { content: async () => ({}) };
  app.richView = { pending: [], content: () => markdown, editor: { commands: { setContent() {} } } };
  app.remoteImage = async (path, request) => { assert.equal(request.url, url); return { id: 'asset' }; };
  await app.save();
  assert.deepEqual(calls, [prefix + '![Tree](typerelay-asset:asset)']);
  const area = { value: markdown };
  const input = app.input;
  app.input = id => id === 'replace' ? area : input(id);
  app.richView = { pending: [], source: true, content: () => area.value };
  app.editing = { operation_id: 'draft-save' };
  app.editorDirty = true;
  let draft;
  dom.window.Native.call = async (action, request) => {
   if (action === 'draft') draft = request.draft;
   if (action === 'save') {
    assert.equal(request.entry.replace, calls[0]);
    assert.equal(draft.fields.replace, request.entry.replace);
    assert.equal(draft.editing.operation_id, request.operation_id);
    throw Error('Lost reply');
   }
  };
  await assert.rejects(app.save(), /Lost reply/);
  assert.equal(area.value, calls[0]);
 } finally { dom.window.close(); }
});

test('open conflicts show link targets and reconcile new, pending and resolved cards in place', async () => {
 const { dom, app, document, state } = await detailFixture();
 try {
  dom.window.reviewConflict = pug.compileFile(fileURLToPath(new URL('../views/ajax/review-conflict.pug', import.meta.url)));
  const content = host => ({ content: { type: 'rich_text', text: 'Site', markdown: '[Site](https://' + host + '/)<script>unsafe</script>' } });
  const first = { _id: 'one', library: 'library', base_revision: 1, local: content('mine.test'), server: content('theirs.test') };
  const second = { _id: 'two', library: 'library', base_revision: 2,
   local: { title: 'Same', trigger: 'short', content: { type: 'code', text: 'Hello', language: 'python' } },
   server: { title: 'Same', trigger: 'long', content: { type: 'template', text: 'Hello', variables: { name: { default: '<script>test</script>' } } } } };
  state.conflicts = [first]; state.libraries = [];
  await app.showReview('conflicts');
  const body = document.querySelector('[data-review-conflicts]');
  const card = body.querySelector('article');
  assert.deepEqual([...card.querySelectorAll('pre')].map(node => node.textContent), [first.local.content.markdown, first.server.content.markdown]);
  assert.equal(card.querySelector('script'), null);
  const review = conflicts => app.reconcile({ ...state, conflicts });
  const button = card.querySelector('[data-choice="local"]');
  button.focus(); button.dataset.operation = 'retry';
  review([second, first]); review([second, first]);
  assert.equal(body.querySelectorAll('article').length, 2);
  const added = body.querySelector('[data-review-conflict="two"]');
  for (const label of ['Abbreviation: short', 'Abbreviation: long', 'Type: Code', 'Language: python', 'Type: Template', '<script>test</script>']) assert.ok(added.textContent.includes(label));
  assert.equal(added.querySelector('script'), null);
  assert.equal(document.activeElement, button); assert.equal(button.dataset.operation, 'retry');
  let job; const calls = [];
  app.busy = (_, operation) => { job = operation(); }; app.load = app.sync = async () => {};
  dom.window.Native = { call: async (action, data) => calls.push({ action, ...data }) };
  body.querySelector('[data-review-conflict="two"] [data-choice="local"]').click(); await job;
  assert.equal(calls[0].id, 'two'); assert.equal(calls[0].base_revision, 2);
  review([]);
  assert.equal(body.querySelectorAll('article').length, 0);
  assert.equal(body.querySelector('.empty-state').hidden, false);
  review([{ ...second, pending_choice: 'server' }]);
  assert.equal(body.querySelector('.empty-state').hidden, true);
  assert.equal(body.querySelector('[data-pending-choice="server"]').hidden, false);
  assert.equal(body.querySelectorAll('[data-resolve]:not([hidden])').length, 0);
 } finally { dom.window.close(); }
});

test('pending mobile conflict shows the queued choice without offering a conflicting retry', () => {
 const renderReview = pug.compileFile(fileURLToPath(new URL('../views/ajax/review.pug', import.meta.url)));
 for (const pending_choice of [undefined, 'local', 'server']) {
  const dom = new JSDOM(renderReview({ mode: 'conflicts', title: 'Conflicts', items: [{ _id: 'one', pending_choice }] }));
  const card = dom.window.document.querySelector('article');
  assert.equal(card.querySelectorAll('[data-resolve]:not([hidden])').length, pending_choice ? 0 : 2);
  if (pending_choice) assert.match(card.querySelector('[data-pending-choice]:not([hidden])').textContent, pending_choice === 'local' ? /Waiting to sync your version/ : /Waiting to sync the server version/);
  dom.window.close();
 }
});

test('queueing a choice updates the open card and removes only that card after sync', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const update = source.slice(source.indexOf("  const reviewBody = document.querySelector<HTMLElement>('[data-review-conflicts]')"), source.indexOf("  const draftPreview = "));
 const renderReview = pug.compileFile(fileURLToPath(new URL('../views/ajax/review.pug', import.meta.url)));
 const conflicts = [{ _id: 'one', library: 'A', base_revision: 1 }, { _id: 'two', library: 'B', base_revision: 1 }];
 const dom = new JSDOM(renderReview({ mode: 'conflicts', title: 'Conflicts', items: conflicts }), { runScripts: 'outside-only' });
 const [first, second] = dom.window.document.querySelectorAll('article');
 dom.window.eval(stripTypeScriptTypes('window.update = state => {' + update + '}'));
 dom.window.update({ conflicts });
 assert.equal(first.querySelectorAll('[data-resolve]:not([hidden])').length, 2);
 for (const change of [{ base_revision: 2 }, { library: 'B' }]) {
  dom.window.update({ conflicts: [{ ...conflicts[0], ...change }, conflicts[1]] });
  assert.equal(first.querySelector('[data-review-stale]').hidden, false);
  assert.equal(first.querySelectorAll('[data-resolve]:not([hidden])').length, 0);
  assert.equal(second.querySelectorAll('[data-resolve]:not([hidden])').length, 2);
 }
 conflicts[0].pending_choice = 'local'; dom.window.update({ conflicts });
 assert.equal(first.querySelector('[data-review-stale]').hidden, true);
 assert.equal(first.querySelector('[data-pending-choice="local"]').hidden, false);
 assert.equal(first.querySelectorAll('[data-resolve]:not([hidden])').length, 0);
 dom.window.update({ conflicts: [conflicts[1]] });
 assert.equal(first.isConnected, false); assert.equal(second.isConnected, true);
 dom.window.close();
});

test('recovery asks before replacing a saved draft, resuming it does not, and stale drafts cannot delete newer edits', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const method = (start, end) => source.slice(source.indexOf(' static ' + start), source.indexOf(' static ' + end));
 const dom = new JSDOM('<div id="detail-modal"><div id="detail-content"></div></div><div id="form-modal"><div id="editor-content"></div></div>', { runScripts: 'outside-only' });
 try {
  const methods = method('$(', 'toggleAnchoredMenu') + method('library(', 'configureEditor') + method('async persistDraft', 'saveAsNew') + method('async deleteSnippet', 'async refreshTrash') + method('async finishEditorClose', 'restoreLoginServer') + method('reviewDestination', 'showSettings');
  const library = { _id: 'library', name: 'Team', audience: 'personal', editor_revision: 3, permissions: { read: true, edit: true } };
  const other = { ...library, _id: 'other', name: 'Other team', shared: true, audience: 'team-a', permissions: { ...library.permissions } };
  dom.window.Auth = { version: 1, assert: version => assert.equal(version, 1) };
  const snippet = { id: 'snippet', revision: 2, content: { type: 'plain_text', text: 'Current' } };
  let saved = { editing: { operation_id: 'existing', library: 'library', destination_audience: 'personal', id: 'snippet', record_revision: 1 }, fields: { replace: 'Draft A' } };
  const prompts = []; let confirm = false; let job; const requests = [];
  dom.window.Swal = { fire: async options => { prompts.push(options.title); return { isConfirmed: confirm }; } };
  dom.window.Native = { call: async (action, data) => {
   if (action === 'recovery') return [{ id: 'recovered', library: 'library', reason: 'Access <denied>', data: { item: { value: { content: { type: 'code', language: 'Elixir', text: 'Draft B' } } }, record: snippet } }];
   if (action === 'draft') { saved = data.draft; return; }
   requests.push({ action, ...data });
  } };
  dom.window.Modal = { getInstance: () => null, getOrCreateInstance: () => ({ show() {} }) };
  dom.window.TemplateEditor = class {};
  for (const [name, file] of Object.entries({ edit: 'edit', review: 'review', reviewDestination: 'review-destination' })) dom.window[name] = pug.compileFile(fileURLToPath(new URL('../views/ajax/' + file + '.pug', import.meta.url)));
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static detailRequest = 0; static draftJob = Promise.resolve(); static configureEditor() {} static enhanceEditorSelects() {} static async load() {} static async sync() {} ' + methods + '}'));
  const app = dom.window.MobileApp;
  app.busy = (button, callback) => { job = callback(); };
  app.state = { libraries: [other, library], draft: saved };
  await app.openEditor(library, snippet, saved);
  assert.equal(prompts.length, 0);
  await assert.rejects(app.deleteSnippet(library, snippet, true), /snippet changed/);
  assert.equal(requests.length, 0);
  await app.finishEditorClose();
  assert.equal(saved.fields.replace, 'Draft A');
  await app.showReview('recovery');
  assert.match(app.$('detail-content').textContent, /Access <denied>/);
  assert.match(app.$('detail-content').textContent, /Draft B/);
  app.$('detail-content').querySelector('[data-restore]').click(); await job;
  await app.finishEditorClose();
  assert.deepEqual(prompts, ['Replace the saved draft?']);
  assert.equal(saved.fields.replace, 'Draft A');
  confirm = true;
  app.$('detail-content').querySelector('[data-restore]').click(); await job;
  await app.finishEditorClose();
  assert.equal(saved.fields.replace, 'Draft B');
  assert.notEqual(saved.editing.operation_id, 'existing');
  assert.equal(saved.fields.language, 'Elixir');
  assert.equal(saved.editing.library, 'library');
  library.permissions.edit = false;
  app.$('detail-content').querySelector('[data-restore]').click(); await job;
  assert.equal(saved.editing.library, 'library');
  const destination = app.$('detail-content').querySelector('[data-review-destination]');
  assert.equal(destination.value, '');
  assert.deepEqual([...destination.options].map(option => option.textContent), ['', 'Other team · Shared']);
  destination.value = 'other';
  confirm = true;
  app.$('detail-content').querySelector('[data-restore]').click(); await job;
  await app.finishEditorClose();
  assert.equal(saved.editing.library, 'other');
  assert.equal(saved.editing.destination_audience, 'team-a');
  assert.equal(app.$('edit-library').selectedOptions[0].textContent, 'Other team · Shared');
  other.audience = 'team-b'; confirm = false; app.state.draft = saved;
  await app.openEditor(other, undefined, saved);
  assert.equal(prompts.at(-1), 'Review library sharing');
  assert.equal(saved.editing.destination_audience, 'team-a');
  const dismiss = app.$('detail-content').querySelector('[data-dismiss-recovery]');
  confirm = false; dismiss.click(); await job;
  assert.equal(requests.length, 0);
  assert.equal(dismiss.isConnected, true);
  confirm = true; dismiss.click(); await job;
  assert.deepEqual(requests, [{ action: 'dismiss_recovery', id: 'recovered' }]);
  assert.equal(dismiss.isConnected, false);
  assert.equal(app.$('detail-content').querySelector('.empty-state').hidden, false);
 } finally { dom.window.close(); }
});

test('conflict choices carry the library and revision from the displayed server version', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const methods = source.slice(source.indexOf(' static $('), source.indexOf(' static toggleAnchoredMenu')) + source.slice(source.indexOf(' static async showReview'), source.indexOf(' static showSettings'));
 const dom = new JSDOM('<div id="detail-modal"><div id="detail-content"></div></div>', { runScripts: 'outside-only' });
 try {
  const requests = []; let job;
  dom.window.Modal = { getOrCreateInstance: () => ({ show() {} }) };
  dom.window.Auth = { version: 1, assert: version => assert.equal(version, 1) };
  dom.window.Native = { call: async (action, data) => requests.push({ action, ...data }) };
  dom.window.review = pug.compileFile(fileURLToPath(new URL('../views/ajax/review.pug', import.meta.url)));
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static detailRequest = 0; static async load() {} static async sync() {} ' + methods + '}'));
  const app = dom.window.MobileApp;
  app.busy = (button, callback) => { job = callback(); };
  app.state = { conflicts: [{ _id: 'one', library: 'source', library_name: 'Team', base_revision: 7, server: { content: { text: 'Current' } } }] };
  await app.showReview('conflicts');
  assert.match(app.$('detail-content').textContent, /Team/);
  assert.match(app.$('detail-content').textContent, /Untitled snippet/);
  app.state.conflicts = [{ _id: 'one', library: 'destination', base_revision: 8 }];
  app.$('detail-content').querySelector('[data-choice="local"]').click(); await job;
  assert.equal(requests[0].action, 'resolve');
  assert.equal(requests[0].base_library, 'source');
  assert.equal(requests[0].base_revision, 7);
 } finally { dom.window.close(); }
});

test('the mobile editor preserves leading newlines and renders the resumed type and custom language', () => {
 const edit = pug.compileFile(fileURLToPath(new URL('../views/ajax/edit.pug', import.meta.url)));
 const library = new Fixture().libraries[0];
 const snippet = library.records[0];
 for (const [type, label] of [['code', 'Code'], ['rich_text', 'Rich text'], ['template', 'Text']]) {
  snippet.content = { type: 'plain_text', text: '\n\n<text>&' };
  const draft = { fields: { 'snippet-type': type, language: 'Elixir' } };
  const form = JSDOM.fragment(edit({ libraries: [library], library, snippet, draft }));
  const selected = type === 'template' ? 'plain_text' : type;
  assert.equal(form.querySelector('#replace').value, snippet.content.text);
  assert.equal(form.querySelector('#snippet-type').value, selected);
  assert.equal(form.querySelector('#snippet-type-label').textContent, label);
  assert.equal(form.querySelector('[aria-selected="true"]').dataset.snippetType, selected);
  assert.equal(form.querySelector('#language-field').hidden, type !== 'code');
  assert.equal(form.querySelector('#language').value, 'Elixir');
 }
});

test('a native failure links to recovered edits and clears on the next resolved snapshot', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const shell = pug.renderFile(fileURLToPath(new URL('../views/ajax/shell.pug', import.meta.url)));
 const dom = new JSDOM(shell, { runScripts: 'outside-only' });
 try {
  const update = source.slice(source.indexOf("  MobileApp.$('sync-failure').hidden"), source.indexOf("  const reviewBody = document.querySelector<HTMLElement>('[data-review-conflicts]')"));
  const bind = source.split('\n').find(line => line.includes("$('sync-failure').onclick"));
  let opened;
  dom.window.MobileApp = { $: id => dom.window.document.getElementById(id), showReview: async mode => { opened = mode; } };
  dom.window.eval('window.update = state => {' + update + '};' + bind);
  const button = dom.window.MobileApp.$('sync-failure');
  dom.window.update({ last_failure: 'Save <failed>' });
  assert.equal(button.hidden, false);
  assert.match(button.textContent, /Save <failed>/);
  button.click();
  assert.equal(opened, 'recovery');
  dom.window.update({ last_failure: null });
  assert.equal(button.hidden, true);
  assert.equal(button.querySelector('small').textContent, '');
 } finally { dom.window.close(); }
});

test('a reader can view a saved draft and explicitly open a fresh copy in an editable library', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const methods = source.slice(source.indexOf(' static $('), source.indexOf(' static toggleAnchoredMenu')) + source.slice(source.indexOf(' static library('), source.indexOf(' static async openEditor(')) + source.slice(source.indexOf(' static reviewDestination('), source.indexOf(' static async showReview('));
 const dom = new JSDOM('<div id="detail-modal"><div id="detail-content"></div></div>', { runScripts: 'outside-only' });
 try {
  const state = { libraries: [
   { _id: 'source', name: 'Source', permissions: { read: true, edit: false } },
   { _id: 'shared', name: 'Shared editable', shared: true, permissions: { read: true, edit: true } },
   { _id: 'mine', name: 'Personal', audience: 'personal', editor_revision: 7, permissions: { read: true, edit: true } },
  ], draft: { editing: { id: 'original', library: 'source', revision: 1, record_revision: 5, operation_id: 'original-operation' }, fields: { title: 'Draft', trigger: 'short', replace: 'Unsaved <text>', 'edit-library': 'source' }, variables: { name: { required: true } } } };
  const [original] = state.libraries; const attempts = [];
  let job;
  dom.window.Auth = { version: 1, assert: version => assert.equal(version, 1) };
  dom.window.Modal = { getInstance: () => null, getOrCreateInstance: () => ({ show() {} }) };
  dom.window.review = pug.compileFile(fileURLToPath(new URL('../views/ajax/review.pug', import.meta.url)));
  dom.window.reviewDestination = pug.compileFile(fileURLToPath(new URL('../views/ajax/review-destination.pug', import.meta.url)));
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp {' + methods + '}'));
  const app = dom.window.MobileApp; app.state = state; app.busy = (_button, run) => { job = run(); };
  app.openEditor = (...args) => attempts.push(args);
  await app.resumeDraft();
  assert.equal(app.$('detail-content').querySelector('pre').textContent, state.draft.fields.replace);
  const save = app.$('detail-content').querySelector('[data-copy-draft]');
  const select = app.$('detail-content').querySelector('[data-review-destination]');
  assert.equal(select.value, '');
  assert.deepEqual([...select.options].map(option => option.textContent), ['', 'Shared editable · Shared', 'Personal · Personal']);
  save.click(); await job; assert.equal(attempts.length, 0);
  assert.equal(dom.window.document.activeElement, select);
  select.value = 'mine';
  Object.assign(state.libraries[2], { shared: true, audience: 'team-a' });
  save.click(); await assert.rejects(job, /sharing changed/);
  assert.equal(attempts.length, 0);
  const updated = app.$('detail-content').querySelector('[data-review-destination]');
  assert.equal(updated.value, ''); assert.equal(updated.options[2].textContent, 'Personal · Shared');
  updated.value = 'mine';
  save.click(); await job;
  const [destination, snippet, copy, operation] = attempts[0];
  assert.equal(destination._id, 'mine'); assert.equal(snippet, undefined);
  assert.equal(copy.editing.destination_audience, 'team-a');
  assert.equal(copy.editing.source_library, 'source'); assert.equal(copy.editing.revision, 7); assert.equal(copy.editing.id, undefined); assert.equal(copy.editing.record_revision, undefined);
  assert.notEqual(copy.editing.operation_id, operation); assert.equal(operation, state.draft.editing.operation_id);
  assert.equal(copy.fields.trigger, ''); assert.equal(copy.fields['edit-library'], 'mine'); assert.equal(copy.fields.replace, state.draft.fields.replace); assert.equal(copy.variables, state.draft.variables);
  original.permissions.read = false;
  await assert.rejects(app.resumeDraft(), /no longer readable/);
  assert.equal(attempts.length, 1);
 } finally { dom.window.close(); }
});

test('mobile sync uses its returned snapshot, reloads on failure and ignores stale sessions and state', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const methods = source.slice(source.indexOf(' static applyState('), source.indexOf(' static reconcile('));
 const dom = new JSDOM('<div id="sync-status"></div>', { runScripts: 'outside-only' });
 try {
  const auth = { version: 1, tokens: {}, server: 'https://example.test', access: async force => force ? 'renewed' : 'token', assert: version => assert.equal(version, auth.version) };
  dom.window.Auth = auth;
  const calls = []; const pending = [];
  dom.window.Native = { call(action, body) { calls.push({ action, body }); return new Promise((resolve, reject) => pending.push({ resolve, reject })); } };
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static active = true; static stateRequest = 0; static appliedStateRequest = 0; static listeners = new Set(); static $(id) { return document.getElementById(id); } ' + methods + '}'));
  const app = dom.window.MobileApp;
  const applied = []; app.listeners.add(() => applied.push(app.state.pending));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const state = pending => ({ mobile_bridge_version: 3, pending });
  const first = app.sync(); const concurrent = app.sync(); await tick();
  assert.equal(calls.length, 1); assert.deepEqual(calls.map(call => call.action), ['sync']);
  pending.shift().resolve(state(1)); await Promise.all([first, concurrent]); assert.deepEqual(applied, [1]);
  assert.equal(calls.length, 1);

  const obsolete = app.sync(); await tick();
  const previous = pending.shift(); auth.version++;
  const fresh = app.sync(); await tick();
  previous.resolve(state(2)); await obsolete;
  assert.ok(app.syncJob); assert.deepEqual(applied, [1]);
  pending.shift().resolve(state(3)); await fresh; assert.deepEqual(applied, [1, 3]);

  const old = app.sync(); await tick();
  const older = pending.shift(); const updated = app.load();
  pending.shift().resolve(state(5)); await updated;
  older.resolve(state(4)); await old; assert.deepEqual(applied, [1, 3, 5]);

  const failure = app.sync(); await tick();
  pending.shift().reject(Object.assign(new Error('Unauthorized'), { code: 401 })); await tick();
  assert.equal(calls.at(-1).body.access_token, 'renewed');
  pending.shift().reject(new Error('Offline')); await tick();
  assert.equal(calls.at(-1).action, 'state');
  pending.shift().resolve(state(6)); await assert.rejects(failure, /Offline/);
  assert.equal(app.$('sync-status').textContent, '6 pending · Sync unavailable');
  assert.deepEqual(applied, [1, 3, 5, 6]);
 } finally { dom.window.close(); }
});

test('retrying a delete replays the same payload through publication and state reconciliation', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const method = source.slice(source.indexOf(' static async deleteSnippet('), source.indexOf(' static async refreshTrash('));
 const dom = new JSDOM('', { runScripts: 'outside-only' });
 try {
  const requests = [];
  dom.window.Auth = { version: 1, assert: version => assert.equal(version, 1) };
  dom.window.Native = { call: async (kind, request) => { assert.equal(kind, 'delete'); requests.push(JSON.stringify(request)); if (requests.length === 1) throw new Error('Could not publish'); } };
  dom.window.Swal = { fire: async () => ({ isConfirmed: true }) };
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static pendingDeletes = new Map(); static toast() {} static async sync() {}' + method + '}'));
  const app = dom.window.MobileApp; let loads = 0;
  app.load = async () => { if (!loads++) throw new Error('Could not reload'); };
  const library = { _id: 'team', permissions: { edit: true }, editor_revision: 1 };
  const snippet = { id: 'one', revision: 1, record_key: 'reviewed' };
  await assert.rejects(app.deleteSnippet(library, snippet), /publish/);
  library.editor_revision++;
  await assert.rejects(app.deleteSnippet(library, snippet), /reload/);
  await app.deleteSnippet(library, snippet);
  assert.equal(new Set(requests).size, 1); assert.equal(requests.length, 3); assert.equal(app.pendingDeletes.size, 0);
 } finally { dom.window.close(); }
});

test('discard and delete clear the draft after queued writes and suppress late captures', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const method = (start, end) => source.slice(source.indexOf(' static ' + start), source.indexOf(' static ' + end));
 const methods = method('scheduleDraft', 'saveAsNew') + method('async deleteSnippet', 'async refreshTrash') + method('async discardDraft', 'async finishEditorClose');
 for (const action of ['discard', 'delete']) {
  const dom = new JSDOM('<div id="form-modal"><div id="editor-content"></div></div>', { runScripts: 'outside-only' });
  try {
   const writes = []; const gate = Promise.withResolvers();
   dom.window.Auth = { version: 1, assert: version => assert.equal(version, 1) };
   dom.window.Native = { call: async (kind, request) => {
    if (kind === 'delete') { assert.equal(request.record_key, 'reviewed'); return; }
    assert.equal(kind, 'draft'); writes.push(request.draft?.fields.replace ?? null);
    if (writes.length === 1) await gate.promise;
   } };
   dom.window.Modal = { getInstance: () => ({ hide() {} }) };
   dom.window.Swal = { fire: async () => ({ isConfirmed: true }) };
   dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static draftJob = Promise.resolve(); static pendingDeletes = new Map(); static editing = { record_revision: 1, record_key: "reviewed" }; static editorDirty = true; static $(id) { return document.getElementById(id); } static input() { return { value: this.text }; } static async load() {} static toast() {} static async sync() {} ' + methods + '}'));
   const app = dom.window.MobileApp;
   app.text = 'first'; const first = app.persistDraft();
   app.text = 'second'; const second = app.persistDraft();
   app.scheduleDraft();
   const clear = action === 'discard' ? app.discardDraft(true) : app.deleteSnippet({ permissions: { edit: true } }, { revision: 1, record_key: 'reviewed' }, true);
   await new Promise(resolve => setImmediate(resolve));
   assert.deepEqual(writes, ['first']);
   app.text = 'late'; app.scheduleDraft(); await app.persistDraft();
   gate.resolve(); await Promise.all([first, second, clear]);
   assert.deepEqual(writes, ['first', 'second', null]); assert.equal(app.editing, null); assert.equal(app.editorDirty, false);
  } finally { dom.window.close(); }
 }
});

test('editor image cache shares requests, evicts removed images and ignores replies after close', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const methods = source.slice(source.indexOf(' static async hydrateImages('), source.indexOf(' static scheduleDraft')) + source.slice(source.indexOf(' static async finishEditorClose('), source.indexOf(' static restoreLoginServer('));
 const dom = new JSDOM('<div id="rich-editor"><img data-asset="first"><img data-asset="first"></div>', { runScripts: 'outside-only' });
 try {
  const pending = Promise.withResolvers(); const calls = [];
  dom.window.Native = { call: async (action, { id }) => { calls.push(id); return id === 'first' ? { url: 'data:image/png;base64,YQ==' } : pending.promise; } };
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static assetURLs = new Map(); static $(id) { return document.getElementById(id); } ' + methods + '}'));
  const app = dom.window.MobileApp; const [first, other] = dom.window.document.querySelectorAll('img');
  await Promise.all([app.hydrateImages(), app.hydrateImages()]);
  assert.deepEqual(calls, ['first']); assert.equal(first.src, other.src); assert.ok(first.src);
  first.remove(); other.dataset.asset = 'later'; other.removeAttribute('src');
  const hydrate = app.hydrateImages();
  assert.deepEqual([...app.assetURLs.keys()], ['later']);
  await app.finishEditorClose();
  pending.resolve({ url: 'data:image/png;base64,Yg==' }); await hydrate;
  assert.equal(app.assetURLs.size, 0); assert.equal(other.src, '');
 } finally { dom.window.close(); }
});

test('the mobile Image dialog preserves the editor on insert and cancellation', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const shell = pug.renderFile(fileURLToPath(new URL('../views/ajax/shell.pug', import.meta.url)));
 const library = { _id: 'one', name: 'Mine', permissions: { edit: true } };
 const snippet = { id: 'hello', revision: 2, content: { type: 'rich_text', markdown: 'Unsaved text' } };
 const edit = pug.renderFile(fileURLToPath(new URL('../views/ajax/edit.pug', import.meta.url)), { library, libraries: [library], snippet });
 const dom = new JSDOM(shell, { runScripts: 'outside-only' });
 try {
  const { document, Event } = dom.window;
  document.getElementById('editor-content').innerHTML = edit;
  const editor = document.getElementById('form-modal'); editor.classList.add('show');
  const image = document.getElementById('rich-image-modal');
  const form = document.getElementById('rich-image-form');
  assert.ok(document.querySelector('[data-rich-command="image"]')); assert.ok(image.contains(form));
  const modal = node => ({ show() { node.classList.add('show'); }, hide() { node.dispatchEvent(new Event('hide.bs.modal')); node.classList.remove('show'); node.dispatchEvent(new Event('hidden.bs.modal')); } });
  dom.window.Modal = { getInstance: modal, getOrCreateInstance: modal };
  const inserted = [];
  const { RichEditor } = await import('../../server/browser/rich-editor.js');
  dom.window.RichEditor = class {
   constructor(field, host, toolbar, options) { this.host = host; this.options = options; }
   editor = { commands: { focus() {} } };
   visualCurrent = RichEditor.prototype.visualCurrent;
  };
  dom.window.RichEditor.prototype.image = dom.window.eval('({' + RichEditor.prototype.image.toString() + '}).image');
  const configure = source.slice(source.indexOf(' static configureEditor('), source.indexOf(' static async remoteImage('));
  const hidden = source.split('\n').find(line => line.includes("MobileApp.$('form-modal').addEventListener('hidden.bs.modal'"));
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static template = { attach() {} }; static $(id) { return document.getElementById(id); } static input(id) { return this.$(id); } static async hydrateImages() {} static async remoteImage() { return { id: "photo" }; } ' + configure + '}') + '\n' + hidden);
  const app = dom.window.MobileApp;
  app.configureEditor();
  const view = app.richView;
  const openImage = () => view.image(image => inserted.push(image.attrs));
  const insert = openImage(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(editor.classList.contains('show'), false); assert.equal(image.classList.contains('show'), true);
  assert.equal(editor.dataset.preserveEditor, undefined);
  document.getElementById('rich-image-url').value = 'https://example.test/photo.png';
  document.getElementById('rich-image-alt').value = 'Photo';
  form.requestSubmit(); await insert;
  assert.equal(inserted.length, 1); assert.equal(inserted[0].src, 'typerelay-asset:photo'); assert.equal(inserted[0].alt, 'Photo');
  const pending = Promise.withResolvers();
  app.remoteImage = () => pending.promise;
  const cancel = openImage(); await new Promise(resolve => setImmediate(resolve));
  document.getElementById('rich-image-url').value = 'https://example.test/stale.png';
  form.requestSubmit(); modal(image).hide(); await cancel;
  assert.equal(inserted.length, 1); assert.equal(editor.classList.contains('show'), true);
  const upload = openImage(); await new Promise(resolve => setImmediate(resolve));
  pending.resolve({ id: 'stale' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(image.classList.contains('show'), true);
  dom.window.Native = { call: async (action, data) => { assert.equal(action, 'asset_import'); assert.equal(data.base64, 'AQID'); return { id: 'local' }; } };
  Object.defineProperty(document.getElementById('rich-image-file'), 'files', { value: [{ size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }] });
  form.requestSubmit(); await upload;
  assert.equal(inserted.length, 2); assert.equal(inserted[1].src, 'typerelay-asset:local');
  assert.equal(document.getElementById('replace').value, 'Unsaved text'); assert.equal(app.richView, view);
 } finally { dom.window.close(); }
});

test('independent Trash actions update rows in place as results arrive out of order', async () => {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const methods = source.slice(source.indexOf(' static async refreshTrash('), source.indexOf(' static async discardDraft('));
 const dom = new JSDOM('<div id="detail-modal"><div id="detail-content"></div></div><span id="trash-count"></span>', { runScripts: 'outside-only' });
 const parent = { type: 'library', id: 'library', library: 'library', name: 'Trashed library' };
 const child = { type: 'snippet', id: 'child', library: 'library', name: 'Trashed child', can_purge: true };
 const first = { type: 'snippet', id: 'shared', library: 'first', name: 'First' };
 const second = { ...first, library: 'second', name: 'Second' };
 let items = [parent, first, second];
 const jobs = []; const actions = new Map();
 const templates = Object.fromEntries([['trash', 'trash'], ['trashRow', 'trash-row']].map(([name, file]) => [name, pug.compileFile(fileURLToPath(new URL('../views/ajax/' + file + '.pug', import.meta.url)))]));
 Object.assign(dom.window, templates, {
  Auth: { version: 1, assert: version => assert.equal(version, 1) },
  Modal: { getOrCreateInstance: element => ({ show: () => element.classList.add('show') }) },
  Swal: { fire: async () => ({ isConfirmed: true }) },
  Native: { call: async (action, request) => {
   if (action === 'trash') return items;
   assert.equal(action, 'trash_action');
   const deferred = Promise.withResolvers(); actions.set(request.target.library, { ...deferred, request });
   return deferred.promise;
  } },
  busy: (button, operation) => { button.disabled = true; const job = operation().finally(() => { button.disabled = false; }); jobs.push(job); return job; },
 });
 try {
  dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static detailRequest = 0; static trashRequest = 0; static $(id) { return document.getElementById(id); } static fragment(html) { return new DOMParser().parseFromString(html, "text/html").body.firstElementChild; } static busy = window.busy; static async load() {} static toast() {} static async sync() {} ' + methods + '}'));
  const app = dom.window.MobileApp;
  await app.showTrash();
  const drawer = app.$('detail-modal'); const body = drawer.querySelector('.modal-body');
  const [parentRow, firstRow, secondRow] = body.querySelectorAll('article');
  const [restoreLibrary, restoreFirst, restoreSecond] = [parentRow, firstRow, secondRow].map(row => row.querySelector('button'));
  body.scrollTop = 75;
  restoreSecond.click(); restoreFirst.click(); restoreLibrary.click();
  assert.equal(restoreSecond.disabled, true);
  items = [child]; actions.get('library').resolve({ items: [child, first, second] }); await jobs[2];
  const childRow = body.querySelector('article');
  const purgeChild = childRow.querySelector('[data-trash-action="purge"]');
  purgeChild.focus();
  actions.get('first').resolve({ items: [second] }); await jobs[1];
  assert.equal(firstRow.isConnected, false);
  assert.equal(secondRow.isConnected, true);
  assert.equal(restoreSecond.disabled, true);
  actions.get('second').resolve({ items: [] }); await jobs[0];
  assert.deepEqual([...body.querySelectorAll('article')], [childRow]);
  assert.equal(dom.window.document.activeElement, purgeChild);
  assert.equal(body.scrollTop, 75);
  assert.equal(drawer.querySelector('.modal-body'), body);
  assert.equal(drawer.classList.contains('show'), true);
  assert.equal(body.querySelector('.empty-state').hidden, true);
  purgeChild.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(actions.get('library').request.trash_action, 'purge');
  items = []; actions.get('library').resolve({ items }); await jobs[3];
  assert.equal(body.querySelector('article'), null);
  assert.equal(body.querySelector('.empty-state').hidden, false);
  assert.equal(app.$('trash-count').textContent, '');
 } finally { dom.window.close(); }
});

async function mobileEditorFixture(t) {
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 const shell = pug.renderFile(fileURLToPath(new URL('../views/ajax/shell.pug', import.meta.url)));
 const dom = new JSDOM(shell, { runScripts: 'outside-only', pretendToBeVisual: true });
 const { document, Event } = dom.window;
 const modal = node => ({
  show() { node.classList.add('show'); },
  hide() {
   if (!node.dispatchEvent(new Event('hide.bs.modal', { cancelable: true }))) return;
   node.classList.remove('show'); node.dispatchEvent(new Event('hidden.bs.modal'));
  },
 });
 const templates = Object.fromEntries([['edit','edit'], ['mobileSelect','mobile-select'], ['trash','trash'], ['trashRow','trash-row']].map(([name,file]) => [name, pug.compileFile(fileURLToPath(new URL('../views/ajax/' + file + '.pug', import.meta.url)))]));
 Object.assign(dom.window, templates, {
  Auth: { version: 1, tokens: {}, assert: version => assert.equal(version, 1), access: async () => 'token' },
  Modal: { getOrCreateInstance: modal, getInstance: modal },
  Swal: { fire: async () => ({ isConfirmed: true }) },
  TemplateEditor: class { attach() { dom.window.MobileApp.richView?.content(); } async content() { return {}; } },
  TemplateRuntime: { storageType: TemplateRuntime.storageType, call: async () => [] },
  Native: {},
 });
 const methods = source.slice(source.indexOf('class MobileApp'), source.indexOf('const Controller ='));
 const events = source.slice(source.indexOf("  MobileApp.$('form-modal').addEventListener('hide.bs.modal'"), source.indexOf("  const form = MobileApp.$('login-form')", source.indexOf(' static async start()')));
 dom.window.eval(stripTypeScriptTypes('window.MobileApp = ' + methods + '\n' + events));
 const app = dom.window.MobileApp;
 const snippet = { id: 'a', title: 'First', trigger: 'first', record_key: 'original', revision: 1, content: { type: 'plain_text', text: 'Hello' } };
 const library = { _id: 'library', name: 'Personal', editor_revision: 1, audience: 'personal', permissions: { read: true, edit: true }, records: [snippet] };
 app.state = { libraries: [library], pending: 0, conflicts: [] };
 const errors = []; app.error = error => errors.push(error.message);
 app.load = async () => true; app.toast = () => {};
 t.after(() => { app.richView?.destroy(); dom.window.close(); });
 return { app, window: dom.window, library, snippet, errors, drawer: app.$('form-modal'), close: () => modal(document.querySelector('#form-modal')).hide() };
}

test('a delayed editor delete blocks dismissal and cannot clear another editor on completion', async t => {
 const { app, window, library, snippet, drawer, close } = await mobileEditorFixture(t);
 const gate = Promise.withResolvers(); const calls = [];
 window.Native.call = async action => { calls.push(action); return gate.promise; };
 app.sync = async () => {};
 await app.openEditor(library, snippet);
 const owner = app.editing;
 const deleting = app.deleteSnippet(library, snippet, true);
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(app.$('editor-content').inert, true);
 close(); await app.openEditor(library); await app.save();
 assert.ok(drawer.classList.contains('show'));
 assert.equal(app.editing, owner);
 const replacement = { ...owner, operation_id: 'new draft' };
 app.editing = replacement;
 gate.resolve(); await deleting;
 assert.deepEqual(calls, ['delete']);
 assert.ok(drawer.classList.contains('show'));
 assert.equal(app.editing, replacement);
 assert.equal(app.$('editor-content').inert, false);
 window.Native.call = async () => { throw Error('Delete failed'); };
 await assert.rejects(app.deleteSnippet(library, snippet, true), /Delete failed/);
 assert.equal(app.$('editor-content').inert, false);
 assert.equal(app.editorSaving, false);
});

test('failed close writes reopen the same edited form and block a waiting replacement until retry', async t => {
 const { app, window, library, snippet, errors, drawer, close } = await mobileEditorFixture(t);
 const gate = Promise.withResolvers();
 window.Native.call = async () => gate.promise;
 await app.openEditor(library, snippet);
 const field = app.$('replace');
 field.value = 'Unsaved'; field.dispatchEvent(new window.Event('input', { bubbles: true }));
 close();
 const replacement = app.openEditor(library);
 await new Promise(resolve => setImmediate(resolve));
 gate.reject(Error('Storage full')); await replacement;
 assert.deepEqual(errors, ['Storage full']);
 assert.ok(drawer.classList.contains('show'));
 assert.equal(app.$('replace'), field);
 assert.equal(field.value, 'Unsaved');
 assert.equal(app.editorDirty, true);
 let saved;
 window.Native.call = async (_action, data) => { saved = data.draft; };
 close(); await app.editorCloseJob;
 assert.equal(saved.fields.replace, 'Unsaved');
 assert.equal(app.editing, null);
 await app.openEditor(library);
 assert.notEqual(app.$('replace'), field);
});

test('a Markdown source draft reopens and retries the exact payload after a lost save reply', async t => {
 const { app, window, library, snippet, close } = await mobileEditorFixture(t);
 const keys = ['window', 'document', 'MutationObserver', 'HTMLElement', 'Node', 'Event', 'navigator', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'];
 const previous = Object.getOwnPropertyDescriptors(globalThis);
 for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
 t.after(() => { for (const key of keys) if (previous[key]) Object.defineProperty(globalThis, key, previous[key]); else delete globalThis[key]; });
 window.Range.prototype.getClientRects = () => [];
 window.Range.prototype.getBoundingClientRect = () => new window.DOMRect();
 window.RichEditor = (await import('../../server/browser/rich-editor.js')).RichEditor;
 window.ImageSources = (await import('../../server/browser/image-sources.js')).ImageSources;
 snippet.content = { type: 'rich_text', markdown: 'Original' };
 const requests = [];
 window.Native.call = async (action, data) => {
  if (action === 'draft') { app.state.draft = JSON.parse(JSON.stringify(data.draft)); return; }
  assert.equal(action, 'save');
  requests.push(JSON.stringify(data));
  if (requests.length === 1) throw Error('Lost reply');
 };
 app.sync = async () => {};
 await app.openEditor(library, snippet);
 app.richView.toggleSource();
 const markdown = '__bold__\n\nHello';
 app.$('replace').value = markdown;
 app.$('replace').dispatchEvent(new window.Event('input', { bubbles: true }));
 await assert.rejects(app.save(), /Lost reply/);
 close(); await app.editorCloseJob;
 assert.equal(app.state.draft.fields.replace, markdown);
 assert.equal(app.state.draft.richSource, true);
 await app.resumeDraft();
 assert.equal(app.richView.source, true);
 assert.equal(app.richView.content(), markdown);
 await app.save(); await app.editorCloseJob;
 assert.equal(requests.length, 2);
 assert.equal(requests[1], requests[0]);
 assert.equal(app.state.draft, null);
});

test('sync refreshes visible Trash rows and count, retaining the last good result after a failed or stale read', async t => {
 const { app, window } = await mobileEditorFixture(t);
 const first = { id: 'a', type: 'snippet', library: 'one', name: 'A', revision: 1 };
 const second = { ...first, library: 'two', name: 'B' };
 let items = [first, second];
 const gate = Promise.withResolvers();
 window.Native.call = async action => {
  if (action === 'sync') return { ...app.state, mobile_bridge_version: 3 };
  assert.equal(action, 'trash');
  if (items === null) throw Error('Read failed');
  return items;
 };
 app.screen = 'settings';
 await app.showTrash();
 const body = app.$('detail-content').querySelector('.modal-body');
 const [row, other] = body.querySelectorAll('article');
 const button = row.querySelector('button'); button.focus(); body.scrollTop = 75;
 items = gate.promise; const stale = app.refreshTrash();
 items = [first, { ...second, name: 'Renamed', revision: 2 }, { ...first, id: 'c', name: 'C' }];
 await app.sync();
 assert.equal(app.$('trash-count').textContent, '3');
 assert.equal(body.querySelector('article'), row);
 assert.equal(other.isConnected, false);
 assert.match(body.textContent, /Renamed/);
 assert.equal(window.document.activeElement, button);
 assert.equal(body.scrollTop, 75);
 items = null; await app.sync();
 gate.resolve([]); await stale;
 assert.equal(app.$('trash-count').textContent, '3');
 assert.equal(body.querySelectorAll('article').length, 3);
 items = []; await app.sync();
 assert.equal(app.$('trash-count').textContent, '');
 assert.equal(body.querySelectorAll('article').length, 0);
 assert.equal(body.querySelector('.empty-state').hidden, false);
});

for (const isConfirmed of [false, true]) test('partial sync removes a Trash row while purge confirmation is pending: ' + isConfirmed, async t => {
 const { app, window } = await mobileEditorFixture(t);
 const decision = Promise.withResolvers();
 let rows = [{ type: 'snippet', id: 'id', library: 'library', name: 'Removed', revision: 2, can_purge: true }];
 const calls = [];
 window.Swal.fire = () => decision.promise;
 window.Native.call = async action => {
  calls.push(action);
  if (action === 'sync') throw Error('Partial sync');
  if (action === 'trash') return rows;
  assert.fail(action);
 };
 app.screen = 'settings';
 await app.showTrash();
 const button = window.document.querySelector('[data-trash-action="purge"]');
 button.click();
 assert.ok(button.disabled);
 rows = [];
 await assert.rejects(app.sync(), /Partial sync/);
 decision.resolve({ isConfirmed }); await new Promise(resolve => setImmediate(resolve));
 assert.deepEqual(calls, ['trash', 'sync', 'trash']);
 assert.equal(button.isConnected, false);
 assert.equal(app.$('trash-count').textContent, '');
 assert.equal(window.document.querySelector('[data-trash-list] .empty-state').hidden, false);
});

test('opening during the closing animation waits for the previous editor to finish', async t => {
 const { app, window, library, drawer } = await mobileEditorFixture(t);
 await app.openEditor(library);
 // A successful save or delete clears its draft before hiding the drawer.
 app.editing = null;
 drawer.dispatchEvent(new window.Event('hide.bs.modal', { cancelable: true }));
 drawer.classList.remove('show');
 const opening = app.openEditor(library);
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(app.editing, null);
 drawer.dispatchEvent(new window.Event('hidden.bs.modal'));
 await opening; await app.editorCloseJob;
 assert.ok(drawer.classList.contains('show'));
 assert.equal(app.editing.library, library._id);
});

test('only a matching purge closes the editor and cancels pending and queued autosaves', async t => {
 const { app, window, library, snippet, drawer } = await mobileEditorFixture(t);
 await app.openEditor(library, snippet);
 const editing = app.editing;
 const calls = []; const gate = Promise.withResolvers();
 app.draftJob = gate.promise;
 window.Native.call = async (action, request) => {
  calls.push(action);
  assert.equal(action, 'sync');
  assert.equal(request.editing.operation_id, editing.operation_id);
  return { ...app.state, purged_operation: editing.operation_id, draft: null };
 };
 app.$('replace').value = 'Pending';
 app.scheduleDraft(); const queued = app.persistDraft(); app.scheduleDraft();
 const draft = { editing: { operation_id: 'another' } };
 app.applyState({ ...app.state, mobile_bridge_version: 3, purged_operation: 'another', draft }, 1, ++app.stateRequest);
 assert.equal(app.editing, editing);
 assert.equal(app.$('replace').value, 'Pending');
 await app.sync();
 gate.resolve(); await queued; await app.editorCloseJob;
 assert.deepEqual(calls, ['sync']);
 assert.equal(app.editing, null);
 assert.equal(app.editorDirty, false);
 assert.equal(app.$('replace'), null);
 assert.equal(drawer.classList.contains('show'), false);
});

for (const failure of ['publish', 'clear']) test('an edited retry rebases on the saved ID after failed ' + failure, async t => {
 const { app, window, library, drawer, close } = await mobileEditorFixture(t);
 app.sync = async () => {};
 const saves = []; let draft; let fail = true;
 const baseline = { library: library._id, id: 'committed', revision: 2, record_revision: 1, record_key: 'reviewed-key' };
 window.Native.call = async (action, request) => {
  if (action === 'draft') {
   if (!request.draft && failure === 'clear' && fail) { fail = false; throw Error('Clear failed'); }
   draft = structuredClone(request.draft); return;
  }
  assert.equal(action, 'save');
  saves.push(structuredClone(request));
  assert.equal(draft.editing.operation_id, request.operation_id);
  if (saves.length === 1 && failure === 'publish') throw Error('Publish failed');
  if (saves.length === 2) {
   assert.equal(request.resume, true);
   assert.equal(request.operation_id, saves[0].operation_id);
   return { rebase: baseline };
  }
  return { id: baseline.id, library: library._id };
 };
 await app.openEditor(library);
 app.$('replace').value = 'First version'; app.scheduleDraft();
 await assert.rejects(app.save(), /failed/);
 assert.ok(drawer.classList.contains('show'));
 if (failure === 'publish') {
  close(); await app.editorCloseJob; app.state.draft = draft;
  await app.resumeDraft();
 }
 app.$('replace').value = 'Second version'; app.scheduleDraft();
 await app.save(); await app.editorCloseJob;
 assert.equal(saves.length, 3);
 const last = saves[2];
 assert.notEqual(last.operation_id, saves[0].operation_id);
 assert.equal(last.id, baseline.id);
 assert.equal(last.record_key, baseline.record_key);
 assert.equal(last.record_revision, baseline.record_revision);
 assert.equal(last.entry.replace, 'Second version');
 assert.equal(draft, null);
});

test('the mobile statistics link preserves its view across web login', async t => {
 const { app, window } = await mobileEditorFixture(t);
 const source = await readFile(new URL('../src/main.ts', import.meta.url), 'utf8');
 window.Auth.server = 'https://example.test';
 window.Auth.tokens.account = 'account / 1';
 let opened;
 window.Browser = { open: async ({ url }) => { opened = new URL(url); } };
 window.eval(source.split('\n').find(line => line.includes("$('statistics-link').onclick")));
 app.$('statistics-link').click();
 assert.equal(opened.searchParams.get('account'), window.Auth.tokens.account);
 assert.equal(opened.searchParams.get('view'), 'statistics');
 assert.equal(opened.hash, '#statistics');
});

for (const outcome of ['dismiss', 'sign out', 'revoke', 'replace', 'failure']) test('detail copy completion after ' + outcome, async () => {
 const { dom, app, Auth, document, detail, library, a } = await detailFixture();
 try {
  const started = Promise.withResolvers(); const finished = Promise.withResolvers();
  const usage = []; const toasts = []; let job;
  app.busy = (_button, run) => { job = run(); };
  app.toast = message => toasts.push(message);
  dom.window.Native = {
   plugin: { copy: async () => { started.resolve(); return finished.promise; } },
   call: async (action, request) => {
    if (action === 'keyboard_render') return { fields: [], text: 'Copy', characters: 4, selection_key: 'bound' };
    assert.equal(action, 'keyboard_usage'); usage.push([request.selection_key, request.record_key, request.kind, request.characters]);
   },
  };
  await app.use(library, a);
  document.querySelector('#fill-form').requestSubmit();
  await started.promise;
  dom.window.Modal.getInstance(detail).hide();
  if (outcome === 'sign out') ++Auth.version;
  if (outcome === 'revoke') library.permissions.read = false;
  if (outcome === 'replace') a.record_key = 'replacement';
  if (outcome === 'failure') finished.reject(Error('Copy failed'));
  else finished.resolve();
  await job;
  assert.deepEqual(usage, outcome === 'dismiss' ? [['bound', a.record_key, 'copy', 4]] : []);
  assert.deepEqual(toasts, []);
 } finally { dom.window.close(); }
});

for (const failure of ['publish', 'clear']) test('library switching cannot duplicate an interrupted create after failed ' + failure, async t => {
 const { app, window, library, close } = await mobileEditorFixture(t);
 app.state.libraries.push({ ...library, _id: 'team', audience: 'shared', editor_revision: 5, name: 'Team' });
 const operations = new Set(); let failed = false;
 app.sync = async () => {};
 window.Native.call = async (action, request) => {
  if (action === 'draft') {
   if (request.draft === null && failure === 'clear' && !failed) { failed = true; throw Error('Clear failed'); }
   app.state.draft = structuredClone(request.draft); return;
  }
  assert.equal(action, 'save');
  assert.equal(request.library, library._id);
  operations.add(request.operation_id);
  if (failure === 'publish' && !failed) { failed = true; throw Error('Publish failed'); }
  return { id: 'saved', library: library._id };
 };
 await app.openEditor(library);
 const choose = id => app.$('editor-form').querySelector('[data-mobile-select="edit-library"] [data-mobile-option="' + id + '"]').click();
 choose('team'); assert.equal(app.editing.library, 'team');
 choose(library._id); assert.equal(app.editing.library, library._id);
 const operation = app.editing.operation_id;
 app.$('replace').value = 'Copy'; app.scheduleDraft();
 await assert.rejects(app.save(), /failed/);
 for (const reopen of [false, true]) {
  if (reopen) { close(); await app.editorCloseJob; await app.resumeDraft(); }
  assert.equal(app.$('edit-library').disabled, true);
  assert.equal(app.$('editor-form').querySelector('[data-mobile-select="edit-library"] .mobile-select-button').disabled, true);
  choose('team'); assert.equal(app.editing.library, library._id);
  choose(library._id); assert.equal(app.editing.operation_id, operation);
 }
 await app.save(); await app.editorCloseJob;
 assert.deepEqual([...operations], [operation]);
 assert.equal(app.state.draft, null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import pug from 'pug';
import { promptFields } from '../prompt.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
test('template answers preserve names inherited by ordinary JavaScript objects', async () => {
 const dom = new JSDOM(pug.renderFile(new URL('../prompt.pug', import.meta.url).pathname));
 try {
  const root = dom.window.document; const fields = ['__proto__', 'constructor', 'toString'];
  const pending = promptFields(root, { fields, variables: Object.fromEntries(fields.map(name => [name, { required: true }])) });
  for (const input of root.querySelectorAll('input')) input.value = `Answer for ${input.name}`;
  root.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  assert.equal(JSON.stringify(await pending), JSON.stringify(Object.fromEntries(fields.map(name => [name, `Answer for ${name}`]))));
 } finally { dom.window.close(); }
});
for (const dialog of [false, true]) for (const action of ['submit', 'cancel', 'Escape', 'change focus', 'switch account', 'switch after submit', 'refresh token']) test(`template ${action} retains focus ${dialog ? 'inside a Bootstrap modal' : 'on an ordinary page'}`, async () => {
 const markup = dialog ? '<div id="dialog" class="modal" role="dialog" tabindex="-1"><div class="modal-dialog"><div class="modal-content"><textarea></textarea></div></div></div>' : '<textarea></textarea>';
 const dom = new JSDOM(markup, { url: 'https://example.test', runScripts: 'outside-only' });
 try {
  const { window } = dom; const document = window.document; document.hasFocus = () => true;
  if (dialog) { window.eval(readFileSync(new URL('../../server/node_modules/bootstrap/dist/js/bootstrap.bundle.js', import.meta.url), 'utf8')); window.bootstrap.Modal.getOrCreateInstance(document.querySelector('#dialog'), { backdrop: 'static' }).show(); }
  let shadow; const attach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (options) { shadow = attach.call(this, options); return shadow; };
  let keydown; const listen = document.addEventListener.bind(document);
  document.addEventListener = (type, handler, ...args) => { if (type === 'keydown') keydown = handler; listen(type, handler, ...args); };
  const item = { id: 'one', library_id: 'library', trigger: 'brb', content: { type: 'template' } };
  let finish, changed; let answers = 0;
  window.realPromptFields = promptFields;
  window.chrome = { storage: { onChanged: { addListener(handler) { changed = handler; } } }, runtime: { getURL: name => name, onMessage: { addListener() {} }, sendMessage: async message => {
   if (message.type === 'snapshot') return { ok: true, value: { items: [item], prefix: ';' } };
   if (message.type === 'match') return { ok: true, value: { trigger: item.trigger, erase: 4 } };
   if (message.type === 'prepare' && !message.preview) answers++;
   if (message.type === 'prepare' && !message.preview && ['change focus', 'switch after submit'].includes(action)) await new Promise(resolve => { finish = resolve; });
   if (message.type === 'prepare') return { ok: true, value: { item, rendered: { fields: message.preview ? ['name'] : [], template: { variables: { name: { default: 'Sam', label: 'Customer', required: false, multiline: true } } }, text: message.preview ? 'Hello [name]' : 'Hello ' + message.values.name } } };
   return { ok: true, value: { items: [], verified: true } };
  } } };
  const html = pug.renderFile(new URL('../prompt.pug', import.meta.url).pathname);
  window.fetch = async name => ({ text: async () => name === 'prompt.html' ? html : '' });
  document.execCommand = (_command, _ui, text) => { const editor = document.activeElement; editor.value = editor.value.slice(0, editor.selectionStart) + text + editor.value.slice(editor.selectionEnd); editor.setSelectionRange(text.length, text.length); return true; };
  const source = readFileSync(new URL('../content.js', import.meta.url), 'utf8').replace("await import(chrome.runtime.getURL('prompt.js'))", '({ promptFields: window.realPromptFields })');
  window.eval(source);
  await tick();
  const editor = document.querySelector('textarea'); editor.value = ';brb'; editor.focus(); editor.setSelectionRange(4, 4);
  await tick();
  keydown({ key: ' ', isTrusted: true, target: editor, preventDefault() {}, stopImmediatePropagation() {} });
  await tick(); await tick();
  const host = shadow.host; const field = shadow.querySelector('textarea');
  assert.equal(field.value, 'Sam'); assert.equal(field.required, false); assert.equal(shadow.querySelector('label').textContent, 'Customer');
  assert.equal(host.shadowRoot, null); assert.equal(host.parentElement, dialog ? document.querySelector('#dialog') : document.documentElement);
  assert.equal(shadow.activeElement, field); assert.equal(document.activeElement, host);
  if (action === 'Escape') {
   field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
   await tick();
   assert.equal(host.isConnected, true);
  }
  if (action === 'refresh token' || action === 'switch account') changed({ tokens: { oldValue: { account: 'one' }, newValue: { account: action === 'switch account' ? 'two' : 'one', access_token: 'new' } }, items: { newValue: [item] } }, 'local');
  if (['submit', 'change focus', 'refresh token', 'switch account', 'switch after submit'].includes(action)) { field.value = 'Ada'; shadow.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); }
  else if (action === 'cancel') shadow.querySelector('[data-cancel]').click();
  else field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await tick();
  assert.equal(host.isConnected, false); assert.equal(document.activeElement, editor);
  if (action === 'switch after submit') {
   changed({ tokens: { oldValue: { account: 'one' }, newValue: { account: 'two' } }, items: { newValue: [item] } }, 'local');
   finish(); await tick();
  }
  if (action === 'change focus') {
   const other = document.createElement('input'); editor.after(other); other.focus();
   finish(); await tick();
   assert.equal(document.activeElement, other); assert.equal(editor.value, ';brb'); assert.equal(other.value, '');
   return;
  }
  if (action === 'switch account') assert.equal(answers, 0);
  assert.equal(editor.value, action === 'submit' || action === 'refresh token' ? 'Hello Ada' : ';brb');
  if (action !== 'submit' && action !== 'refresh token') { assert.equal(editor.selectionStart, 4); assert.equal(editor.selectionEnd, 4); }
 } finally { dom.window.close(); }
});

test('removing a page dialog cancels its prompt even during prompt setup', async () => {
 const dom = new JSDOM('<dialog open><div></div></dialog>');
 try {
  const dialog = dom.window.document.querySelector('dialog');
  const shadow = dialog.firstChild.attachShadow({ mode: 'closed' });
  const html = pug.renderFile(new URL('../prompt.pug', import.meta.url).pathname);
  shadow.innerHTML = html;
  const pending = promptFields(shadow, { fields: ['name'] });
  dialog.remove();
  assert.equal(await pending, null);
  shadow.innerHTML = html;
  assert.equal(await promptFields(shadow, { fields: ['name'] }), null);
 } finally { dom.window.close(); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import pug from 'pug';
import { BrowserSource } from './browser-source.js';

test('personal abbreviation updates only its row and ignores duplicate and out-of-order responses', async () => {
	const snippets = [{ id: 'one', title: 'One', trigger: 'tw', effective_trigger: 'tw', replace: 'Shared', revision: 1, personal: { revision: 0, trigger: null, conflicts: [] } }, { id: 'two', title: 'Two', trigger: 'other', replace: 'Other', revision: 1 }];
	const library = { _id: 'shared', name: 'Shared', shared: true, revision: 1, permissions: { edit: true, manage: true }, snippets };
	const dom = new JSDOM('<div id="libraries"></div>' + pug.renderFile('./views/ajax/editor.pug', { library }), { runScripts: 'outside-only', pretendToBeVisual: true });
	try {
		const source = (await readFile('./public/app.js', 'utf8')).replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
		dom.window.eval(source);
		const client = Object.create(dom.window.TypeRelay.prototype);
		Object.assign(client, { libraries: new Map([['shared', library]]), tombstones: new Map(), selected: 'shared', selectedSnippets: new Set(['one']) });
		client.request = () => { throw new Error('No page, section, or library reload allowed'); };
		const document = dom.window.document;
		const container = document.querySelector('#snippets'); const sibling = document.querySelector('[data-snippet="two"]');
		document.querySelector('[data-edit-snippet="one"]').focus();
		client.syncSelection();
		const node = document.querySelector('[data-snippet="one"]');
		const result = { personal_sequence: 5, personal_abbreviations: [{ snippet: 'one', revision: 1, trigger: 'mine', conflicts: [] }] };
		const updates = [];
		const patch = client.updateAbbreviation.bind(client);
		client.updateAbbreviation = (element, snippet) => { updates.push(snippet.id); patch(element, snippet); };
		await client.apply(result);
		await client.apply(result);
		await client.apply({ personal_sequence: 4, personal_abbreviations: [{ snippet: 'one', revision: 2, trigger: 'stale', conflicts: [] }] });
		assert.deepEqual(updates, ['one']);
		assert.equal(document.querySelector('[data-snippet="one"]'), node);
		assert.equal(document.querySelector('[data-snippet="two"]'), sibling);
		assert.equal(document.querySelector('#snippets'), container);
		assert.equal(document.activeElement.dataset.editSnippet, 'one');
		assert.equal(document.querySelector('[data-select-snippet="one"]').checked, true);
		assert.equal(library.snippets[0].trigger, 'tw');
		assert.equal(library.snippets[0].effective_trigger, 'mine');
		assert.match(node.textContent, /mine/);
	} finally { dom.window.close(); }
});

test('snippet edits and creates reorder individual rows without reloading or losing focus and selection', async () => {
	const snippets = [{ id: 'old', trigger: 'old', replace: 'Old', revision: 1 }, { id: 'new', trigger: 'new', replace: 'New', revision: 1 }];
	const library = { _id: 'one', name: 'Library', revision: 1, permissions: { edit: true, manage: true }, snippets };
	const dom = new JSDOM('<div id="libraries"></div>' + pug.renderFile('./views/ajax/editor.pug', { library }), { runScripts: 'outside-only', pretendToBeVisual: true });
	try {
		const source = (await readFile('./public/app.js', 'utf8')).replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
		dom.window.eval(source);
		const client = Object.create(dom.window.TypeRelay.prototype);
		Object.assign(client, { libraries: new Map([['one', library]]), tombstones: new Map(), selected: 'one', selectedSnippets: new Set(['old']) });
		client.request = () => { throw new Error('Unexpected fetch or reload'); };
		const { document } = dom.window;
		const container = document.querySelector('#snippets');
		const editor = container.parentNode;
		const sibling = document.querySelector('[data-snippet="old"]');
		document.querySelector('[data-edit-snippet="new"]').focus();
		const updated = { ...library, revision: 2, snippets: [{ ...snippets[1], revision: 2, replace: 'Edited' }, snippets[0]] };
		const result = { library: updated, html: pug.renderFile('./views/ajax/library.pug', { library: updated }), fragments: updated.snippets.map(snippet => ({ id: snippet.id, revision: snippet.revision, html: pug.renderFile('./views/ajax/snippet.pug', { library, snippet }) })) };
		await client.apply(result);
		await client.apply(result);
		await client.apply({ ...result, library });
		assert.deepEqual([...container.children].map(node => node.dataset.snippet), ['new', 'old']);
		assert.equal(document.querySelector('[data-snippet="old"]'), sibling);
		assert.equal(document.querySelector('#snippets'), container);
		assert.equal(container.parentNode, editor);
		assert.equal(document.activeElement.dataset.editSnippet, 'new');
		assert.equal(document.querySelector('[data-select-snippet="old"]').checked, true);
		assert.equal(document.querySelector('[data-snippet="new"] pre').textContent, 'Edited');
		assert.equal(document.querySelector('[data-id="one"]').classList.contains('active-library'), true);
		assert.equal(document.querySelector('[data-id="one"]').getAttribute('aria-pressed'), 'true');
		const other = { ...library, _id: 'two' };
		await client.apply({ library: other, html: pug.renderFile('./views/ajax/library.pug', { library: other }) });
		assert.equal(document.querySelector('[data-id="two"]').getAttribute('aria-pressed'), 'false');
		assert.equal(document.querySelector('[data-id="two"]').classList.contains('active-library'), false);
		assert.equal(document.querySelector('[data-id="one"]').getAttribute('aria-pressed'), 'true');
		client.request = async (path, method, body) => {
			assert.equal(path, 'libraries/one/snippets');
			assert.equal(method, 'POST');
			assert.equal(Object.hasOwn(body.changes[0], 'touch'), false, 'Web Save must not force an unchanged snippet update');
			return result;
		};
		client.poll = async () => {};
		await client.snippet('new', { trigger: 'new', replace: 'Edited' });
		assert.equal(document.querySelector('#snippets'), container);

		const created = { id: 'created', trigger: 'created', replace: 'Created', revision: 1 };
		await client.apply({ library: { ...updated, revision: 3, snippets: [created, ...updated.snippets] }, html: result.html, fragments: [{ id: created.id, revision: 1, html: pug.renderFile('./views/ajax/snippet.pug', { library, snippet: created }) }, ...result.fragments] });
		assert.deepEqual([...container.children].map(node => node.dataset.snippet), ['created', 'new', 'old']);
	} finally { dom.window.close(); }
});

test('active snippets sort by update timestamp, retaining legacy order without timestamps', async () => {
	const { Libraries } = await import('../services/libraries.js');
	const { Snippet } = await import('../model/index.js');
	assert.equal(Snippet.schema.options.timestamps, true);
	const original = Snippet.find;
	const entries = [{ id: 'legacy', state: 'active' }, { id: 'older', state: 'active', updatedAt: new Date('2026-09-01') }, { id: 'latest', state: 'active', updatedAt: new Date('2026-09-16') }, { id: 'trash', state: 'trashed', updatedAt: new Date('2026-09-17') }, { id: 'legacy2', state: 'active' }];
	Snippet.find = () => ({ sort() { return this; }, session() { return this; }, read() { return this; }, lean: async () => entries });
	try {
		const result = await Libraries.hydrate({ _id: 'one' });
		assert.deepEqual(result.snippets.map(snippet => snippet.id), ['latest', 'older', 'legacy', 'legacy2']);
		assert.deepEqual(result.records.map(snippet => snippet.id), entries.map(snippet => snippet.id));
	} finally { Snippet.find = original; }
});


test('library trash and restore are ordered by revision, so delayed deletions never remove a restored library', async () => {
	const library = { _id: 'one', name: 'Library', revision: 1, permissions: { edit: true, manage: true }, snippets: [{ id: 'a', trigger: 'a', replace: 'A', revision: 1 }] };
	const dom = new JSDOM('<div id="libraries"></div>' + pug.renderFile('./views/ajax/editor.pug', { library }), { runScripts: 'outside-only', pretendToBeVisual: true });
	try {
		const source = (await readFile('./public/app.js', 'utf8')).replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
		dom.window.eval(source);
		const client = Object.create(dom.window.TypeRelay.prototype);
		Object.assign(client, { libraries: new Map([['one', library]]), tombstones: new Map(), selected: 'one', selectedSnippets: new Set() });
		client.request = () => { throw new Error('No page, section, or library reload allowed'); };
		const { document } = dom.window;
		const at = (revision, deleted) => { const next = { ...library, revision, deleted }; return { library: next, html: pug.renderFile('./views/ajax/library.pug', { library: next }) }; };
		const present = () => Boolean(document.querySelector('[data-id="one"]')) && Boolean(document.querySelector('[data-editor]')) && client.selected === 'one' && client.libraries.has('one');
		await client.apply(at(3, false));
		assert.equal(present(), true);
		await client.apply(at(2, true));
		assert.equal(present(), true);
		assert.equal(client.tombstones.has('one'), false);
		await client.apply(at(4, true));
		assert.equal(document.querySelector('[data-id="one"]'), null);
		assert.equal(document.querySelector('[data-editor]'), null);
		assert.equal(client.selected, null);
		await client.apply(at(4, true));
		await client.apply(at(3, false));
		assert.equal(document.querySelector('[data-id="one"]'), null);
		await client.apply(at(5, false));
		assert.ok(document.querySelector('[data-id="one"]'));
		assert.equal(client.libraries.get('one').revision, 5);
		assert.equal(client.tombstones.has('one'), false);
		await client.apply({ library: { ...client.libraries.get('one'), deleted: true } });
		assert.equal(document.querySelector('[data-id="one"]'), null);
		await client.apply(at(5, false));
		assert.equal(document.querySelector('[data-id="one"]'), null, 'a delayed response is not a grant');
		await client.apply(at(5, false), true);
		assert.ok(document.querySelector('[data-id="one"]'), 'access re-granted at the same revision shows the library again');
		assert.equal(client.tombstones.has('one'), false);
	} finally { dom.window.close(); }
});

test('library export sends its account, downloads the named bundle and preserves the editor on failure', async () => {
	const library = { _id: 'library', name: 'Library', permissions: { edit: true, manage: true }, snippets: [] };
	const dom = new JSDOM(pug.renderFile('./views/ajax/editor.pug', { library }), { runScripts: 'outside-only' });
	try {
		const source = (await readFile('./public/app.js', 'utf8')).replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
		dom.window.eval(source);
		const client = Object.create(dom.window.TypeRelay.prototype); client.account = 'account';
		const { document } = dom.window; const editor = document.querySelector('[data-editor]'); const button = document.querySelector('[data-export-library]');
		let downloaded = 0; let failed = false; const blob = new dom.window.Blob(['PK']); const revoked = [];
		dom.window.fetch = async (path, options) => { assert.equal(path, '/api/v2/libraries/library/export-bundle'); assert.equal(options.headers['X-Account-Id'], 'account'); assert.equal(button.disabled, true); return { ok: !failed, headers: new Map([['Content-Disposition', 'attachment; filename="Library.typerelay.zip"']]), blob: async () => blob, json: async () => ({ error: 'Export denied' }) }; };
		dom.window.URL.createObjectURL = value => { assert.equal(value, blob); return 'blob:bundle'; };
		dom.window.URL.revokeObjectURL = value => revoked.push(value);
		dom.window.setTimeout = callback => { callback(); };
		dom.window.HTMLAnchorElement.prototype.click = function () { assert.equal(this.download, 'Library.typerelay.zip'); assert.equal(this.href, 'blob:bundle'); downloaded++; };
		await client.onClick({ target: button });
		assert.equal(downloaded, 1); assert.deepEqual(revoked, ['blob:bundle']); assert.equal(button.disabled, false);
		failed = true;
		await assert.rejects(client.onClick({ target: button }), /Export denied/);
		assert.equal(downloaded, 1); assert.equal(button.disabled, false); assert.equal(document.querySelector('[data-editor]'), editor);
	} finally { dom.window.close(); }
});


test('failed saves restore the submitter focus without stealing moved focus or reopening a closed form', async () => {
 const dom = new JSDOM('<div id="form-modal" class="modal show"><form id="record-form"><textarea name="replace">Unsaved edit</textarea><button type="submit">Save</button></form></div><input id="other">', { runScripts: 'outside-only' });
 try {
  const source = (await readFile('./public/app.js', 'utf8')).replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
  dom.window.eval(source);
  const client = Object.create(dom.window.TypeRelay.prototype); const errors = []; client.toast = message => errors.push(message);
  const { document } = dom.window; const form = document.querySelector('form'); const button = form.querySelector('button'); const other = document.querySelector('#other');
  const submit = async during => { button.focus(); client.submit = async () => { assert.equal(button.disabled, true); document.body.tabIndex = -1; document.body.focus(); during?.(); throw new Error('Save unavailable'); }; await client.onSubmit({ target: form, submitter: button, preventDefault() {} }); assert.equal(button.disabled, false); assert.equal(form.elements.replace.value, 'Unsaved edit'); assert.equal(document.querySelector('form'), form); };
  await submit(); assert.equal(document.activeElement, button);
  await submit(() => other.focus()); assert.equal(document.activeElement, other);
  await submit(() => document.querySelector('#form-modal').classList.remove('show')); assert.equal(document.activeElement, document.body);
  assert.deepEqual(errors, ['Save unavailable', 'Save unavailable', 'Save unavailable']);
 } finally { dom.window.close(); }
});

test('reused form and Save carry the active Managani feature and section', async () => {
	const dom = new JSDOM('<div id="settings"></div><div id="form-modal"><h2 id="form-title"></h2><form id="record-form"><div id="form-fields"></div><button type="button" data-bs-dismiss="modal">Cancel</button><button type="submit">Save</button></form></div>', { runScripts: 'outside-only' });
	try {
		const source = (await BrowserSource.script()).replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
		dom.window.eval(source);
		const { document } = dom.window;
		const modal = document.querySelector('#form-modal');
		const form = document.querySelector('#record-form');
		const button = form.querySelector('[type=submit]');
		const instance = { show: () => modal.classList.add('show'), hide: () => modal.classList.remove('show') };
		dom.window.bootstrap = { Modal: { getOrCreateInstance: () => instance, getInstance: () => instance } };
		const client = Object.create(dom.window.TypeRelay.prototype);
		client.codeEditor = async () => {};
		client.toast = () => {};
		const saved = [];
		const fragment = kind => '<input name="kind" value="' + kind + '">' + (kind === 'conflict' ? pug.renderFile('./views/ajax/form.pug', { kind, library: { revision: 1 }, conflict: { local: {} }, current: {} }) : '<select id="destination-library"><option>Library</option></select>');
		client.request = async path => fragment(path.split(/[/?]/)[1]);
		const record = fields => saved.push(fields.get('kind'));
		const context = element => [element.closest('[data-managani-feature]').dataset.managaniFeature, element.closest('[data-managani-section]').dataset.managaniSection];
		const kinds = [
			['library', 'libraries', 'library_form'],
			['snippet', 'snippets', 'snippet_editor'],
			['personal', 'snippets', 'personal_abbreviations'],
			['conflict', 'snippets', 'sync_conflicts'],
			['move', 'snippets', 'move_snippets'],
			['import', 'import', 'snippet_import'],
			['snippetslab', 'import', 'snippet_import'],
			['library', 'libraries', 'library_form'],
		];
		for (const [kind, feature, section] of kinds) {
			await client.form(kind, {}, record);
			assert.equal(modal.classList.contains('show'), true);
			assert.equal(form.elements.kind.value, kind);
			assert.deepEqual(context(form.elements.kind), [feature, section]);
			assert.deepEqual(context(button), [feature, section]);
			if (button.disabled) instance.hide();
			else await client.onSubmit({ target: form, submitter: button, preventDefault() {} });
		}
		assert.deepEqual(saved, ['library', 'snippet', 'personal', 'conflict', 'move', 'library']);
		let resolveOld;
		client.request = path => path.startsWith('forms/snippet?') ? new Promise(resolve => { resolveOld = resolve; }) : Promise.resolve(fragment('personal'));
		const older = client.form('snippet', {}, record);
		await client.form('personal', {}, record);
		resolveOld(fragment('snippet'));
		assert.equal(await older, false);
		assert.deepEqual(context(button), ['snippets', 'personal_abbreviations']);
		assert.equal(form.elements.kind.value, 'personal');
		await client.onSubmit({ target: form, submitter: button, preventDefault() {} });
		assert.equal(saved.at(-1), 'personal');
		let finishUpload;
		client.richView = { pending: new Set([new Promise(resolve => { finishUpload = resolve; })]) };
		let finishSave;
		client.submit = fields => { saved.push(fields.get('kind')); return new Promise(resolve => { finishSave = resolve; }); };
		const saving = client.onSubmit({ target: form, submitter: button, preventDefault() {} });
		assert.equal(modal.inert, true);
		assert.equal(await client.form('move', {}, record), false);
		await client.onSubmit({ target: form, submitter: button, preventDefault() {} });
		form.elements.kind.value = 'uploaded';
		finishUpload();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(saved.at(-1), 'uploaded');
		finishSave(true);
		await saving;
		assert.equal(modal.inert, false);
		assert.equal(modal.classList.contains('show'), false);

	} finally { dom.window.close(); }
});

test('a poll preserves concurrently updated libraries and uses sync overrides without requesting HTML on cursor changes', async () => {
 const dom = new JSDOM('<div id="libraries"></div>', { runScripts: 'outside-only' });
 try {
  const source = (await readFile('./public/app.js', 'utf8')).replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
  dom.window.eval(source);
  const client = Object.create(dom.window.TypeRelay.prototype);
  const libraries = new Map(['updated', 'revoked'].map(_id => [_id, { _id, revision: 1 }]));
  Object.assign(client, { libraries, tombstones: new Map(), cursor: 0, syncSelection() {} });
  let presentationCalls = 0;
  client.applyPersonal = (rows, sequence) => { assert.deepEqual(rows, []); presentationCalls++; client.personalSequence = sequence; };
  let cursor = 0; let requests = 0;
  client.request = async path => {
   requests++;
   assert.match(path, /^sync[?]/);
   return { personal_abbreviations: [], libraries: [], conflicts: [], accessible: [...libraries.keys()].filter(id => id === 'created' || requests > 1), cursor, capabilities: { personal_abbreviations: true } };
  };
  const polling = client.poll();
  libraries.set('created', { _id: 'created', revision: 1 });
  libraries.set('updated', { _id: 'updated', revision: 2 });
  await polling;
  assert.deepEqual([...libraries.keys()], ['updated', 'created']);
  assert.equal(requests, 2);
  assert.equal(presentationCalls, 1);
  cursor++;
  await client.poll();
  await client.poll();
  assert.equal(presentationCalls, 2);
 } finally { dom.window.close(); }
});

class SyncFixture {
	static async create(t) {
		const library = { _id: 'one', revision: 1, state: 'active', name: 'Shared', permissions: { edit: true, manage: true }, snippets: [] };
		const conflict = { _id: 'conflict', library: 'one' };
		const dom = new JSDOM('<meta name="csrf-token" content="test"><div id="libraries"></div><div id="editor"></div><div id="conflicts">' + pug.renderFile('./views/ajax/conflict.pug', { conflict }) + '</div>', { runScripts: 'outside-only' });
		t.after(() => dom.window.close());
		const source = (await readFile('./public/app.js', 'utf8')).replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
		dom.window.eval(source);
		const client = Object.create(dom.window.TypeRelay.prototype);
		Object.assign(client, { libraries: new Map([['one', library]]), tombstones: new Map(), selectedSnippets: new Set(), openVersion: 0, snippetValue: async () => ({ replace: 'New' }) });
		return { client, library, conflict, window: dom.window, document: dom.window.document };
	}
}

test('resolution submits the revision shown in the form even if a newer revision arrives', async t => {
	const { client, library, conflict, document, window } = await SyncFixture.create(t);
	client.form = async (kind, _params, save) => {
		const form = document.createElement('form');
		form.innerHTML = pug.renderFile('./views/ajax/form.pug', { kind, library, conflict, current: null, snippet: null });
		library.revision++;
		await save(new window.FormData(form));
	};
	let sent;
	client.request = async (path, method, body) => { assert.equal(path, 'conflicts/conflict'); sent = body; throw new Error('Review latest version'); };
	await assert.rejects(client.onClick({ target: document.querySelector('[data-resolve]') }), /Review latest/);
	assert.equal(sent.base_library, 'one');
	assert.equal(sent.base_revision, 1);
	assert.ok(document.querySelector('[data-conflict]'));
});

test('a lost reply and unchanged retry use the same snippet and operation IDs', async t => {
	const { client, library, window } = await SyncFixture.create(t);
	const bodies = [];
	client.form = async (_kind, _params, save) => {
		client.submitting = true;
		client.formOperation = window.crypto.randomUUID();
		for (let i = 0; i < 2; i++) await assert.rejects(save(new window.FormData()), /Lost reply/);
		return false;
	};
	window.fetch = async (_path, options) => { bodies.push(JSON.parse(options.body)); throw new Error('Lost reply'); };
	await client.editSnippet(library);
	await client.editSnippet(library);
	assert.deepEqual(bodies[0], bodies[1]);
	assert.ok(bodies[0].changes[0].id);
	assert.notEqual(bodies[0].changes[0].id, bodies[2].changes[0].id);
	assert.equal(bodies[0].changes[0].base_revision, null);
});

for (const change of ['edit', 'revoke', 'demote']) test('delayed editor cannot undo a concurrent ' + change, async t => {
	const { client, library, document } = await SyncFixture.create(t);
	client.request = async () => ({ library, html: '<div data-editor="one"></div>', card: '<article data-id="one"></article>' });
	const opening = client.open('one');
	const next = { ...library, deleted: change === 'revoke', revision: change === 'edit' ? 2 : 1, permissions: { edit: false, manage: false } };
	await client.apply({ library: next, html: '<article data-id="one"></article>' });
	await assert.rejects(opening, /Library changed/);
	assert.equal(client.libraries.get('one'), next.deleted ? undefined : next);
	assert.equal(document.querySelector('[data-editor]'), null);
});

test('sync refreshes changed permissions and moved conflicts once without replacing the editor', async t => {
	const { library, conflict, client, document } = await SyncFixture.create(t);
	client.selected = library._id;
	document.querySelector('#editor').innerHTML = pug.renderFile('./views/ajax/editor.pug', { library });
	const editor = document.querySelector('[data-editor]');
	const changed = { ...library, permissions: { edit: false, manage: false } };
	const moved = { ...conflict, library: 'two' };
	const requests = [];
	client.request = async path => {
		if (path.startsWith('sync?')) return { libraries: [changed], accessible: ['one', 'two'], conflicts: [moved], cursor: 2 };
		requests.push(path);
		if (path === 'library-view/one') return { library: changed, html: pug.renderFile('./views/ajax/library.pug', { library: changed }), fragments: [] };
		if (path === 'fragments/conflict/conflict') return pug.renderFile('./views/ajax/conflict.pug', { conflict: moved });
		assert.fail(path);
	};
	await client.poll();
	await client.poll();
	assert.deepEqual(requests, ['library-view/one', 'fragments/conflict/conflict']);
	assert.equal(document.querySelector('[data-editor]'), editor);
	assert.ok(document.querySelector('[data-add-snippet]').hidden);
	assert.ok(document.querySelector('[data-library-settings]').hidden);
	assert.equal(document.querySelector('[data-resolve]').dataset.library, 'two');
});

test('a conflicting web edit opens review instead of closing the editor as saved', async t => {
	const { client, library, window } = await SyncFixture.create(t);
	const messages = [];
	client.toast = (title, icon) => messages.push({ title, icon });
	client.request = async () => ({ conflicts: ['new-conflict'] });
	let save;
	client.form = async (kind, params, submit) => {
		if (kind === 'snippet') { save = submit; return false; }
		assert.equal(client.submitting, false);
		assert.equal(kind, 'conflict');
		assert.equal(params.library, library._id);
		assert.equal(params.conflict, 'new-conflict');
	};
	await client.editSnippet(library, 'edited');
	client.submitting = true;
	assert.equal(await save(new window.FormData()), false);
	assert.equal(messages.length, 1);
	assert.equal(messages[0].icon, 'warning');
	assert.match(messages[0].title, /Review/);
});

test('Trash uses the reviewed revision if sync updates a snippet during confirmation', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	const snippet = { id: 'same', trigger: 'test', revision: 1, replace: 'Before' };
	library.snippets = [snippet];
	client.selected = library._id;
	document.querySelector('#editor').innerHTML = pug.renderFile('./views/ajax/editor.pug', { library });
	client.confirm = async () => {
		client.libraries.set(library._id, { ...library, revision: 2, snippets: [{ ...snippet, revision: 2, replace: 'After' }] });
		return true;
	};
	let sent;
	client.request = async (path, method, body) => { sent = body; return {}; };
	client.poll = async () => {};
	await client.onClick({ target: document.querySelector('[data-delete-snippet]') });
	assert.equal(sent.base_revision, 1);
	assert.equal(sent.changes[0].base_revision, 1);
	assert.equal(sent.changes[0].base.replace, 'Before');
	assert.equal(sent.changes[0].value, null);
});

test('delayed library rows and editor HTML cannot undo a newer personal revision', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	const snippet = { id: 'same', trigger: 'default', revision: 1, replace: 'Before', personal: { snippet: 'same', revision: 0 } };
	library.snippets = [snippet]; library.shared = true;
	client.selected = library._id;
	document.querySelector('#editor').innerHTML = pug.renderFile('./views/ajax/editor.pug', { library });
	const stale = structuredClone(library);
	await client.apply({ personal_sequence: 5, personal_abbreviations: [{ snippet: 'same', revision: 1, trigger: 'mine', conflicts: [] }] });
	for (const revision of [1, 2]) {
		const next = { ...stale, revision, snippets: [{ ...stale.snippets[0], revision }] };
		const card = pug.renderFile('./views/ajax/library.pug', { library: next });
		const html = pug.renderFile('./views/ajax/editor.pug', { library: next });
		client.request = async () => ({ html, card, library: structuredClone(next) });
		await client.apply({ library: structuredClone(next), html: card, fragments: [{ id: 'same', revision, html: pug.renderFile('./views/ajax/snippet.pug', { library: next, snippet: next.snippets[0] }) }] });
		assert.equal(document.querySelector('[data-snippet] h3').textContent, 'mine');
		await client.open('one');
		assert.equal(document.querySelector('[data-snippet] h3').textContent, 'mine');
		assert.equal(client.libraries.get('one').snippets[0].personal.revision, 1);
	}
});

test('a change in another row toggles a collision warning at the same snippet revision', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	const snippet = { id: 'same', trigger: 'test', revision: 1, replace: 'Test' };
	library.snippets = [snippet]; library.shared = true;
	client.selected = library._id;
	document.querySelector('#editor').innerHTML = pug.renderFile('./views/ajax/editor.pug', { library });
	const node = document.querySelector('[data-snippet]');
	for (const [index, collision] of [true, false].entries()) {
		const next = { ...library, revision: index + 2, snippets: [{ ...snippet, abbreviation_collision: collision }] };
		if (collision) next.snippets.push({ ...snippet, id: 'other', abbreviation_collision: true });
		const fragments = next.snippets.map(row => ({ id: row.id, revision: row.revision, html: pug.renderFile('./views/ajax/snippet.pug', { library: next, snippet: row }) }));
		await client.apply({ library: next, html: pug.renderFile('./views/ajax/library.pug', { library: next }), fragments });
		assert.equal(node.querySelector('[data-collision]').hidden, !collision);
		assert.equal(node, document.querySelector('[data-snippet="same"]'));
	}
});

test('sharing changes refresh only the affected snippet controls at unchanged snippet revision', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	const snippet = { id: 'same', trigger: 'test', revision: 1, replace: 'Test' };
	library.snippets = [snippet]; library.shared = false;
	client.selected = library._id;
	document.querySelector('#editor').innerHTML = pug.renderFile('./views/ajax/editor.pug', { library });
	const editor = document.querySelector('[data-editor]');
	client.selectedSnippets.add(snippet.id);
	for (const [index, shared] of [true, false].entries()) {
		document.querySelector(shared ? '[data-delete-snippet]' : '[data-personal-snippet]').focus();
		const next = { ...library, revision: index + 2, shared };
		const fragment = { id: snippet.id, revision: 1, html: pug.renderFile('./views/ajax/snippet.pug', { library: next, snippet }) };
		await client.apply({ library: next, html: pug.renderFile('./views/ajax/library.pug', { library: next }), fragments: [fragment] });
		assert.equal(!!document.querySelector('[data-personal-snippet]'), shared);
		assert.equal(document.activeElement, document.querySelector(shared ? '[data-delete-snippet]' : '[data-snippet]'));
		assert.ok(document.querySelector('[data-select-snippet]').checked);
		assert.equal(document.querySelector('[data-editor]'), editor);
	}
});

test('a late Trash response cannot restore removed rows or the old purge count', async t => {
	const { client, document } = await SyncFixture.create(t);
	document.body.innerHTML = '<div id="trash-items"></div><button id="empty-trash"></button><div id="trash-empty"></div>';
	const old = Promise.withResolvers();
	client.request = () => old.promise;
	const loading = client.loadTrash();
	client.request = async () => ({ items: [], html: '<div></div>' });
	await client.loadTrash();
	old.resolve({ items: [{ type: 'snippet', id: 'old', can_purge: true }], html: '<div><div data-trash-id="snippet-old"></div></div>' });
	await loading;
	assert.equal(client.trashItems.length, 0);
	assert.equal(document.querySelector('[data-trash-id]'), null);
	assert.equal(document.querySelector('#empty-trash').disabled, true);
	assert.equal(document.querySelector('#trash-empty').hidden, false);
});

test('library Trash submits the revision shown when settings opened', async t => {
	const { client, document, library, window } = await SyncFixture.create(t);
	const html = pug.renderFile('./views/ajax/form.pug', { kind: 'library', library, ctx: { entitlements: { capabilities: { sharing: false } } } });
	document.querySelector('#editor').innerHTML = html;
	window.bootstrap = { Modal: { getInstance: () => ({ hide() {} }) } };
	client.selected = library._id;
	client.libraries.set(library._id, { ...library, revision: 2 });
	client.confirm = async () => true;
	let sent;
	client.request = async (path, method, body) => { sent = { path, method, ...body }; return {}; };
	await client.onClick({ target: document.querySelector('[data-delete-library]') });
	assert.deepEqual(sent, { path: 'libraries/one', method: 'PATCH', base_revision: 1, deleted: true });
});

test('late file reads and previews cannot replace another import', async t => {
	const { client, document } = await SyncFixture.create(t);
	document.querySelector('#editor').innerHTML = '<form id="record-form">' + pug.renderFile('./views/ajax/form.pug', { kind: 'import', importFormat: { name: 'Test' } }) + '<button type="submit"></button></form>';
	const input = document.querySelector('#import-file'), target = document.querySelector('#preview-import');
	Object.defineProperty(input, 'files', { writable: true, value: [] });
	client.importFormat = 'raycast';
	for (const step of ['read', 'response']) {
		const deferred = Promise.withResolvers();
		input.files = [{ name: 'A', text: () => step === 'read' ? deferred.promise : 'A' }];
		client.request = () => { assert.equal(step, 'response'); return deferred.promise; };
		const pending = client.onClick({ target });
		await Promise.resolve();
		input.files = [{ name: 'B' }];
		deferred.resolve(step === 'read' ? 'A' : { html: '<div>Stale</div>' });
		await pending;
		assert.equal(document.querySelector('#import-preview').textContent, '');
		assert.equal(document.querySelector('button[type=submit]').disabled, true);
		assert.equal(client.importSource, undefined);
	}
});

test('only a conflict created by the current personal save raises a warning', async t => {
	const { client, document, library } = await SyncFixture.create(t);
	client.selected = library._id;
	client.formOperation = 'current';
	const target = document.createElement('button');
	target.dataset.personalSnippet = 'snippet';
	client.form = (kind, params, submit) => submit(new Map([['conflict', 'resolved'], ['base_revision', '1']]));
	const conflicts = [{ id: 'other' }];
	client.request = async () => ({ personal_abbreviations: [{ snippet: 'snippet', conflicts, revision: 2 }] });
	assert.equal(await client.onClick({ target }), undefined);
	conflicts.push({ id: 'current' });
	assert.match((await client.onClick({ target })).warning, /conflicts/);
});

test('a refresh failure after saving cannot reject the completed write', async t => {
	const { client, library } = await SyncFixture.create(t);
	const refresh = Promise.withResolvers();
	client.request = async () => ({ conflicts: [] });
	client.poll = () => refresh.promise;
	const warning = Promise.withResolvers();
	client.toast = (message, icon) => warning.resolve({ message, icon });
	await client.snippet('edited', {}, library);
	refresh.reject(new Error('Offline'));
	const notice = await warning.promise;
	assert.equal(notice.icon, 'warning');
	assert.match(notice.message, /Saved/);
});

test('YAML validation results stay with the reviewed file, text and form', async t => {
	const { client, document } = await SyncFixture.create(t);
	const editor = document.querySelector('#editor');
	editor.innerHTML = pug.renderFile('./views/ajax/form.pug', { kind: 'library', library: null });
	const field = document.querySelector('#yaml'), input = document.querySelector('#yaml-file'), target = document.querySelector('#preview');
	Object.defineProperty(input, 'files', { writable: true, value: [] });
	for (const change of [() => { field.value = 'new'; }, () => { input.files = [{}]; }, () => { editor.replaceChildren(); }]) {
		const deferred = Promise.withResolvers();
		client.request = () => deferred.promise;
		const pending = client.onClick({ target });
		change();
		deferred.resolve({ matches: [{}] });
		await pending;
		assert.ok(!document.querySelector('#preview-result')?.textContent);
	}
});

test('web edits and moves use the content, revision and sharing shown in the form', async t => {
	const { client, library, document, window } = await SyncFixture.create(t);
	const snippet = { id: 'item', revision: 4, trigger: 'test', title: 'Reviewed', content: { type: 'plain_text', version: 1, text: 'Reviewed' }, replace: 'Reviewed' };
	const form = document.createElement('form');
	form.innerHTML = pug.renderFile('./views/ajax/form.pug', { kind: 'snippet', library: { ...library, revision: 5, audience: 'personal' }, snippet, destinations: [{ _id: 'other', name: 'Other', audience: 'personal' }] });
	document.body.append(form);
	let save;
	client.form = async (kind, params, submit) => { save = submit; return false; };
	client.poll = async () => {};
	const writes = [];
	client.request = async (path, method, body) => { writes.push(body); return {}; };
	await client.editSnippet(library, snippet.id);
	library.revision = 7;
	library.snippets = [{ ...snippet, revision: 6 }];
	await save(new window.FormData(form));
	assert.equal(writes[0].base_revision, 5);
	assert.equal(writes[0].changes[0].base_revision, 4);
	assert.equal(writes[0].changes[0].base.content.text, 'Reviewed');
	form.elements.destination_library.value = 'other';
	client.libraries.set('other', { shared: true, audience: 'new' });
	await save(new window.FormData(form));
	assert.equal(writes[1].destination_audience, 'personal');
	assert.equal(writes[1].items[0].base_revision, 4);
});

test('access loss removes matching search previews and invalidates older searches', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	document.body.insertAdjacentHTML('beforeend', '<input id="search" value="q"><div id="search-results"><button data-search-library="one">Private</button><button data-search-library="two">Kept</button></div>');
	const pending = Promise.withResolvers();
	client.searchVersion = 0;
	client.request = () => pending.promise;
	const searching = client.filter();
	await client.apply({ library: { ...library, deleted: true } });
	pending.resolve('<button data-search-library="one">Private</button>');
	await searching;
	assert.equal(document.querySelector('#search-results').textContent, 'Kept');
});

test('device rows arrive together and a stale response cannot restore a revoked device', async t => {
	const { client, document } = await SyncFixture.create(t);
	document.body.insertAdjacentHTML('beforeend', '<ul id="devices"></ul>');
	const pending = Promise.withResolvers();
	client.devicesVersion = 0;
	const rows = [{ id: 'one', html: pug.renderFile('views/ajax/device.pug', { device: { _id: 'one', name: 'Chrome', client_type: 'browser', os: 'web' } }) }];
	client.request = path => { assert.equal(path, 'devices?format=rows'); return client.devicesVersion === 1 ? pending.promise : rows; };
	const slow = client.devices();
	await client.devices();
	assert.match(document.querySelector('#devices').textContent, /Browser extension/);
	pending.resolve([]);
	await slow;
	assert.ok(document.querySelector('[data-device="one"]'));
});

test('a late detail response cannot reverse an access sweep, but a new manifest can', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	let access = false;
	const detail = { library, html: pug.renderFile('./views/ajax/library.pug', { library }) };
	client.request = async path => path.startsWith('sync?') ? { cursor: access ? 2 : 1, accessible: access ? ['one'] : [], libraries: access ? [library] : [], conflicts: [] } : detail;
	await client.poll();
	await client.apply(detail);
	await client.apply({ ...detail, library: { ...library, revision: 2 } });
	assert.equal(client.libraries.has('one'), false);
	assert.equal(document.querySelector('[data-id="one"]'), null);
	access = true;
	await client.poll();
	assert.equal(client.libraries.get('one'), library);
	assert.ok(document.querySelector('[data-id="one"]'));
});

test('editor refresh keeps AI results from other libraries intact', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	client.selected = library._id;
	document.querySelector('#editor').innerHTML = pug.renderFile('./views/ajax/editor.pug', { library });
	document.body.insertAdjacentHTML('beforeend', pug.renderFile('./views/ajax/ai-search-results.pug', { results: [{ id: 'other', library: 'two', title: 'Result' }] }));
	const result = document.querySelector('[data-ai-result]');
	await client.apply({ library: { ...library, revision: 2 }, fragments: [], html: pug.renderFile('./views/ajax/library.pug', { library }) });
	assert.ok(result.isConnected);
});

test('copy checks library state even when the template revision has not changed', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	client.selected = library._id;
	library.snippets.push({ id: 'template', revision: 1, content: { type: 'template' } });
	const target = document.createElement('button');
	target.dataset.copySnippet = 'template';
	client.templateFill = { open: async (_content, verify) => verify() };
	client.request = async () => ({ library: { ...library, state: 'trashed', deleted: true } });
	await assert.rejects(client.onClick({ target }), /Snippet changed/);
	client.request = async () => ({ library });
	await client.onClick({ target });
});

test('a preview replaced during a poll gets one fresh access check', async t => {
	const { client, library } = await SyncFixture.create(t);
	let requests = 0;
	client.request = async () => {
		requests++;
		if (requests === 1) client.libraries.set('one', { ...library });
		return { accessible: [], libraries: [], conflicts: [], cursor: 7 };
	};
	await client.poll();
	assert.equal(requests, 2);
	assert.equal(client.libraries.size, 0);
});

test('trashing a library during rich rendering prevents clipboard writes', async t => {
	const { client, library, document, window } = await SyncFixture.create(t);
	client.selected = library._id;
	library.snippets.push({ id: 'rich', revision: 1, content: { type: 'rich_text', markdown: 'hello' } });
	const target = document.createElement('button');
	target.dataset.copySnippet = 'rich';
	const code = (await readFile('./public/template-editor.js', 'utf8')).replace(/^import .*;$/gm, '').replaceAll('export class ', 'class ');
	window.eval(code + '\nwindow.TemplateFill = TemplateFill;');
	window.RichTextRuntime = { render: async () => ({ text: 'hello', html: 'hello', fields: [] }) };
	let copies = 0;
	Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async () => copies++, write: async () => copies++ } });
	client.templateFill = Object.assign(Object.create(window.TemplateFill.prototype), { client, sequence: 0 });
	client.request = async () => ({ library });
	client.richAssets = async () => { await client.apply({ library: { ...library, revision: 2, deleted: true } }); return {}; };
	await assert.rejects(client.onClick({ target }), /Snippet changed/);
	assert.equal(copies, 0);
});

test('unsharing removes the current editor immediately and cannot undo a later grant', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	client.selected = library._id;
	document.querySelector('#editor').innerHTML = pug.renderFile('./views/ajax/editor.pug', { library });
	const detail = { library, html: pug.renderFile('./views/ajax/library.pug', { library }) };
	await client.apply(detail);
	const removal = { access_removed: { id: library._id, revision: 2 } };
	await client.apply(removal);
	await client.apply(removal);
	await client.apply(detail);
	assert.equal(document.querySelector('[data-editor], [data-id="one"], [data-conflict]'), null);
	assert.equal(client.selected, null);
	assert.equal(client.libraries.has('one'), false);
	const restored = { ...detail, library: { ...library, revision: 3 } };
	await client.apply(restored, true);
	await client.apply(removal);
	assert.equal(client.libraries.get('one'), restored.library);
	assert.equal(client.revoked.has('one'), false);
});

test('a large refresh indexes unchanged snippet nodes once and keeps the replacement order', async t => {
	const { client, library, document } = await SyncFixture.create(t);
	client.selected = library._id;
	library.snippets = Array.from({ length: 100 }, (_, i) => ({ id: 's' + i, revision: 1, replace: 'hello' }));
	const render = pug.compileFile('./views/ajax/snippet.pug');
	document.querySelector('#editor').innerHTML = pug.renderFile('./views/ajax/editor.pug', { library: { ...library, snippets: [] } });
	const list = document.querySelector('#snippets');
	list.innerHTML = library.snippets.map(snippet => render({ snippet, library })).join('');
	const retained = list.children[3];
	retained.focus();
	client.selectedSnippets.add('s3');
	const snippets = [{ id: 'new', revision: 1 }, { id: 's2', revision: 2 }, ...library.snippets.slice(3)];
	const fragments = snippets.map(snippet => ({ ...snippet, html: render({ library, snippet }) }));
	const query = t.mock.method(document, 'querySelector');
	await client.apply({ library: { ...library, revision: 2, snippets }, html: pug.renderFile('./views/ajax/library.pug', { library }), fragments });
	assert.equal(query.mock.calls.filter(call => call.arguments[0].startsWith('#snippets [data-snippet=')).length, 0);
	assert.deepEqual(Array.from(list.children, node => node.dataset.snippet), snippets.map(row => row.id));
	assert.equal(document.activeElement, retained);
	assert.equal(retained.querySelector('input').checked, true);
});

test('a slow conflict response cannot restore a control removed by unsharing', async t => {
	const { client, library, conflict, document } = await SyncFixture.create(t);
	document.querySelector('[data-conflict]').remove();
	const started = Promise.withResolvers();
	const pending = Promise.withResolvers();
	client.request = async path => {
		if (path.startsWith('sync?')) return { accessible: [library._id], libraries: [], conflicts: [conflict], cursor: 2 };
		started.resolve();
		return pending.promise;
	};
	const poll = client.poll();
	await started.promise;
	await client.apply({ access_removed: { id: library._id, revision: 2 } });
	pending.resolve(pug.renderFile('./views/ajax/conflict.pug', { conflict }));
	await poll;
	assert.equal(document.querySelector('[data-conflict]'), null);
});

test('changing a draft after losing a save response reuses the saved snippet and guards the next edit', async t => {
	const { client, window, library } = await SyncFixture.create(t);
	client.submitting = true;
	client.formOperation = window.crypto.randomUUID();
	const initial = client.formOperation;
	const saved = { id: 'entry', revision: 1, title: 'First', content: { type: 'plain_text', text: 'First' } };
	const requests = [];
	client.request = async (path, method, body) => {
		if (!body) {
			assert.equal(path, 'operations/' + initial);
			return { found: true, saved_revision: 1, library: { ...library, snippets: [saved] } };
		}
		requests.push(body);
		throw Error('Lost reply');
	};
	for (const title of ['First', 'Second', 'Second']) await assert.rejects(client.snippet('entry', { title }, library, null), /Lost reply/);
	assert.notEqual(requests[1].operation_id, initial);
	assert.equal(requests[1].changes[0].base_revision, 1);
	assert.equal(requests[1].changes[0].base.content.text, 'First');
	assert.deepEqual(requests[1], requests[2]);
});

test('a receipt lookup cannot silently rebase a draft on a different user’s later revision', async t => {
	const { client, window, library } = await SyncFixture.create(t);
	client.submitting = true;
	client.formOperation = window.crypto.randomUUID();
	let writes = 0;
	client.poll = async () => {};
	client.request = async (path, method, body) => {
		if (!body) return { found: true, saved_revision: 2, library: { ...library, snippets: [{ id: 'entry', revision: 3 }] } };
		writes++;
		throw Error('Lost reply');
	};
	await assert.rejects(client.snippet('entry', { title: 'First' }, library, null), /Lost reply/);
	await assert.rejects(client.snippet('entry', { title: 'Second' }, library, null), /previous save completed/);
	assert.equal(writes, 1);
});

test('a batch of shared library changes keeps the newest overrides with one collision scan', async t => {
	const { client, library } = await SyncFixture.create(t);
	const updates = [];
	for (let i = 0; i < 50; i++) {
		const id = String(i);
		const snippet = { id, revision: 1, trigger: 'original' };
		const current = { ...library, _id: id, shared: true, snippets: [{ ...snippet, personal: { snippet: id, revision: 2, trigger: 'mine' + i } }] };
		client.libraries.set(id, current);
		updates.push({ library: { ...current, revision: 2, snippets: [snippet] }, html: '<article data-id="' + id + '"></article>' });
	}
	const scan = t.mock.method(client, 'applyPersonal');
	client.request = async () => ({ updates, accessible: [...client.libraries.keys()], conflicts: [], cursor: 10, personal_abbreviations: [{ snippet: '0', revision: 3, trigger: 'mine2' }, { snippet: '1', revision: 1, trigger: 'older' }] });
	await client.poll();
	assert.equal(scan.mock.callCount(), 1);
	assert.equal(client.libraries.get('1').snippets[0].effective_trigger, 'mine1');
	assert.equal(client.libraries.get('0').snippets[0].abbreviation_collision, true);
	assert.equal(client.libraries.get('2').snippets[0].abbreviation_collision, true);
});

test('a newer personal edit follows its snippet across a delayed shared library move', async t => {
	const { client, library } = await SyncFixture.create(t);
	const snippet = { id: 'moved', revision: 1, trigger: 'original' };
	library.shared = true;
	library.snippets = [{ ...snippet }];
	const other = { ...library, _id: 'two', snippets: [] };
	client.libraries.set('two', other);
	const pending = Promise.withResolvers();
	client.request = () => pending.promise;
	const poll = client.poll();
	const mine = { snippet: 'moved', trigger: 'mine', revision: 2 };
	await client.apply({ personal_abbreviations: [mine], personal_sequence: 11 });
	const manifest = { accessible: ['one', 'two'], conflicts: [], cursor: 10, personal_abbreviations: [{ ...mine, trigger: 'old', revision: 1 }] };
	pending.resolve({ ...manifest, updates: [
		{ library: { ...library, revision: 2, snippets: [] }, html: '<article data-id="one"></article>' },
		{ library: { ...other, revision: 2, snippets: [snippet] }, html: '<article data-id="two"></article>' },
	] });
	await poll;
	assert.equal(snippet.effective_trigger, 'mine');
	client.request = async () => ({ ...manifest, cursor: 11, updates: [], personal_abbreviations: [mine] });
	await client.poll();
	assert.equal(snippet.effective_trigger, 'mine');
	assert.equal(client.personalSequence, 11);
});

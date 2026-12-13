import test from 'node:test';
import assert from 'node:assert/strict';
import pug from 'pug';
import { JSDOM } from 'jsdom';
import { BrowserSource } from './browser-source.js';

class Fixture {
	static async open(t, markup) {
		const dom = new JSDOM(markup, { runScripts: 'outside-only', url: 'https://tr.n.lan' });
		t.after(() => dom.window.close());
		const { document, Event } = dom.window;
		dom.window.eval((await BrowserSource.script()).replace('export { client };', 'window.testClient = client;'));
		const client = dom.window.testClient;
		const toasts = [];
		client.toast = (...args) => toasts.push(args);
		return { client, document, Event, toasts };
	}
}

test('group creation retains a failed request ID for an unchanged retry and replaces it after success or edits', async t => {
	const { client, document } = await Fixture.open(t, '<div id="groups"></div>' + pug.renderFile('./views/ajax/group-form.pug', { groupForm: null, team: { members: [] } }));
	const form = document.querySelector('#group-create-form');
	const ids = [];
	client.request = async (path, method, body) => {
		assert.equal(path, 'team/groups');
		assert.equal(method, 'POST');
		ids.push(body.operation_id);
		if (ids.length < 3) throw new Error('Connection lost');
		const id = ids.length === 3 ? 'saved' : 'another';
		return { group: { _id: id }, html: '<div data-group="' + id + '"></div>' };
	};
	const submit = () => client.onSubmit({ target: form, preventDefault() {} });
	form.elements.name.value = 'First draft';
	await submit();
	form.elements.name.value = 'Second draft';
	await submit();
	assert.notEqual(ids[0], ids[1]);
	await submit();
	assert.equal(ids[1], ids[2]);
	assert.match(ids[2], /^[a-f\d-]{36}$/);
	assert.ok(document.querySelector('[data-group="saved"]'));
	form.elements.name.value = 'Second draft';
	await submit();
	assert.notEqual(ids[2], ids[3]);
});

test('a pending group edit keeps its fields, cancel action and Settings dismissal protected', async t => {
	const markup = pug.renderFile('./views/ajax/group.pug', { group: { _id: 'group', name: 'Original', revision: 2, users: [] }, team: { members: [] }, ctx: { role: 'owner' } });
	const { client, document, Event } = await Fixture.open(t, '<div id="settings" class="modal show"><ul id="groups">' + markup + '</ul></div>');
	const form = document.querySelector('[data-group-form]');
	const close = () => document.querySelector('#settings').dispatchEvent(new Event('hide.bs.modal', { cancelable: true }));
	await client.onClick({ target: document.querySelector('[data-edit-group]') });
	form.elements.name.value = 'Edited';
	const response = Promise.withResolvers();
	let submits = 0;
	client.request = async (path, method, body) => {
		submits++;
		assert.equal(path, 'team/groups/group');
		assert.equal(method, 'PATCH');
		assert.equal(body.base_revision, 2);
		assert.equal(body.name, 'Edited');
		return response.promise;
	};
	const submit = () => client.onSubmit({ target: form, preventDefault() {} });
	const saving = submit();
	assert.equal(form.inert, true);
	assert.equal(form.querySelector('button[type=submit]').disabled, true);
	assert.equal(close(), false);
	await submit();
	await client.onClick({ target: form.querySelector('[data-cancel-group]') });
	assert.equal(submits, 1);
	assert.equal(form.elements.name.value, 'Edited');
	assert.equal(form.classList.contains('d-none'), false);
	response.reject(new Error('Offline'));
	await saving;
	assert.equal(form.inert, false);
	assert.equal(form.querySelector('button[type=submit]').disabled, false);
	assert.equal(close(), true);
	await client.onClick({ target: form.querySelector('[data-cancel-group]') });
	assert.equal(form.elements.name.value, 'Original');
	assert.equal(form.classList.contains('d-none'), true);
});

test('a delayed role fragment cannot put a removed team member back in the list', async t => {
	const { client, document } = await Fixture.open(t, '<ul id="members"><li data-member="person"><button data-role="person" data-next="admin"></button><button data-remove-member="person"></button></li><li data-member="other"></li></ul>');
	const stale = Promise.withResolvers();
	const started = Promise.withResolvers();
	client.confirm = async () => true;
	client.request = async (path, method, body) => {
		if (path === 'fragments/member/person') { started.resolve(); return stale.promise; }
		assert.equal(path, 'team/members/person');
		assert.equal(method, 'PATCH');
		return body.role ? { role: 'admin' } : { removed: { user: 'user', groups: [] } };
	};
	const other = document.querySelector('[data-member=other]');
	const appointing = client.onClick({ target: document.querySelector('[data-role]') });
	await started.promise;
	await client.onClick({ target: document.querySelector('[data-remove-member]') });
	stale.resolve('<li data-member="person">Stale admin</li>');
	await appointing;
	assert.equal(document.querySelector('[data-member=person]'), null);
	assert.equal(document.querySelector('[data-member=other]'), other);
});

test('a failed YAML file read leaves the typed import available for preview and save', async t => {
	const { client, document, Event, toasts } = await Fixture.open(t, '<form id="record-form"><input id="yaml-file" type="file"><textarea id="yaml" name="yaml">Typed YAML</textarea><button type="button" id="preview">Preview</button><div id="preview-result"></div><button type="submit">Save</button></form>');
	const input = document.querySelector('#yaml-file'), field = document.querySelector('#yaml'), preview = document.querySelector('#preview'), save = document.querySelector('[type=submit]');
	const source = Promise.withResolvers();
	Object.defineProperty(input, 'files', { value: [{ text: () => source.promise }] });
	input.dispatchEvent(new Event('change', { bubbles: true }));
	assert.equal(field.readOnly, true);
	assert.equal(preview.disabled, true);
	assert.equal(save.disabled, true);
	assert.equal(field.value, 'Typed YAML');
	source.reject(new Error('Cannot read file'));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(field.value, 'Typed YAML');
	assert.equal(field.readOnly, false);
	assert.equal(preview.disabled, false);
	assert.equal(save.disabled, false);
	assert.deepEqual(toasts, [['Cannot read file', 'error']]);
	client.request = async (path, method, body) => {
		assert.equal(path, 'import/preview');
		assert.equal(body.yaml, 'Typed YAML');
		return { matches: [{}] };
	};
	await client.onClick({ target: preview });
	assert.equal(document.querySelector('#preview-result').textContent, 'Valid: 1 snippets');
});

for (const action of ['restore', 'empty']) test(`Trash ${action} clears committed rows even when the refresh fails and preserves newer revisions`, async t => {
	const { client, document, toasts } = await Fixture.open(t, '<div id="trash"><div id="trash-items"></div><div id="trash-empty"></div><button id="empty-trash"></button></div>');
	const one = { type: 'snippet', id: 'one', library: 'library', revision: 2, can_purge: true, can_restore: true };
	const two = { ...one, id: 'two' };
	const newer = { ...one, revision: 4 };
	const retained = { ...one, id: 'retained', can_purge: false };
	const result = items => ({ items, html: pug.renderFile('./views/ajax/trash.pug', { items }) });
	const load = items => { client.request = async () => result(items); return client.loadTrash(); };
	await load([one, two, retained]);
	const stale = Promise.withResolvers(), committed = Promise.withResolvers(), refresh = Promise.withResolvers();
	client.request = () => stale.promise;
	const startedBeforeWrite = client.loadTrash();
	client.confirm = async () => true;
	let reviewed;
	const target = action === 'restore' ? document.querySelector('[data-trash-id=snippet-one] button') : document.querySelector('#empty-trash');
	client.request = (path, method, body) => {
		assert.equal(path, action === 'restore' ? 'trash/action' : 'trash/empty');
		reviewed = body.target ? [body.target] : body.targets;
		return committed.promise;
	};
	const saving = client.onClick({ target });
	await new Promise(resolve => setImmediate(resolve));
	await load(action === 'restore' ? [one, two, retained] : [newer, two, retained]);
	const unaffected = document.querySelector('[data-trash-id=snippet-retained]');
	client.request = () => refresh.promise;
	committed.resolve({ affected: reviewed });
	await new Promise(resolve => setImmediate(resolve));
	const success = action === 'restore' ? 'Restored' : 'Trash emptied';
	assert.deepEqual(toasts, [[success]]);
	if (action === 'restore') {
		assert.equal(document.querySelector('[data-trash-id=snippet-one]'), null);
		assert.ok(document.querySelector('[data-trash-id=snippet-two]'));
	} else {
		assert.equal(JSON.parse(document.querySelector('[data-trash-id=snippet-one]').dataset.target).revision, 4);
		assert.equal(document.querySelector('[data-trash-id=snippet-two]'), null);
	}
	assert.equal(document.querySelector('#empty-trash').textContent, 'Empty Trash (1)');
	assert.equal(document.querySelector('[data-trash-id=snippet-retained]'), unaffected);
	stale.resolve(result([one, two, retained]));
	refresh.reject(new Error('Offline'));
	await Promise.all([startedBeforeWrite, saving]);
	assert.deepEqual(toasts, [[success], ['Could not refresh Trash.', 'warning']]);
	assert.equal(document.querySelector('#empty-trash').textContent, 'Empty Trash (1)');
	assert.equal(document.querySelector('[data-trash-id=snippet-retained]'), unaffected);
});

test('a delayed group save cannot restore a removed option or roll back its revision', async t => {
	const group = { _id: 'group', name: 'Sales', revision: 2, users: ['user', 'other'] };
	const render = () => pug.renderFile('./views/ajax/group.pug', { group, team: { members: group.users.map(user => ({ user, profile: { email: user + '@example.test' } })) }, ctx: { role: 'owner' } });
	const { client, document } = await Fixture.open(t, '<ul id="groups">' + render() + '</ul><div data-member="other"><button data-remove-member="other"></button></div><div data-member="member"><button data-remove-member="member"></button></div>');
	const pending = Promise.withResolvers();
	client.confirm = async () => true;
	client.refreshBilling = async () => {};
	client.request = async path => path === 'team/groups/group' ? pending.promise : path === 'team/members/other' ? { removed: { user: 'other', groups: [{ id: 'group', revision: 5 }] } } : { removed: { user: 'user', groups: [{ id: 'group', revision: 4 }] } };
	const save = client.onSubmit({ target: document.querySelector('[data-group-form]'), preventDefault() {} });
	await client.onClick({ target: document.querySelector('[data-remove-member=other]') });
	await client.onClick({ target: document.querySelector('[data-remove-member]') });
	group.revision = 3;
	pending.resolve({ group, html: render() });
	await save;
	assert.equal(document.querySelector('[data-group]').dataset.revision, '5');
	assert.equal(document.querySelector('option[value=user], option[value=other]'), null);
});

test('a late library deletion applies once and leaves a replacement editor open', async t => {
	const { client, document } = await Fixture.open(t, '<div id="form-modal"><button data-delete-library="one" data-revision="3"></button></div>');
	const target = document.querySelector('button');
	const pending = Promise.withResolvers();
	const started = Promise.withResolvers();
	const applied = [];
	client.confirm = async () => true;
	client.request = () => { started.resolve(); return pending.promise; };
	client.apply = async result => applied.push(result);
	document.defaultView.bootstrap = { Modal: { getInstance: () => ({ hide: () => assert.fail('closed another form') }) } };
	client.formVersion = 1;
	const deletion = client.onClick({ target });
	await started.promise;
	assert.equal(target.disabled, true);
	client.formVersion++;
	target.replaceWith(document.createElement('textarea'));
	pending.resolve({ library: { _id: 'one', deleted: true } });
	await deletion;
	assert.equal(applied.length, 1);
	assert.equal(applied[0].library.deleted, true);
});

test('a delayed group save keeps a teammate added during the request', async t => {
	const group = { _id: 'group', name: 'Sales', revision: 2, users: [] };
	const markup = pug.renderFile('./views/ajax/group.pug', { group, team: { members: [] }, ctx: { role: 'owner' } });
	const { client, document } = await Fixture.open(t, '<ul id="groups">' + markup + '</ul><div id="members"></div>');
	const form = document.createElement('form');
	form.id = 'team-member-form';
	document.body.append(form);
	const pending = Promise.withResolvers();
	client.refreshBilling = async () => {};
	client.rotateTeamPassword = () => {};
	client.request = async path => path === 'team/groups/group' ? pending.promise : { member: { _id: 'new' }, html: '<div data-member="new"></div>', option_html: '<option value="user">New</option>' };
	const save = client.onSubmit({ target: document.querySelector('[data-group-form]'), preventDefault() {} });
	await client.onSubmit({ target: form, preventDefault() {} });
	assert.ok(document.querySelector('option[value="user"]'));
	pending.resolve({ group, html: markup });
	await save;
	assert.equal(document.querySelectorAll('option[value="user"]').length, 1);
});

test('a replay of a subsequently deleted group removes only its own row', async t => {
	const group = { _id: 'group', name: 'Sales', revision: 2, users: [] };
	const markup = pug.renderFile('./views/ajax/group.pug', { group, team: { members: [] }, ctx: { role: 'owner' } });
	const { client, document, toasts } = await Fixture.open(t, '<ul id="groups">' + markup + '<li data-group="other"></li></ul>');
	client.request = async () => ({ deleted: 'group' });
	await client.onSubmit({ target: document.querySelector('[data-group-form]'), preventDefault() {} });
	assert.equal(document.querySelector('[data-group="group"]'), null);
	assert.ok(document.querySelector('[data-group="other"]'));
	assert.equal(toasts[0][1], 'warning');
});

test('the first poll uses the cursor from the rendered workspace and still requests changes', async t => {
	const { client } = await Fixture.open(t, '<div id="workspace" data-cursor="45"></div>');
	const paths = [];
	client.request = async path => { paths.push(path); return { updates: [], conflicts: [], accessible: [], cursor: 46 }; };
	await client.poll();
	assert.deepEqual(paths, ['sync?cursor=45']);
	assert.equal(client.cursor, 46);
});

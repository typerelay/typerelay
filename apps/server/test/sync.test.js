import { TestDatabase } from './database.js';
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mongoose, User, Account, Member, Library, Group, Device, Conflict, Snippet, SnippetAsset, MigrationBackup, Change, Operation, Integration, IntegrationToken } from '../model/index.js';
import { Support, Yaml } from '../services/support.js';
import { Libraries } from '../services/libraries.js';
import { Assets } from '../services/assets.js';
import { RichText } from '../services/rich_text.js';
import { Auth } from '../services/auth.js';
import { StorageMigration } from '../services/storage_migration.js';
import { Team } from '../services/team.js';
import { KeyboardMaestroFixture as KM } from './fixtures/keyboardmaestro.js';

class Fixture {
	static owner; static member; static admin; static outsider; static account;
	static async user(role, account) {
		const user = await User.create({ email: randomUUID() + '@example.test', name: role });
		await Member.create({ account, user: user._id, role });
		return Support.context(String(user._id), String(account));
	}
	static async create(ctx, yaml = 'matches:\n- trigger: hello\n  replace: Hello\n- trigger: bye\n  replace: Bye\n') {
		return Libraries.mutate(ctx, randomUUID(), { yaml }, async (fresh, session) => ({ library: await Libraries.create(fresh, { name: 'Test', yaml }, session) }));
	}
	static async settings(ctx, library, extra) {
		const body = { base_revision: library.revision, name: library.name, shared: true, editable: true, members: [], groups: [], ...extra };
		return Libraries.mutate(ctx, randomUUID(), body, (fresh, session) => Libraries.settings(fresh, library._id, body, session));
	}
	static async upload(ctx, library, changes, op = randomUUID()) {
		const body = { base_revision: library.revision, changes };
		return Libraries.mutate(ctx, op, body, (fresh, session) => Libraries.upload(fresh, library._id, body, session));
	}
	static change(snippet, replace) { return { id: snippet.id, base_revision: snippet.revision, base: snippet, value: replace === null ? null : { trigger: snippet.trigger, replace } }; }
}
// Concurrent runs must never drop another run’s sync fixtures.
const database = 'typerelay_sync_' + randomUUID().replaceAll('-', '') + '_test';
before(async () => {
	await mongoose.connect(TestDatabase.uri(process.env.MONGO_URI, database, { majority: true }));
	await TestDatabase.drop(mongoose.connection, database);
	await Promise.all(Object.values(mongoose.models).map(model => model.init()));
	const account = await Account.create({ name: 'One' });
	Fixture.account = account._id;
	Fixture.owner = await Fixture.user('owner', account._id);
	Fixture.admin = await Fixture.user('admin', account._id);
	Fixture.member = await Fixture.user('member', account._id);
	Fixture.outsider = await Fixture.user('owner', (await Account.create({ name: 'Two' }))._id);
});
after(async () => { await TestDatabase.drop(mongoose.connection, database); await mongoose.disconnect(); });

test('v2 receipts bind the request to its route and target, including body-only legacy retries', async () => {
	const ctx = Fixture.owner;
	const id = new mongoose.Types.ObjectId().toString();
	const other = new mongoose.Types.ObjectId().toString();
	const req = { ctx, method: 'PATCH', route: { path: '/api/v2/team/members/:id' }, params: { id }, body: { operation_id: randomUUID(), role: 'member' } };
	const stored = { member: id, role: 'member' };
	const duplicate = () => assert.fail('retried the action');
	for (const legacy of [false, true]) {
		req.body.operation_id = randomUUID();
		if (legacy) await Libraries.mutate(ctx, req.body.operation_id, req.body, () => stored);
		else await Libraries.mutateV2(req, () => stored);
		await assert.rejects(Libraries.mutateV2({ ...req, params: { id: other } }, duplicate), { status: 409 });
		await assert.rejects(Libraries.mutateV2({ ...req, route: { path: '/api/v2/team/groups/:id' } }, duplicate), { status: 409 });
		await assert.rejects(Libraries.mutateV2({ ...req, body: { ...req.body, role: 'admin' } }, duplicate), { status: 409 });
		assert.deepEqual(await Libraries.mutateV2(req, duplicate), stored);
		assert.deepEqual(await Libraries.mutateV2(req, duplicate), stored);
		await assert.rejects(Libraries.mutateV2({ ...req, method: 'POST' }, duplicate), { status: 409 });
	}
});

test('legacy v2 receipts never treat library settings as creation or guess an import format or group route', () => {
	const id = new mongoose.Types.ObjectId().toString();
	const settings = { name: 'Team', base_revision: 2, shared: false, editable: false, members: [], groups: [] };
	const matches = (route, body, result) => Libraries.legacyReceipt({ route: '/api/v2/' + route, params: { id } }, body, { fingerprint: Support.hash(JSON.stringify(body)), result });
	assert.equal(matches('libraries', settings, { library_id: id }), false);
	assert.equal(matches('libraries/:id', settings, { library_id: id }), true);
	assert.equal(matches('libraries/:id', { name: 'Team' }, { library_id: id }), false);
	assert.equal(matches('trash/action', { deleted: true, base_revision: 2 }, { library_id: id, affected: [{ id }] }), false);
	assert.equal(matches('import/:format', {}, { import_summary: {} }), false);
	assert.equal(matches('team/groups', {}, { group: { _id: id } }), false);
	assert.equal(matches('team/groups/:id', {}, { group: { _id: id } }), false);
});

test('editing legacy snippets updates sort order while unchanged saves and retries preserve timestamps', async () => {
	let { library } = await Fixture.create(Fixture.owner);
	await Snippet.updateMany({ library: library._id }, { $unset: { createdAt: 1, updatedAt: 1 } }, { timestamps: false });
	library = Libraries.view(Fixture.owner, await Libraries.get(Fixture.owner, library._id));
	const edited = library.snippets[1];
	const sibling = library.snippets[0];
	const operation = randomUUID();
	const changes = [Fixture.change(edited, 'Updated expansion')];
	const result = await Fixture.upload(Fixture.owner, library, changes, operation);
	assert.equal(result.library.snippets[0].id, edited.id);
	assert.equal(result.library.snippets[0].revision, edited.revision + 1);
	assert.ok(result.library.snippets[0].updatedAt instanceof Date);
	const stored = await Snippet.findOne({ id: edited.id }).lean();
	assert.equal(stored.content.text, 'Updated expansion');
	assert.equal(+stored.updatedAt, +result.library.snippets[0].updatedAt);
	assert.equal((await Snippet.findOne({ id: sibling.id }).lean()).updatedAt, undefined);
	const retry = await Fixture.upload(Fixture.owner, library, changes, operation);
	assert.equal(+retry.library.snippets[0].updatedAt, +stored.updatedAt);
	const saved = result.library.snippets.find(snippet => snippet.id === sibling.id);
	const untouched = await Fixture.upload(Fixture.owner, result.library, [Fixture.change(saved, saved.replace)]);
	assert.equal(untouched.library.snippets[0].id, edited.id, 'Background sync of identical content must not reorder');
	const unchanged = untouched.library.snippets.find(snippet => snippet.id === sibling.id);
	assert.equal(unchanged.revision, sibling.revision);
	assert.equal(unchanged.updatedAt, undefined);
	const editedAgain = untouched.library.snippets.find(snippet => snippet.id === edited.id);
	const same = await Fixture.upload(Fixture.owner, untouched.library, [Fixture.change(editedAgain, editedAgain.replace)]);
	assert.equal(same.library.snippets[0].revision, stored.revision);
	assert.equal(+same.library.snippets[0].updatedAt, +stored.updatedAt);

});

test('private libraries remain hidden from admins and other accounts', async () => {
	const { library } = await Fixture.create(Fixture.member);
	assert.equal((await Libraries.get(Fixture.member, library._id)).name, 'Test');
	await assert.rejects(Libraries.get(Fixture.admin, library._id), /not found/);
	await assert.rejects(Libraries.get(Fixture.owner, library._id), /not found/);
	await assert.rejects(Libraries.get(Fixture.outsider, library._id), /not found/);
});
test('sharing, groups, creator and admin permissions', async () => {
	let { library } = await Fixture.create(Fixture.member);
	({ library } = await Fixture.settings(Fixture.member, library, { editable: false }));
	assert.equal(Support.access(Fixture.admin, library).edit, true);
	assert.equal(Support.access(Fixture.member, library).edit, true);
	const another = await Fixture.user('member', Fixture.account);
	const group = await Group.create({ account: Fixture.account, name: 'Sales', users: [another.user] });
	({ library } = await Fixture.settings(Fixture.member, library, { groups: [String(group._id)], editable: false }));
	const assigned = await Support.context(another.user, another.account);
	assert.equal(Support.access(assigned, library).read, true);
	assert.equal(Support.access(assigned, library).edit, false);
	await assert.rejects(Fixture.upload(assigned, library, []), /read-only/);
	await assert.rejects(Fixture.settings(assigned, library, {}), /Only creator/);
	const revised = await Group.findByIdAndUpdate(group._id, { $set: { users: [] }, $inc: { revision: 1 } }, { new: true }).lean();
	await assert.rejects(Libraries.get(await Support.context(another.user, another.account), library._id), /not found/);
	const removed = { deleted: true, base_revision: revised.revision };
	await Libraries.mutate(Fixture.owner, randomUUID(), removed, (ctx, session) => Team.group(ctx, String(group._id), removed, session));
	const fresh = Libraries.view(Fixture.member, await Libraries.get(Fixture.member, library._id));
	assert.deepEqual(fresh.groups, []);
	assert.equal(fresh.revision, library.revision + 1);
	({ library } = await Fixture.settings(Fixture.member, fresh, { name: 'Renamed', groups: fresh.groups }));
	assert.equal(library.name, 'Renamed');
	({ library } = await Fixture.settings(Fixture.member, library, { shared: false }));
	await assert.rejects(Libraries.get(Fixture.admin, library._id), /not found/);
});
test('YAML managed export, multiline, deletion, invalid imports and duplicates', async () => {
	const yaml = '# title\nmatches:\n- trigger: hello # trigger\n  replace: Hello\n# keep this\n- trigger: bye\n  replace: |+\n    Bye\n\n';
	const changed = await Yaml.run(yaml, [{ index: 0, entry: { trigger: 'hello', replace: 'First\nSecond\n\n' } }]);
	assert.ok(changed.yaml.startsWith('# Generated by TypeRelay.'));
	assert.equal(changed.matches[0].replace, 'First\nSecond\n\n');
	const removed = await Yaml.run(changed.yaml, [{ index: 0, entry: null }]);
	assert.equal(removed.matches.length, 1);
	assert.equal(removed.matches[0].trigger, 'bye');
	const empty = await Yaml.run(removed.yaml, [{ index: 0, entry: null }]);
	assert.deepEqual(empty.matches, []);
	await assert.rejects(Yaml.run('bad: ['), /error|YAML/);
	await assert.rejects(Yaml.run('matches: [{trigger: a, replace: x}, {trigger: a, replace: y}]'), /[Dd]uplicate/);
	await assert.rejects(Yaml.run('matches: [{trigger: ",a", replace: x}]'), /trigger|abbreviation/i);
});
test('two device independent edits merge and retry is idempotent', async () => {
	const { library } = await Fixture.create(Fixture.owner);
	assert.equal(+library.snippets[0].updatedAt, +library.snippets[1].updatedAt);
	const op = randomUUID();
	const first = await Fixture.upload(Fixture.owner, library, [Fixture.change(library.snippets[0], 'First edit')], op);
	const retry = await Fixture.upload(Fixture.owner, library, [Fixture.change(library.snippets[0], 'First edit')], op);
	assert.equal(first.library.revision, retry.library.revision);
	await assert.rejects(Fixture.upload(Fixture.owner, library, [Fixture.change(library.snippets[0], 'Changed retry')], op), /Operation ID/);
	const second = await Fixture.upload(Fixture.owner, library, [Fixture.change(library.snippets[1], 'Second edit')]);
	assert.deepEqual(second.conflicts, []);
	assert.deepEqual(second.library.snippets.map(snippet => snippet.replace), ['Second edit', 'First edit']);
});
test('same snippet and edit/delete retain conflict; explicit resolution', async () => {
	const { library } = await Fixture.create(Fixture.owner);
	await Fixture.upload(Fixture.owner, library, [Fixture.change(library.snippets[0], 'Server')]);
	const result = await Fixture.upload(Fixture.owner, library, [Fixture.change(library.snippets[0], null)]);
	assert.equal(result.conflicts.length, 1);
	const conflict = await Conflict.findById(result.conflicts[0]).lean();
	assert.equal(conflict.local, null);
	assert.equal(conflict.server.replace, 'Server');
	const body = { choice: 'local', base_revision: result.library.revision };
	const resolved = await Libraries.mutate(Fixture.owner, randomUUID(), body, (ctx, session) => Libraries.resolve(ctx, String(conflict._id), body, session));
	assert.equal(resolved.library.snippets.length, 1);
	assert.equal(await Conflict.findById(conflict._id).lean(), null);
});
test('conflict resolution restores the chosen trigger even after the old trigger is reused', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Restore choices' }))._id);
	let { library } = await Fixture.create(ctx);
	const original = library.snippets[0];
	({ library } = await Fixture.upload(ctx, library, [Fixture.change(original, null)]));
	const trashed = library.records.find(entry => entry.id === original.id);
	const draft = { ...Fixture.change(original, 'Offline edit'), value: { trigger: 'renamed', replace: 'Offline edit' } };
	const { conflicts } = await Fixture.upload(ctx, library, [draft]);
	const replacement = randomUUID();
	({ library } = await Fixture.upload(ctx, library, [{ id: replacement, base_revision: null, value: { trigger: original.trigger, replace: 'New snippet' } }]));
	const resolve = body => Libraries.mutate(ctx, randomUUID(), body, (actor, session) => Libraries.resolve(actor, conflicts[0], body, session));
	await assert.rejects(resolve({ choice: 'local', base_library: 'previous-library', base_revision: library.revision }), /Library changed/);
	await assert.rejects(resolve({ choice: 'merged', base_revision: library.revision, value: { trigger: original.trigger, replace: 'Colliding choice' } }), /duplicate/i);
	assert.ok(await Conflict.exists({ _id: conflicts[0] }));
	assert.equal((await Snippet.findOne({ account: ctx.account, id: original.id }).lean()).state, 'trashed');
	const result = await resolve({ choice: 'local', base_revision: library.revision });
	assert.equal(result.library.revision, library.revision + 1);
	assert.equal(result.library.snippets.find(entry => entry.id === replacement).trigger, original.trigger);
	const restored = result.library.snippets.find(entry => entry.id === original.id);
	assert.equal(restored.trigger, 'renamed');
	assert.equal(restored.replace, 'Offline edit');
	assert.equal(restored.revision, trashed.revision + 1);
	assert.equal(await Conflict.exists({ _id: conflicts[0] }), null);
});
test('cursor access manifest reflects revocation and library deletion', async () => {
	let { library } = await Fixture.create(Fixture.owner);
	({ library } = await Fixture.settings(Fixture.owner, library, { members: [Fixture.member.user] }));
	const first = await Libraries.download(Fixture.member, 0);
	assert.ok(first.accessible.includes(library._id));
	({ library } = await Fixture.settings(Fixture.owner, library, { shared: false }));
	const next = await Libraries.download(Fixture.member, first.cursor);
	assert.ok(!next.accessible.includes(library._id));
	({ library } = await Fixture.settings(Fixture.owner, library, { deleted: true }));
	assert.equal(library.deleted, true);
	assert.equal((await Libraries.download(Fixture.owner, 0)).libraries.find(row => row._id === library._id).state, 'trashed');
});
test('PKCE account binding, one-time code, rotating token, device revoke', async () => {
	const verifier = Support.token();
	const challenge = createHash('sha256').update(verifier).digest('base64url');
	const body = { account: Fixture.owner.account, redirect_uri: 'http://127.0.0.1:43000/callback', client_id: 'typerelay-desktop', code_challenge_method: 'S256', code_challenge: challenge, state: Support.token(), client_type: 'desktop', os: 'macos' };
	await assert.rejects(Auth.authorize(Fixture.member.user, { ...body, account: Fixture.outsider.account }), /denied/);
	const redirect = new URL(await Auth.authorize(Fixture.owner.user, body));
	const exchange = { grant_type: 'authorization_code', code: redirect.searchParams.get('code'), client_id: body.client_id, redirect_uri: body.redirect_uri, code_verifier: verifier };
	await assert.rejects(Auth.exchange({ ...exchange, code_verifier: Support.token() }), /Invalid authorization/);
	const tokens = await Auth.exchange(exchange);
	assert.equal(tokens.user, Fixture.owner.user);
	const connected = await Device.findById(tokens.device).lean();
	assert.equal(connected.client_type, 'desktop'); assert.equal(connected.os, 'macos'); assert.ok(connected.createdAt); assert.ok(connected.last_active);
	await Device.updateOne({ _id: tokens.device }, { $set: { last_active: new Date(0) } });
	assert.equal((await Auth.bearer(tokens.access_token)).account, Fixture.owner.account);
	assert.ok((await Device.findById(tokens.device).lean()).last_active > new Date(0));
	await assert.rejects(Auth.exchange(exchange), /Invalid authorization/);
	const rotated = await Auth.exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
	assert.equal(rotated.user, Fixture.owner.user);
	await assert.rejects(Auth.exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }), /Invalid refresh/);
	await Device.updateOne({ _id: tokens.device }, { $set: { revoked: true } });
	await assert.rejects(Auth.bearer(rotated.access_token), /revoked/);
});
test('device enrollment accepts supported metadata and legacy clients without guessing', async () => {
	for (const metadata of [{}, { client_type: 'cli', os: 'linux' }, { client_type: 'desktop', os: 'windows' }]) {
		const verifier = Support.token();
		const body = { account: Fixture.owner.account, redirect_uri: 'typerelay://oauth/callback', client_id: 'typerelay-desktop', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: Support.token(), ...metadata };
		await assert.rejects(Auth.authorize(Fixture.owner.user, { ...body, client_type: 'fake' }), /Invalid client type/);
		await assert.rejects(Auth.authorize(Fixture.owner.user, { ...body, os: '<script>' }), /Invalid operating system/);
		const url = new URL(await Auth.authorize(Fixture.owner.user, body));
		const tokens = await Auth.exchange({ grant_type: 'authorization_code', code: url.searchParams.get('code'), client_id: body.client_id, redirect_uri: body.redirect_uri, code_verifier: verifier });
		const device = await Device.findById(tokens.device).lean();
		assert.equal(device.client_type, metadata.client_type); assert.equal(device.os, metadata.os);
		await Device.updateOne({ _id: device._id }, { $set: { access_expires: new Date(0), last_active: new Date(0) } });
		await assert.rejects(Auth.bearer(tokens.access_token), /expired/);
		assert.equal(+(await Device.findById(device._id).lean()).last_active, 0);
		await Auth.exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
		assert.ok(+(await Device.findById(device._id).lean()).last_active > 0);
	}
});
test('desktop PKCE accepts only the registered app callback', () => {
	assert.equal(Auth.redirect('typerelay://oauth/callback'), 'typerelay://oauth/callback');
	assert.throws(() => Auth.redirect('typerelay://other/callback'), /Invalid desktop callback/);
});
test('membership administration cannot escalate admin to owner or touch owner', async () => {
	const owner = await Member.findOne({ user: Fixture.owner.user, account: Fixture.account }).lean();
	await assert.rejects(Libraries.mutate(Fixture.admin, randomUUID(), {}, (ctx, session) => Team.member(ctx, String(owner._id), {}, session)), /Cannot change/);
});

test('removing a member revokes their integration grants and invite acceptance rejects a missing token', async () => {
	const removed = await Fixture.user('member', Fixture.account);
	const [pat, oauth] = await Integration.create([{ account: Fixture.account, user: removed.user, kind: 'pat', hash: randomUUID() }, { account: Fixture.account, user: removed.user, kind: 'oauth', refresh: randomUUID() }]);
	await IntegrationToken.create({ grant: oauth._id, hash: randomUUID() });
	const member = await Member.findOne({ user: removed.user, account: Fixture.account }).lean();
	const legacy = await Group.create({ account: Fixture.account, name: 'Legacy group', users: [removed.user] });
	await Group.updateOne({ _id: legacy._id }, { $unset: { revision: 1 } });
	const reviewed = (await Team.list(Fixture.owner)).groups.find(group => String(group._id) === String(legacy._id));
	assert.equal(reviewed.revision, 0);
	const result = await Libraries.mutate(Fixture.owner, randomUUID(), {}, (ctx, session) => Team.member(ctx, String(member._id), {}, session));
	assert.deepEqual(result.removed.groups.map(group => [String(group.id), group.revision]), [[String(legacy._id), 1]]);
	await assert.rejects(Libraries.mutate(Fixture.owner, randomUUID(), {}, (ctx, session) => Team.group(ctx, String(legacy._id), { base_revision: reviewed.revision, deleted: true }, session)), { status: 409 });
	const retained = await Group.findById(legacy._id).lean();
	assert.equal(retained.revision, 1);
	assert.deepEqual(retained.users, []);
	assert.deepEqual((await Integration.find({ _id: { $in: [pat._id, oauth._id] } }).lean()).map(grant => grant.revoked), [true, true]);
	assert.equal(await IntegrationToken.countDocuments({ grant: oauth._id }), 0);
	await assert.rejects(mongoose.connection.transaction(session => Team.accept({ user: removed.user }, undefined, session)), error => error.status === 400);
});

test('removing and re-adding a member does not restore their direct library shares', async () => {
	const removed = await Fixture.user('member', Fixture.account);
	const { library } = await Fixture.create(Fixture.owner);
	await Fixture.settings(Fixture.owner, library, { members: [removed.user, Fixture.member.user] });
	const before = await Library.findById(library._id).lean();
	assert.ok(Support.access(removed, before).edit);
	const member = await Member.findOne({ user: removed.user, account: Fixture.account }).lean();
	await Libraries.mutate(Fixture.owner, randomUUID(), {}, (ctx, session) => Team.member(ctx, String(member._id), {}, session));
	await Member.create({ account: Fixture.account, user: removed.user, role: 'member' });
	const rejoined = await Support.context(String(removed.user), String(Fixture.account));
	const after = await Library.findById(library._id).lean();
	assert.equal(after.revision, before.revision + 1);
	assert.deepEqual(Support.access(rejoined, after), { read: false, edit: false, manage: false });
	assert.ok(Support.access(Fixture.member, after).edit);
	assert.ok(Support.access(Fixture.owner, after).manage);
});

test('Trash restores IDs, keeps independent snippet trash, and removes canonical YAML storage', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Trash isolated' }))._id);
	let { library } = await Fixture.create(ctx);
	const first = library.snippets[0];
	let result = await Fixture.upload(ctx, library, [Fixture.change(first, null)]);
	library = result.library;
	const individual = (await Libraries.trash(ctx))[0];
	const body = { target: { type: 'library', library: library._id, id: library._id, revision: library.revision }, action: 'trash' };
	result = await Libraries.mutate(ctx, randomUUID(), body, (fresh, session) => Libraries.trashAction(fresh, body.target, body.action, session));
	assert.equal((await Libraries.list(ctx)).length, 0);
	assert.equal((await Libraries.trash(ctx)).length, 1);
	const parent = (await Libraries.trash(ctx))[0];
	result = await Libraries.mutate(ctx, randomUUID(), { target: parent }, (fresh, session) => Libraries.trashAction(fresh, parent, 'restore', session));
	assert.equal(result.library.snippets.length, 1);
	assert.equal((await Libraries.trash(ctx))[0].id, individual.id);
	const restored = await Libraries.mutate(ctx, randomUUID(), { target: individual }, (fresh, session) => Libraries.trashAction(fresh, individual, 'restore', session));
	assert.equal(restored.library.snippets[0].id, first.id);
	const raw = await Library.collection.findOne({ _id: new mongoose.Types.ObjectId(library._id) });
	assert.equal(raw.yaml, undefined);
	assert.equal(raw.snippets, undefined);
	assert.equal(await Snippet.countDocuments({ library: library._id }), 2);
	const current = await Libraries.get(ctx, library._id);
	const parentTarget = { type: 'library', id: library._id, library: library._id, revision: current.revision };
	await Libraries.mutate(ctx, randomUUID(), { parentTarget }, (fresh, session) => Libraries.trashAction(fresh, parentTarget, 'trash', session));
	const parentTrash = (await Libraries.trash(ctx))[0];
	await Libraries.mutate(ctx, randomUUID(), { parentTrash }, (fresh, session) => Libraries.empty(fresh, [parentTrash], session));
	const purged = await Library.findById(library._id).lean();
	assert.equal(purged.name, undefined);
	assert.deepEqual(purged.purge_readers.map(String), [ctx.user]);
	assert.equal((await Member.findOne({ account: ctx.account, user: ctx.user }).lean())?.role, 'owner');
	assert.ok((await Libraries.download(ctx, 0)).purged.includes(library._id));
	assert.ok((await Snippet.find({ library: library._id }).lean()).every(row => row.state === 'purged' && !row.content));

});
test('shared editors cannot purge, private Trash stays private, and stale purge cannot remove restored content', async () => {
	const account = await Account.create({ name: 'Trash permissions' });
	const owner = await Fixture.user('owner', account._id);
	const creator = await Fixture.user('member', account._id);
	let { library } = await Fixture.create(creator);
	({ library } = await Fixture.upload(creator, library, [Fixture.change(library.snippets[0], null)]));
	assert.equal((await Libraries.trash(owner)).length, 0);
	({ library } = await Fixture.settings(creator, library, { members: [owner.user], editable: true }));
	const editor = await Fixture.user('member', account._id);
	({ library } = await Fixture.settings(creator, library, { members: [editor.user], editable: true }));
	const target = (await Libraries.trash(editor))[0];
	assert.equal(target.can_purge, false);
	await assert.rejects(Libraries.mutate(editor, randomUUID(), { target }, (ctx, session) => Libraries.trashAction(ctx, target, 'purge', session)), /Not permitted/);
	await Libraries.mutate(editor, randomUUID(), { target }, (ctx, session) => Libraries.trashAction(ctx, target, 'restore', session));
	await assert.rejects(Libraries.mutate(creator, randomUUID(), { target }, (ctx, session) => Libraries.empty(ctx, [target], session)), /changed/);
	assert.equal((await Libraries.get(creator, library._id)).snippets.length, 2);
});
test('snippet and library restore tolerate unrelated existing abbreviation collisions', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Restore isolated' }))._id);
	const first = await Fixture.create(ctx, 'matches: [{trigger: same, replace: First}]');
	const second = await Fixture.create(ctx, 'matches: [{trigger: same, replace: Second}]');
	let { library } = await Fixture.create(ctx, 'matches: [{trigger: unique, replace: Unique}, {trigger: other, replace: Other}]');
	const snippet = library.snippets[0];
	({ library } = await Fixture.upload(ctx, library, [Fixture.change(snippet, null)]));
	const target = (await Libraries.trash(ctx)).find(row => row.id === snippet.id);
	const operation = randomUUID();
	const restore = () => Libraries.mutate(ctx, operation, { target }, (fresh, session) => Libraries.trashAction(fresh, target, 'restore', session));
	const restored = await restore(); assert.equal(restored.library.snippets.length, 2);
	const retry = await restore(); assert.equal(retry.library.revision, restored.library.revision); assert.deepEqual(retry.library.snippets.map(row => row.id), restored.library.snippets.map(row => row.id));
	const parent = { type: 'library', id: library._id, library: library._id, revision: restored.library.revision };
	await Libraries.mutate(ctx, randomUUID(), { parent }, (fresh, session) => Libraries.trashAction(fresh, parent, 'trash', session));
	let trashed = (await Libraries.trash(ctx)).find(row => row.id === library._id);
	({ library } = await Libraries.mutate(ctx, randomUUID(), { trashed }, (fresh, session) => Libraries.trashAction(fresh, trashed, 'restore', session)));
	assert.equal(library.snippets.length, 2);
	const active = { ...parent, revision: library.revision };
	await Libraries.mutate(ctx, randomUUID(), { active }, (fresh, session) => Libraries.trashAction(fresh, active, 'trash', session));
	trashed = (await Libraries.trash(ctx)).find(row => row.id === library._id);
	await Fixture.create(ctx, 'matches: [{trigger: unique, replace: Collision}]');
	const before = await Library.findById(library._id).lean();
	const records = await Snippet.find({ library: library._id }).sort({ id: 1 }).lean();
	const account = await Account.findById(ctx.account).lean(); const changes = await Change.countDocuments({ account: ctx.account }); const operations = await Operation.countDocuments({ account: ctx.account });
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), { trashed }, (fresh, session) => Libraries.trashAction(fresh, trashed, 'restore', session)), /[Dd]uplicate/);
	assert.deepEqual(await Library.findById(library._id).lean(), before);
	assert.deepEqual(await Snippet.find({ library: library._id }).sort({ id: 1 }).lean(), records);
	assert.equal((await Account.findById(ctx.account).lean()).sequence, account.sequence); assert.equal(await Change.countDocuments({ account: ctx.account }), changes); assert.equal(await Operation.countDocuments({ account: ctx.account }), operations);
	for (const original of [first.library, second.library]) assert.deepEqual((await Libraries.get(ctx, original._id)).snippets.map(row => row.replace), original.snippets.map(row => row.replace));
});
test('restore collisions roll back; expiry/purge erase content, conflicts and prevent resurrection', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Purge isolated' }))._id);
	let { library } = await Fixture.create(ctx);
	const original = library;
	({ library } = await Fixture.upload(ctx, library, [Fixture.change(library.snippets[0], null)]));
	const target = (await Libraries.trash(ctx))[0];
	const retainedSnippet = library.snippets[0];
	({ library } = await Fixture.upload(ctx, library, [Fixture.change(retainedSnippet, null)]));
	const retained = (await Libraries.trash(ctx)).find(row => row.id === retainedSnippet.id);
	const collision = await Fixture.create(ctx, 'matches: [{trigger: hello, replace: Collision}]');
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), { target }, (fresh, session) => Libraries.trashAction(fresh, target, 'restore', session)), /[Dd]uplicate/);
	assert.ok((await Libraries.trash(ctx)).some(row => row.id === target.id));
	await Conflict.create({ account: ctx.account, library: library._id, user: ctx.user, snippet: target.id, local: { replace: 'Old private content' } });
	await Snippet.updateOne({ library: library._id, id: target.id }, { $set: { expires_at: new Date(Date.now() - 1000) } });
	let { library: expiredLibrary } = await Fixture.create(ctx, 'matches: [{trigger: expired, replace: Expired}]');
	const expiredLibraryTarget = { type: 'library', id: expiredLibrary._id, library: expiredLibrary._id, revision: expiredLibrary.revision };
	({ library: expiredLibrary } = await Libraries.mutate(ctx, randomUUID(), { expiredLibraryTarget }, (fresh, session) => Libraries.trashAction(fresh, expiredLibraryTarget, 'trash', session)));
	await Library.updateOne({ _id: expiredLibrary._id }, { $set: { expires_at: new Date(Date.now() - 1000) } });
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), { target }, (fresh, session) => Libraries.trashAction(fresh, target, 'restore', session)), /expired/);
	const summary = await Libraries.cleanup();
	assert.deepEqual(summary, { libraries: 1, snippets: 1, failed: 0 });
	const purged = await Snippet.findOne({ library: library._id, id: target.id }).lean();
	assert.equal(purged.state, 'purged');
	assert.equal(purged.content, undefined);
	assert.equal(purged.trigger, undefined);
	assert.equal((await Snippet.findOne({ library: library._id, id: retained.id }).lean()).state, 'trashed');
	assert.equal((await Library.findById(expiredLibrary._id).lean()).state, 'purged');
	assert.ok((await Snippet.find({ library: expiredLibrary._id }).lean()).every(row => row.state === 'purged' && !row.content));
	assert.equal(await Conflict.countDocuments({ library: library._id, snippet: target.id }), 0);
	const tombstones = await Libraries.download(ctx, 0);
	assert.ok(tombstones.tombstones.some(row => row.id === target.id));
	assert.ok(tombstones.purged.includes(expiredLibrary._id));
	await assert.rejects(Fixture.upload(ctx, original, [Fixture.change(original.snippets[0], 'Resurrect')]), /permanently purged/);
	assert.ok((await Libraries.get(ctx, collision.library._id)).snippets.length);
});
test('legacy server migration is repeatable, preserves IDs and starts deleted-library retention safely', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Legacy migration' }))._id);
	const id = new mongoose.Types.ObjectId();
	const snippet = randomUUID();
	await Library.collection.insertOne({ _id: id, account: new mongoose.Types.ObjectId(ctx.account), creator: new mongoose.Types.ObjectId(ctx.user), name: 'Legacy', shared: false, editable: false, members: [], groups: [], revision: 4, deleted: true, yaml: 'matches: [{trigger: old, replace: Original}]', snippets: [{ id: snippet, trigger: 'old', replace: 'Original', revision: 3 }] });
	await StorageMigration.run();
	await StorageMigration.run();
	const library = await Library.findById(id).lean();
	assert.equal(library.state, 'trashed');
	assert.ok(library.expires_at > new Date(Date.now() + 29 * 86400000));
	assert.equal((await Snippet.findOne({ library: id }).lean()).id, snippet);
	assert.equal(await Snippet.countDocuments({ library: id }), 1);
	assert.ok(await MigrationBackup.exists({ key: 'records-v2:libraries:' + id }));
	assert.equal((await Library.collection.findOne({ _id: id })).yaml, undefined);
});

test('batch moves preserve IDs/order, update both libraries and retry idempotently', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Move account' }))._id);
	const source = (await Fixture.create(ctx)).library;
	const destination = (await Fixture.create(ctx, 'matches: [{trigger: existing, replace: Existing}]')).library;
	const items = [...source.snippets].reverse().map(entry => ({ id: entry.id, base_revision: entry.revision }));
	const body = { action: 'move', source_library: source._id, destination_library: destination._id, items };
	const operation = randomUUID();
	const first = await Libraries.mutate(ctx, operation, body, (actor, session) => Libraries.batch(actor, body, session));
	const second = await Libraries.mutate(ctx, operation, body, (actor, session) => Libraries.batch(actor, body, session));
	assert.deepEqual(first.moved, second.moved);
	assert.equal((await Libraries.get(ctx, source._id)).snippets.length, 0);
	const moved = (await Libraries.get(ctx, destination._id)).snippets;
	assert.deepEqual(moved.map(row => row.trigger), ['existing', 'hello', 'bye']);
	assert.deepEqual(moved.slice(1).map(row => row.id), source.snippets.map(row => row.id));
	assert.deepEqual(moved.slice(1).map(row => +row.updatedAt), source.snippets.map(row => +row.updatedAt));
	assert.ok(first.libraries.every(row => row.revision === 2));
	await assert.rejects(Fixture.upload(ctx, source, [Fixture.change(source.snippets[0], 'Stale edit')]), /moved/);
	assert.equal(await Snippet.countDocuments({ account: ctx.account, id: source.snippets[0].id }), 1);
});
test('moving a snippet with an unpublished conflict preserves its editor audience', async () => {
	const account = await Account.create({ name: 'Conflict audience' });
	const ctx = await Fixture.user('owner', account._id);
	const member = await Fixture.user('member', account._id);
	const group = await Group.create({ account: ctx.account, name: 'Editors', users: [member.user] });
	let { library: source } = await Fixture.create(ctx);
	let { library: destination } = await Fixture.create(ctx, 'matches: []');
	({ library: source } = await Fixture.settings(ctx, source, { members: [member.user], editable: false }));
	({ library: destination } = await Fixture.settings(ctx, destination, { groups: [String(group._id)] }));
	const original = source.snippets[0];
	await Fixture.upload(ctx, source, [Fixture.change(original, 'Server edit')]);
	const contested = await Fixture.upload(ctx, source, [Fixture.change(original, 'Unpublished draft')]);
	source = contested.library;
	const snippet = source.snippets.find(entry => entry.id === original.id);
	const move = { action: 'move', source_library: source._id, destination_library: destination._id, items: [{ id: snippet.id, base_revision: snippet.revision }] };
	const perform = () => Libraries.mutate(ctx, randomUUID(), move, (actor, session) => Libraries.batch(actor, move, session));
	await assert.rejects(perform(), /more editors/);
	assert.equal(String((await Conflict.findById(contested.conflicts[0]).lean()).library), source._id);
	assert.equal((await Libraries.get(ctx, source._id)).revision, source.revision);
	assert.equal((await Libraries.get(ctx, destination._id)).revision, destination.revision);
	await assert.rejects(Fixture.settings(ctx, source, { members: [member.user] }), /Resolve conflicts/);
	({ library: destination } = await Fixture.settings(ctx, destination, { groups: [String(group._id)], editable: false }));
	const { libraries } = await perform();
	assert.equal(String((await Conflict.findById(contested.conflicts[0]).lean()).library), destination._id);
	const decision = { choice: 'server', base_revision: libraries[1].revision };
	const resolve = body => Libraries.mutate(ctx, randomUUID(), body, (actor, session) => Libraries.resolve(actor, contested.conflicts[0], body, session));
	await assert.rejects(resolve(decision), /Library changed/);
	await assert.rejects(resolve({ ...decision, base_library: source._id }), /Library changed/);
	assert.equal((await resolve({ ...decision, base_library: destination._id })).resolved, contested.conflicts[0]);
});
test('incremental sync reports a departure only from the library a snippet last left', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Departures' }))._id);
	const a = (await Fixture.create(ctx)).library; const b = (await Fixture.create(ctx, 'matches: [{trigger: other, replace: Other}]')).library;
	const move = async (from, to) => { const snippet = (await Libraries.get(ctx, from)).snippets.find(row => row.trigger === 'hello'); const body = { action: 'move', source_library: from, destination_library: to, items: [{ id: snippet.id, base_revision: snippet.revision }] }; await Libraries.mutate(ctx, randomUUID(), body, (actor, session) => Libraries.batch(actor, body, session)); return snippet.id; };
	const start = (await Libraries.download(ctx, 0)).cursor;
	const id = await move(a._id, b._id);
	const away = await Libraries.download(ctx, start);
	assert.deepEqual(away.departures, [{ library: a._id, id }]);
	await move(b._id, a._id);
	assert.deepEqual((await Libraries.download(ctx, away.cursor)).departures, [{ library: b._id, id }]);
});
test('batch collision, stale revision and missing destination permission fail atomically', async () => {
	const account = await Account.create({ name: 'Atomic moves' });
	const ctx = await Fixture.user('owner', account._id);
	const source = (await Fixture.create(ctx)).library;
	const destination = (await Fixture.create(ctx, 'matches: [{trigger: bye, replace: Collision}]')).library;
	const body = { action: 'move', source_library: source._id, destination_library: destination._id, items: source.snippets.map(row => ({ id: row.id, base_revision: row.revision })) };
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), body, (actor, session) => Libraries.batch(actor, body, session)), /duplicate/i);
	assert.equal((await Libraries.get(ctx, source._id)).snippets.length, 2);
	assert.equal((await Libraries.get(ctx, destination._id)).snippets.length, 1);
	const stale = { action: 'trash', source_library: source._id, items: [{ id: source.snippets[0].id, base_revision: 1 }, { id: source.snippets[1].id, base_revision: 99 }] };
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), stale, (actor, session) => Libraries.batch(actor, stale, session)), /changed/);
	assert.equal((await Libraries.trash(ctx)).length, 0);
	const member = await Fixture.user('member', account._id);
	await Fixture.settings(ctx, source, { members: [member.user], editable: true });
	await Fixture.settings(ctx, destination, { members: [member.user], editable: false });
	await assert.rejects(Libraries.mutate(member, randomUUID(), body, (actor, session) => Libraries.batch(actor, body, session)), /read-only/);
	const foreign = (await Fixture.create(Fixture.outsider, 'matches: []')).library;
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), { ...body, destination_library: foreign._id }, (actor, session) => Libraries.batch(actor, { ...body, destination_library: foreign._id }, session)), /not found/);
});
test('single edit-and-move commits content and location together; bulk Trash restores normally', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Edit move' }))._id);
	const source = (await Fixture.create(ctx)).library;
	const destination = (await Fixture.create(ctx, 'matches: []')).library;
	const body = { action: 'move', source_library: source._id, destination_library: destination._id, items: [{ id: source.snippets[0].id, base_revision: 1, value: { trigger: ',renamed', replace: 'Changed\nText' } }] };
	await Libraries.mutate(ctx, randomUUID(), body, (actor, session) => Libraries.batch(actor, body, session));
	const moved = (await Libraries.get(ctx, destination._id)).snippets[0];
	assert.equal(moved.id, source.snippets[0].id);
	assert.equal(moved.trigger, 'renamed');
	assert.equal(moved.content.text, 'Changed\nText');
	const trash = { action: 'trash', source_library: destination._id, items: [{ id: moved.id, base_revision: moved.revision }] };
	await Libraries.mutate(ctx, randomUUID(), trash, (actor, session) => Libraries.batch(actor, trash, session));
	const target = (await Libraries.trash(ctx))[0];
	await Libraries.mutate(ctx, randomUUID(), { target }, (actor, session) => Libraries.trashAction(actor, target, 'restore', session));
	assert.equal((await Libraries.get(ctx, destination._id)).snippets[0].id, moved.id);
});

test('code metadata, optional abbreviations, import previews and idempotent imports', async () => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Code import' }))._id);
	const text = '\t  {{ value }}\n    $|$\tUnicode: λ  \n\n';
	const source = { contents: { folders: [{ uuid: 'root', title: 'Code', children: [{ uuid: 'child', title: 'Rust' }] }], tags: [{ uuid: 'tag', title: 'Tag' }], snippets: [{ title: 'Example', folder: 'child', fragments: [{ title: 'One', language: 'RustLexer', content: text, note: 'Omitted' }, { title: 'Two', language: 'UnknownLexer', content: '  two\n' }] }, { title: 'Invalid', fragments: [{ content: '' }] }] } };
	const preview = await Libraries.snippetsLab(source);
	assert.equal(preview.entries[0].name, 'Code › Rust');
	assert.equal(preview.entries[0].title, 'Example — One');
	assert.equal(preview.entries[0].content.text, text);
	assert.ok(preview.entries[2].error);
	assert.equal(preview.warnings.length, 2);
	const body = { source, selected: preview.entries.slice(0, 2).map(entry => ({ key: entry.key, trigger: null })) };
	const operation = randomUUID();
	const run = () => Libraries.mutate(owner, operation, body, (ctx, session) => Libraries.commitImport(ctx, 'snippetslab', body, session), { format: 'snippetslab' });
	const imported = await run();
	assert.equal((await run()).libraries[0]._id, imported.libraries[0]._id);
	const library = imported.libraries[0];
	assert.equal(library.shared, false);
	assert.equal(library.snippets.length, 2);
	assert.equal(library.snippets[0].trigger, null);
	assert.equal(library.snippets[0].content.text, text);
	assert.equal(library.snippets[1].content.language, 'UnknownLexer');
	const exported = await Yaml.export(library.snippets.map(Libraries.yaml));
	const roundtrip = await Yaml.run(exported.yaml);
	assert.equal(roundtrip.matches[0].replace, text);
	assert.equal(roundtrip.matches[0].type, 'code');
	assert.equal(roundtrip.matches[0].title, 'Example — One');
	const entry = library.snippets[0];
	const result = await Fixture.upload(owner, library, [{ id: entry.id, base_revision: entry.revision, value: { ...Libraries.value(entry), title: 'Renamed', content: { ...entry.content, language: 'JavaScript' } } }]);
	assert.equal(result.library.snippets[0].title, 'Renamed');
	assert.equal(result.library.snippets[0].content.language, 'JavaScript');
	const competing = await Fixture.upload(owner, result.library, [{ id: entry.id, base_revision: entry.revision, value: { ...Libraries.value(entry), title: 'Offline title' } }]);
	assert.equal(competing.conflicts.length, 1, 'Concurrent metadata edits must retain a conflict');
	await Libraries.validate([{ trigger: 'literal', replace: '{{ invalid text mode }}' }]);
	const bad = { ...body, selected: [{ key: '1:0' }] };
	await assert.rejects(Libraries.mutate(owner, randomUUID(), bad, (ctx, session) => Libraries.commitImport(ctx, 'snippetslab', bad, session), { format: 'snippetslab' }), /invalid/);
	await assert.rejects(Libraries.snippetsLab({ contents: { snippets: [{ title: 'Missing' }] } }), /no fragments/);
});

test('import preview and upload validate entries in one helper process with per-entry errors', async t => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Batch validation' }))._id);
	const execute = t.mock.method(Yaml, 'execute');
	const preview = await Libraries.previewImport('raycast', { source: [{ name: 'One', text: 'Fine' }, { name: 'Empty', text: '' }, { name: 'Two', text: 'Also fine' }] });
	assert.equal(execute.mock.callCount(), 1);
	assert.deepEqual(preview.entries.map(entry => Boolean(entry.error)), [false, true, false]);
	const { library } = await Fixture.create(owner);
	const [hello, bye] = ['hello', 'bye'].map(trigger => library.snippets.find(snippet => snippet.trigger === trigger));
	const expected = await Libraries.validate([{ trigger: 'bye', replace: '' }]).then(() => null, error => error.message);
	assert.ok(expected);
	execute.mock.resetCalls();
	await assert.rejects(Fixture.upload(owner, library, [Fixture.change(hello, 'Hi'), Fixture.change(bye, '')]), error => error.message === expected && error.status === 422);
	assert.equal(execute.mock.callCount(), 1);
	const prepare = t.mock.method(RichText, 'prepare', async (ctx, content) => content);
	const body = { name: 'Staged', snippets: [{ trigger: 'rich', title: '', content: { version: 2, type: 'rich_text', markdown: '**Bold**', variables: {} } }] };
	await Libraries.mutate(owner, randomUUID(), body, async (ctx, session) => ({ library: await Libraries.create(ctx, body, session) }));
	assert.equal(prepare.mock.calls[0].arguments[2], null, 'Images are prepared before the account transaction');
});

test('beta importers parse CSV, HTML JSON and XML sets with review-only commands', async () => {
	const csv = '\ufeffabbreviation,snippet,label\r\n,hello,Greeting\r\n",sig","\t  Hello ""world""\r\nnext\r\n",Signature\r\nUPPER,Text,Invalid\r\ndate,%Y,Date\r\n';
	const preview = await Libraries.previewImport('textexpander', { source: csv, filename: 'Sales.csv' });
	assert.equal(preview.entries.length, 4);
	assert.equal(preview.entries[1].trigger, 'sig');
	assert.equal(preview.entries[1].original_trigger, ',sig');
	assert.equal(preview.entries[1].content.text, '\t  Hello "world"\nnext\n');
	assert.equal(preview.entries[2].trigger, 'UPPER'); assert.ok(preview.entries[2].trigger_error);
	assert.equal(preview.entries[3].review, true); assert.equal(preview.entries[3].trigger, null);
	assert.equal(preview.entries[3].title, 'Date (Needs review)');
	await assert.rejects(Libraries.previewImport('textexpander', { source: 'abbreviation,snippet\nx,"bad' }), /Malformed CSV/);
	const blaze = { folders: [{ name: 'Parent', snippets: [{ name: 'Rich', shortcut: ',html', html: '<p>Hello <b>world</b></p><p>Next<br>line<img src="https://invalid.test/x"></p>' }, { name: 'Dynamic', shortcut: 'form', body: 'Hello {formtext: name=Name}' }], children: [{ name: 'Child', snippets: [{ shortcut: 'child', body: '\tchild  \n' }, { name: 'Image', html: '<img src="x">' }] }] }] };
	const rich = await Libraries.previewImport('textblaze', { source: blaze });
	assert.equal(rich.entries[0].content.type, 'rich_text'); assert.equal(rich.entries[0].content.text, 'Hello world\nNext\nline');
	assert.ok(rich.entries[0].warnings.length); assert.equal(rich.entries[1].review, true);
	assert.equal(rich.entries[2].name, 'Parent › Child'); assert.ok(rich.entries[3].error);
	const xml = '<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>name</key><string>Mac</string><key>clippings</key><array><dict><key>abbr</key><string>,mac</string><key>clip</key><string>\tMac &amp; λ\n</string></dict></array></dict></plist>';
	const mac = await Libraries.previewImport('typeit4me', { source: xml });
	assert.equal(mac.entries[0].trigger, 'mac'); assert.equal(mac.entries[0].content.text, '\tMac & λ\n');
	const simple = await Libraries.previewImport('typeit4me', { source: '<TypeIt4Me name="Set"><clipping><abbreviation>x</abbreviation><snippet>Text</snippet></clipping></TypeIt4Me>' });
	assert.equal(simple.entries[0].content.text, 'Text');
	await assert.rejects(Libraries.previewImport('typeit4me', { source: '<!DOCTYPE x [<!ENTITY read SYSTEM "file:///etc/passwd">]><clippings/>' }), /DTDs/);
	await assert.rejects(Libraries.previewImport('typeit4me', { source: '<unknown/>' }), /Unrecognized/);
	await assert.rejects(Libraries.previewImport('textblaze', { source: { unexpected: [] } }), /Unrecognized/);
	await assert.rejects(Libraries.previewImport('textblaze', { source: { folders: [] } }), /No snippets/);
});

test('shared import commit corrects abbreviations, stays private, retries and rolls back collisions', async () => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Beta import' }))._id);
	const body = { source: 'abbreviation,snippet,label\nUPPER,hello,Title\nmacro,%Y,Year\n', filename: 'Beta.csv', selected: [{ key: '0:0', trigger: 'fixed' }, { key: '0:1', trigger: 'must-not-activate' }] };
	const operation = randomUUID();
	const run = () => Libraries.mutate(owner, operation, body, (ctx, session) => Libraries.commitImport(ctx, 'textexpander', body, session), { format: 'textexpander' });
	const { libraries } = await run();
	assert.equal(libraries[0].snippets[0].trigger, 'fixed'); assert.equal(libraries[0].snippets[1].trigger, null);
	assert.equal(libraries[0].shared, false); assert.equal((await run()).libraries[0]._id, libraries[0]._id);
	const before = await Library.countDocuments({ account: owner.account });
	assert.equal((await Libraries.mutate(owner, randomUUID(), body, (ctx, session) => Libraries.commitImport(ctx, 'textexpander', body, session), { format: 'textexpander' })).import_summary.renamed[0].trigger, 'fixed-2');
	assert.equal(await Library.countDocuments({ account: owner.account }), before + 1);
	const cleared = { ...body, selected: [{ key: '0:0', trigger: '' }] };
	const next = await Libraries.mutate(owner, randomUUID(), cleared, (ctx, session) => Libraries.commitImport(ctx, 'textexpander', cleared, session), { format: 'textexpander' });
	assert.equal(next.libraries[0].name, 'Beta (3)'); assert.equal(next.libraries[0].snippets[0].trigger, null);
	const admin = await Fixture.user('admin', owner.account);
	await assert.rejects(Libraries.get(admin, libraries[0]._id), /not found/);
});

test('Raycast preview maps fields, preserves text and flags placeholders', async () => {
	const source = [{ name: 'Greeting', text: '\t Héllo\r\n世界  \n', keyword: ';greeting' }, { name: 'No keyword', text: 'Copy only' }, ...['{clipboard}', '{CURSOR}', '{argument name="Name"}', '{Argument name="Animal" options="cat,dog"}'].map(text => ({ name: 'Dynamic', text, keyword: ';dynamic' }))];
	const body = { source: JSON.stringify(source), filename: 'Raycast export.json' };
	const preview = await Libraries.previewImport('raycast', body);
	assert.equal(preview.entries.length, 6);
	assert.equal(preview.entries[0].name, 'Raycast export');
	assert.equal(preview.entries[0].title, 'Greeting');
	assert.equal(preview.entries[0].original_trigger, ';greeting');
	assert.equal(preview.entries[0].trigger, 'greeting');
	assert.equal(preview.entries[0].content.text, '\t Héllo\n世界  \n');
	assert.equal(preview.entries[0].content.type, 'plain_text');
	assert.equal(preview.entries[1].trigger, null);
	assert.ok(preview.entries.every(entry => !entry.error));
	for (const [index, entry] of preview.entries.slice(2).entries()) {
		assert.equal(entry.content.text, source[index + 2].text);
		assert.equal(entry.content.type, 'code');
		assert.equal(entry.title, 'Dynamic (Needs review)');
		assert.equal(entry.review, true);
		assert.equal(entry.trigger, null);
		assert.ok(entry.warnings.length);
	}
	assert.deepEqual(await Libraries.previewImport('raycast', { ...body, source }), preview);
	const literal = await Libraries.previewImport('raycast', { source: [{ name: 'RTF source', text: '{\\rtf1 Literal source}', keyword: ';UPPER' }] });
	assert.equal(literal.entries[0].content.text, '{\\rtf1 Literal source}');
	assert.equal(literal.entries[0].content.type, 'plain_text');
	assert.ok(literal.entries[0].trigger_error);
	await assert.rejects(Libraries.previewImport('raycast', { source: '{bad' }), /Invalid Raycast export/);
	await assert.rejects(Libraries.previewImport('raycast', { source: { snippets: source } }), /JSON array/);
	for (const record of [null, {}, { name: 1, text: 'Text' }, { name: 'Name', text: 1 }, { name: 'Name', text: 'Text', keyword: null }]) await assert.rejects(Libraries.previewImport('raycast', { source: [record] }), /Invalid Raycast record/);
	await assert.rejects(Libraries.previewImport('raycast', { source: [] }), /No snippets/);
	await assert.rejects(Libraries.previewImport('raycast', { source: Array(1001).fill(source[0]) }), /1000 snippets/);
	await assert.rejects(Libraries.previewImport('raycast', { source: 'x'.repeat(8 * 1048576) }), /8 MiB/);
});

test('Raycast commits selection privately, enforces review, retries and rolls back duplicate abbreviations', async () => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Raycast import' }))._id);
	const source = [{ name: 'Greeting', text: 'Hello', keyword: ';hello' }, { name: 'Argument', text: '{argument name="Name"}', keyword: ';arg' }, { name: 'Copy', text: 'No keyword' }, { name: 'Skipped', text: 'Skip', keyword: ';skip' }];
	const body = { source, filename: 'Raycast.json', selected: [{ key: '0:0', trigger: 'corrected' }, { key: '0:1', trigger: 'must-not-activate' }, { key: '0:2' }] };
	const operation = randomUUID();
	const run = () => Libraries.mutate(owner, operation, body, (ctx, session) => Libraries.commitImport(ctx, 'raycast', body, session), { format: 'raycast' });
	const { libraries: [library] } = await run();
	assert.equal(library.name, 'Raycast');
	assert.equal(library.shared, false);
	assert.equal(library.snippets.length, 3);
	assert.equal(library.snippets.find(entry => entry.title === 'Greeting').trigger, 'corrected');
	assert.equal(library.snippets.find(entry => entry.content.type === 'code').trigger, null);
	assert.equal(library.snippets.find(entry => entry.title === 'Copy').trigger, null);
	assert.equal((await run()).libraries[0]._id, library._id);
	const before = await Library.countDocuments({ account: owner.account });
	assert.equal((await Libraries.mutate(owner, randomUUID(), body, (ctx, session) => Libraries.commitImport(ctx, 'raycast', body, session), { format: 'raycast' })).import_summary.renamed[0].trigger, 'corrected-2');
	assert.equal(await Library.countDocuments({ account: owner.account }), before + 1);
	const cleared = { ...body, selected: [{ key: '0:0', trigger: '' }] };
	const next = await Libraries.mutate(owner, randomUUID(), cleared, (ctx, session) => Libraries.commitImport(ctx, 'raycast', cleared, session), { format: 'raycast' });
	assert.equal(next.libraries[0].name, 'Raycast (3)');
	assert.equal(next.libraries[0].snippets[0].trigger, null);
	const admin = await Fixture.user('admin', owner.account);
	await assert.rejects(Libraries.get(admin, library._id), /not found/);
});

test('Keyboard Maestro commits rich assets atomically, enforces review and preserves selection/privacy/retries', async () => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Keyboard Maestro import' }))._id);
	const rich = KM.macro('rich', '', { Actions: [{ MacroActionType: 'InsertText', Action: 'ByPasting', Text: 'Bold λ', StyledText: KM.native }] });
	const source = KM.xml([KM.group([rich, KM.macro('token', '%CurrentClipboard%'), KM.macro('disabled', 'Disabled', { IsActive: false }), KM.macro('unselected')]), KM.group([KM.macro('second')], { UID: 'second', Name: 'Other' }), KM.group([KM.macro('skip', '', { Actions: [] })], { UID: 'empty', Name: 'Empty' })]);
	const duplicate = { source, selected: [{ key: 'group:rich', trigger: 'same' }, { key: 'second:second', trigger: '#' }] };
	await assert.rejects(Libraries.mutate(owner, randomUUID(), duplicate, (ctx, session) => Libraries.commitImport(ctx, 'keyboardmaestro', duplicate, session), { format: 'keyboardmaestro' }), /Invalid/);
	assert.equal(await Library.countDocuments({ account: owner.account }), 0);
	assert.equal(await SnippetAsset.countDocuments({ account: owner.account }), 0);
	const body = { source, selected: [{ key: 'group:rich', trigger: 'fixed' }, { key: 'group:token', trigger: 'must-not-activate' }, { key: 'group:disabled', trigger: 'also-disabled' }, { key: 'second:second', trigger: '' }] };
	const operation = randomUUID();
	const run = () => Libraries.mutate(owner, operation, body, (ctx, session) => Libraries.commitImport(ctx, 'keyboardmaestro', body, session), { format: 'keyboardmaestro' });
	const { libraries } = await run();
	assert.equal(libraries.length, 2); assert.ok(libraries.every(library => library.shared === false));
	assert.deepEqual(libraries.map(library => library.name), ['Imported group', 'Other']);
	const snippet = libraries[0].snippets.find(entry => entry.title === 'rich');
	assert.equal(snippet.trigger, 'fixed'); assert.equal(snippet.content.type, 'rich_text'); assert.equal(snippet.content.assets.length, 1);
	assert.match(snippet.content.markdown, /typerelay-asset:/); assert.doesNotMatch(snippet.content.markdown, /data:image/);
	assert.equal(await SnippetAsset.countDocuments({ account: owner.account }), 1);
	assert.ok(libraries[0].snippets.filter(entry => entry.title !== 'rich').every(entry => entry.trigger === null));
	assert.equal(libraries[0].snippets.length, 3); assert.equal(libraries[1].snippets[0].trigger, null);
	assert.deepEqual((await run()).libraries.map(library => library._id), libraries.map(library => library._id));
	assert.equal((await Libraries.mutate(owner, randomUUID(), body, (ctx, session) => Libraries.commitImport(ctx, 'keyboardmaestro', body, session), { format: 'keyboardmaestro' })).import_summary.renamed[0].trigger, 'fixed-2');
	assert.equal(await Library.countDocuments({ account: owner.account }), 4);
	const cleared = { source, selected: [{ key: 'group:rich', trigger: '' }] };
	const next = await Libraries.mutate(owner, randomUUID(), cleared, (ctx, session) => Libraries.commitImport(ctx, 'keyboardmaestro', cleared, session), { format: 'keyboardmaestro' });
	assert.equal(next.libraries[0].name, 'Imported group (3)'); assert.equal(next.libraries[0].snippets[0].trigger, null);
	const admin = await Fixture.user('admin', owner.account);
	await assert.rejects(Libraries.get(admin, libraries[0]._id), /not found/);
	const invalid = { source: KM.xml([KM.group([KM.macro('bad', '', { Actions: [{ MacroActionType: 'InsertText', Action: 'ByPasting', StyledText: Buffer.from('invalid') }] })])]), selected: [{ key: 'group:bad' }] };
	await assert.rejects(Libraries.mutate(owner, randomUUID(), invalid, (ctx, session) => Libraries.commitImport(ctx, 'keyboardmaestro', invalid, session), { format: 'keyboardmaestro' }), /invalid/);
});

test('template metadata survives imports, edits, conflicts, moves and Trash', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Template tests' }))._id);
	const content = { version: 1, type: 'template', text: 'Hi {{name}} {{date}}{{cursor:here}}', variables: { name: { label: 'Customer', default: 'Nitai', required: true, multiline: false }, date: { timezone: 'utc', format: 'DD/MM/YYYY' } } };
	const body = { name: 'Template', snippets: [{ id: randomUUID(), trigger: 'template', content }] };
	let result = await Libraries.mutate(ctx, randomUUID(), body, (fresh, session) => Libraries.create(fresh, body, session).then(library => ({ library })));
	let library = result.library; const first = library.snippets[0];
	assert.deepEqual(first.content.variables, content.variables);
	const yaml = await Yaml.export(library.snippets.map(Libraries.yaml));
	const parsed = await Yaml.run(yaml.yaml); assert.equal(parsed.matches[0].type, 'template'); assert.equal(parsed.matches[0].variables.name.label, 'Customer');
	const changed = { ...content, variables: { ...content.variables, name: { ...content.variables.name, label: 'Updated' } } };
	result = await Fixture.upload(ctx, library, [{ id: first.id, base_revision: first.revision, value: { trigger: 'template', content: changed } }]); library = result.library;
	const competing = await Fixture.upload(ctx, library, [{ id: first.id, base_revision: first.revision, value: { trigger: 'template', content: { ...content, text: 'Dear {{name}}' } } }]);
	assert.equal(competing.conflicts.length, 1);
	const conflict = await Conflict.findById(competing.conflicts[0]).lean(); assert.equal(conflict.local.content.type, 'template'); assert.equal(conflict.server.content.variables.name.label, 'Updated');
	const destination = await Fixture.create(ctx, 'matches: []');
	const move = { action: 'move', source_library: library._id, destination_library: destination.library._id, items: [{ id: first.id, base_revision: library.snippets[0].revision }] };
	const moved = await Libraries.mutate(ctx, randomUUID(), move, (fresh, session) => Libraries.batch(fresh, move, session));
	const entry = moved.libraries.find(item => item._id === destination.library._id).snippets[0]; assert.deepEqual(entry.content, changed);
	const target = { type: 'snippet', id: entry.id, library: destination.library._id, revision: entry.revision };
	await Libraries.mutate(ctx, randomUUID(), target, (fresh, session) => Libraries.trashAction(fresh, target, 'trash', session));
	const row = (await Libraries.trash(ctx)).find(row => row.id === entry.id);
	await Libraries.mutate(ctx, randomUUID(), row, (fresh, session) => Libraries.trashAction(fresh, row, 'restore', session));
	assert.deepEqual((await Libraries.get(ctx, destination.library._id)).snippets[0].content, changed);
	await assert.rejects(Libraries.validate([{ trigger: 'bad', type: 'template', replace: '{{shell:ls}}' }]), /variable name/);
});

test('mobile OAuth binds callback, client, device metadata and rotated refresh tokens', async () => {
 for (const os of ['ios', 'android']) {
  const verifier = Support.token();
  const body = { account: Fixture.owner.account, redirect_uri: 'com.typerelay.mobile://oauth/callback', client_id: 'typerelay-mobile', client_type: 'mobile', os, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: Support.token() };
  await assert.rejects(Auth.authorize(Fixture.owner.user, { ...body, os: 'macos' }), /Invalid operating system/);
  await assert.rejects(Auth.authorize(Fixture.owner.user, { ...body, client_type: 'desktop' }), /Invalid client type/);
  const callback = new URL(await Auth.authorize(Fixture.owner.user, body));
  const exchange = { grant_type: 'authorization_code', client_id: body.client_id, redirect_uri: body.redirect_uri, code: callback.searchParams.get('code'), code_verifier: verifier };
  await assert.rejects(Auth.exchange({ ...exchange, client_id: 'typerelay-desktop' }), /Invalid authorization code/);
  await assert.rejects(Auth.exchange({ ...exchange, code_verifier: Support.token() }), /Invalid authorization code/);
  const tokens = await Auth.exchange(exchange);
  await assert.rejects(Auth.exchange(exchange), /Invalid authorization code/);
  const device = await Device.findById(tokens.device).lean();
  assert.equal(tokens.user, String(device.user));
  assert.equal(device.os, os); assert.equal(device.client_type, 'mobile'); assert.equal(device.oauth_client, 'typerelay-mobile');
  await assert.rejects(Auth.exchange({ grant_type: 'refresh_token', client_id: 'typerelay-desktop', refresh_token: tokens.refresh_token }), /Invalid refresh client/);
  const rotated = await Auth.exchange({ grant_type: 'refresh_token', client_id: 'typerelay-mobile', refresh_token: tokens.refresh_token });
  assert.equal(rotated.user, tokens.user);
  await assert.rejects(Auth.exchange({ grant_type: 'refresh_token', client_id: 'typerelay-mobile', refresh_token: tokens.refresh_token }), /Invalid refresh/);
  assert.equal((await Auth.bearer(rotated.access_token)).device, tokens.device);
  await Device.updateOne({ _id: tokens.device }, { $set: { revoked: true } });
 }
});
test('mobile callbacks require exact registered scheme host and path', () => {
 assert.equal(Auth.redirect('com.typerelay.mobile://oauth/callback', 'typerelay-mobile'), 'com.typerelay.mobile://oauth/callback');
 for (const uri of ['not-a-url', 'typerelay://oauth/callback', 'http://127.0.0.1:8080/callback', 'com.typerelay.mobile://oauth/callback/extra', 'com.typerelay.mobile://user@oauth/callback', 'com.typerelay.mobile://oauth/callback?x=1', 'com.typerelay.mobile://oauth/callback#x', 'com.typerelay.mobile://evil/callback']) assert.throws(() => Auth.redirect(uri, 'typerelay-mobile'), /Invalid mobile callback/);
 assert.throws(() => Auth.redirect('com.typerelay.mobile://oauth/callback', 'typerelay-desktop'), /Invalid desktop callback/);
});

test('browser preview callback is restricted to the configured development origin', async () => {
 const previousEnvironment = process.env.NODE_ENV; const previousPreview = process.env.TYPERELAY_MOBILE_PREVIEW_URL;
 try {
  process.env.NODE_ENV = 'development'; process.env.TYPERELAY_MOBILE_PREVIEW_URL = 'https://preview.example.test/mobile';
  const redirect = 'https://preview.example.test/mobile/oauth/callback';
  assert.equal(Auth.redirect(redirect, 'typerelay-mobile'), redirect);
  for (const uri of ['https://other.example.test/mobile/oauth/callback', 'https://preview.example.test/oauth/callback', redirect + '?query=1']) assert.throws(() => Auth.redirect(uri, 'typerelay-mobile'), /Invalid mobile callback/);
  const verifier = Support.token();
  const body = { account: Fixture.owner.account, client_id: 'typerelay-mobile', client_type: 'mobile', os: 'web', redirect_uri: redirect, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: Support.token() };
  const callback = new URL(await Auth.authorize(Fixture.owner.user, body));
  const tokens = await Auth.exchange({ grant_type: 'authorization_code', client_id: body.client_id, redirect_uri: redirect, code_verifier: verifier, code: callback.searchParams.get('code') });
  assert.equal((await Device.findById(tokens.device).lean()).os, 'web');
  await Device.updateOne({ _id: tokens.device }, { $set: { revoked: true } });
  process.env.NODE_ENV = 'production';
  assert.throws(() => Auth.redirect(redirect, 'typerelay-mobile'), /Invalid mobile callback/);
  assert.equal(Auth.redirect('com.typerelay.mobile://oauth/callback', 'typerelay-mobile'), 'com.typerelay.mobile://oauth/callback');
 } finally {
  if (previousEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnvironment;
  if (previousPreview === undefined) delete process.env.TYPERELAY_MOBILE_PREVIEW_URL; else process.env.TYPERELAY_MOBILE_PREVIEW_URL = previousPreview;
 }
});


test('import renames collisions in export order, bounds length and replays its summary', async () => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Rename import' }))._id);
	const long = 'a'.repeat(63);
	const existing = { name: 'Existing', snippets: ['hello', 'hello-2', long].map(trigger => ({ trigger, replace: 'Existing' })) };
	await Libraries.mutate(owner, randomUUID(), existing, async (ctx, session) => ({ library: await Libraries.create(ctx, existing, session) }));
	const source = KM.xml([KM.group([KM.macro('first'), KM.macro('second'), KM.macro('long'), KM.macro('empty'), KM.macro('review', '%CurrentClipboard%')])]);
	const body = { source, selected: [{ key: 'group:second', trigger: 'hello' }, { key: 'group:first', trigger: 'hello' }, { key: 'group:long', trigger: long }, { key: 'group:empty', trigger: '' }, { key: 'group:review', trigger: 'hello' }] };
	const operation = randomUUID();
	const run = () => Libraries.mutate(owner, operation, body, (ctx, session) => Libraries.commitImport(ctx, 'keyboardmaestro', body, session), { format: 'keyboardmaestro' });
	const result = await run();
	assert.deepEqual(result.libraries[0].snippets.map(entry => entry.trigger), ['hello-3', 'hello-4', 'a'.repeat(61) + '-2', null, null]);
	assert.equal(result.import_summary.imported, 5); assert.equal(result.import_summary.renamed.length, 3);
	assert.deepEqual((await run()).import_summary, result.import_summary);
	assert.equal(await Library.countDocuments({ account: owner.account }), 2);
});


test('import collision checks include effective personal abbreviations', async () => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Personal import' }))._id);
	const { library } = await Fixture.create(owner);
	await Fixture.settings(owner, library);
	const personal = { trigger: 'mine', base_revision: 0 };
	await Libraries.mutate(owner, randomUUID(), personal, (ctx, session) => Libraries.personal(ctx, library.snippets[0].id, personal, session));
	const body = { source: KM.xml([KM.group([KM.macro('incoming')])]), selected: [{ key: 'group:incoming', trigger: 'mine' }] };
	const result = await Libraries.mutate(owner, randomUUID(), body, (ctx, session) => Libraries.commitImport(ctx, 'keyboardmaestro', body, session), { format: 'keyboardmaestro' });
	assert.equal(result.import_summary.renamed[0].trigger, 'mine-2');
	assert.equal((await Libraries.personalState(owner)).find(row => row.snippet === library.snippets[0].id).trigger, 'mine');
});

test('asset access follows libraries, conflicts and consumed staging grants, including legacy assets', async () => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Private assets' }))._id);
	const member = await Fixture.user('member', owner.account);
	const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
	const asset = await Assets.put(owner, png);
	assert.equal((await Assets.get(owner, asset.id)).id, asset.id);
	await assert.rejects(Assets.get(member, asset.id), /not found/);
	const body = { name: 'Image library', snippets: [{ trigger: 'image', content: { version: 2, type: 'rich_text', markdown: '![private](typerelay-asset:' + asset.id + ')', variables: {} } }] };
	let { library } = await Libraries.mutate(owner, randomUUID(), body, (ctx, session) => Libraries.create(ctx, body, session).then(library => ({ library })));
	assert.deepEqual((await SnippetAsset.findOne({ account: owner.account, id: asset.id }).lean()).staged_by, []);
	await assert.rejects(Assets.get(member, asset.id, true), /not found/);
	assert.deepEqual((await Assets.presence(member, [asset.id])).missing, [asset.id]);
	const source = (await Fixture.create(member, 'matches: [{trigger: source, replace: Source}]')).library;
	const destination = (await Fixture.create(member, 'matches: [{trigger: destination, replace: Destination}]')).library;
	const move = { action: 'move', source_library: source._id, destination_library: destination._id, items: [{ id: source.snippets[0].id, base_revision: source.snippets[0].revision, value: body.snippets[0] }] };
	await assert.rejects(Libraries.mutate(member, randomUUID(), move, (ctx, session) => Libraries.batch(ctx, move, session)), /inaccessible/);
	const forgedBase = [{ id: source.snippets[0].id, base_revision: 0, value: { trigger: 'source', replace: 'Changed' }, base: { content: { type: 'rich_text', assets: [asset.id] } } }];
	await assert.rejects(Fixture.upload(member, source, forgedBase), /inaccessible/);
	await assert.rejects(Assets.get(member, asset.id), /not found/);

	await assert.rejects(Libraries.mutate(member, randomUUID(), body, (ctx, session) => Libraries.create(ctx, body, session)), /inaccessible/);
	({ library } = await Fixture.settings(owner, library, { members: [member.user] }));
	assert.equal((await Assets.get(member, asset.id, true)).size, asset.size);
	assert.deepEqual((await Assets.presence(member, [asset.id])).missing, []);
	({ library } = await Fixture.settings(owner, library, { members: [] }));
	await assert.rejects(Assets.get(member, asset.id), /not found/);
	await assert.rejects(Assets.get(Fixture.outsider, asset.id), /not found/);
	await SnippetAsset.updateOne({ account: owner.account, id: asset.id }, { $unset: { staged_by: '' } });
	assert.equal((await Assets.get(owner, asset.id)).id, asset.id);
	await Assets.put(member, png);
	assert.equal((await Assets.get(member, asset.id)).id, asset.id);
	const own = await Libraries.mutate(member, randomUUID(), body, (ctx, session) => Libraries.create(ctx, body, session));
	assert.equal(own.snippets.length, 1);
	const admin = await Fixture.user('admin', owner.account);
	const conflictAsset = await Assets.put(owner, await (await import('sharp')).default(png).resize(2, 2).png().toBuffer());
	await Conflict.create({ account: owner.account, library: library._id, user: owner.user, snippet: randomUUID(), local: { content: { type: 'rich_text', assets: [conflictAsset.id] } } });
	await SnippetAsset.updateOne({ account: owner.account, id: conflictAsset.id }, { $unset: { staged_by: '' } });
	({ library } = await Fixture.settings(owner, library, { members: [member.user], editable: false }));
	await assert.rejects(Assets.get(member, conflictAsset.id), /not found/);
	await assert.rejects(Fixture.settings(owner, library, { members: [member.user], editable: true }), /Resolve conflicts/);
	await assert.rejects(Assets.get(member, conflictAsset.id), /not found/);
	assert.equal((await Assets.get(owner, conflictAsset.id)).id, conflictAsset.id);
	assert.equal((await Assets.get(admin, conflictAsset.id)).id, conflictAsset.id);
});

test('downgraded retained members do not block purge; cleanup continues after another account fails', async () => {
	const owner = await Fixture.user('owner', (await Account.create({ name: 'Downgraded' }))._id);
	const member = await Fixture.user('member', owner.account);
	let { library } = await Fixture.create(owner);
	({ library } = await Fixture.settings(owner, library, { members: [member.user] }));
	const saved = { hosted: process.env.TYPERELAY_HOSTED_EDITION, enabled: process.env.BILLING_ENABLED };
	try {
		process.env.TYPERELAY_HOSTED_EDITION = 'true'; process.env.BILLING_ENABLED = 'true';
		await assert.rejects(Support.context(member.user, member.account), /requires Pro/);
		await mongoose.connection.transaction(session => Libraries.purge(library, null, session));
		const purged = await Library.findById(library._id).lean();
		assert.equal(purged.state, 'purged');
		assert.ok(purged.purge_readers.some(id => String(id) === member.user));
	} finally {
		for (const [key, value] of [['TYPERELAY_HOSTED_EDITION', saved.hosted], ['BILLING_ENABLED', saved.enabled]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
	const first = await Fixture.create(owner);
	const secondOwner = await Fixture.user('owner', (await Account.create({ name: 'Cleanup continues' }))._id);
	const second = await Fixture.create(secondOwner);
	await Library.updateMany({ _id: { $in: [first.library._id, second.library._id] } }, { $set: { state: 'trashed', expires_at: new Date(0) } });
	const purge = Libraries.purge;
	const replacement = mock.method(Libraries, 'purge', async (library, entry, session) => { if (String(library._id) === first.library._id) throw new Error('synthetic account failure'); return purge(library, entry, session); });
	try {
		const summary = await Libraries.cleanup();
		assert.equal(summary.failed, 1);
		assert.equal((await Library.findById(second.library._id).lean()).state, 'purged');
		assert.equal((await Library.findById(first.library._id).lean()).state, 'trashed');
	} finally { replacement.mock.restore(); }
});

test('YAML export and web import preserve literal RTF in code and plain text', async () => {
	const text = String.raw`{\rtf1\ansi literal source}`;
	const entries = ['code', 'plain_text'].map(type => Libraries.exportEntry({ title: type, content: { type, version: 1, text, language: 'rtf' } }));
	const { yaml } = await Yaml.export(entries);
	const preview = await Libraries.previewImport('yaml', { source: yaml });
	assert.deepEqual(preview.entries.map(entry => entry.content), entries.map(entry => Libraries.content(entry)));
});

test('near-limit libraries survive web import, restore and a move without counting display copies', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Size boundary' }))._id);
	await Fixture.create(ctx);
	await Fixture.create(ctx);
	const source = { matches: Array.from({ length: 16 }, (_, i) => ({ trigger: `limit${i}`, replace: 'x'.repeat(64000) })) };
	const body = { source: JSON.stringify(source) };
	const preview = await Libraries.previewImport('yaml', body);
	body.selected = preview.entries.map(entry => ({ key: entry.key }));
	const imported = await Libraries.mutate(ctx, randomUUID(), body, (fresh, session) => Libraries.commitImport(fresh, 'yaml', body, session), { format: 'yaml' });
	let library = imported.libraries[0];
	assert.equal(library.snippets.length, 16);
	await Libraries.mutate(ctx, randomUUID(), {}, (fresh, session) => Libraries.trashAction(fresh, { type: 'library', id: library._id, library: library._id, revision: library.revision }, 'trash', session));
	library = Libraries.view(ctx, await Libraries.get(ctx, library._id, null, true));
	await Libraries.mutate(ctx, randomUUID(), {}, (fresh, session) => Libraries.trashAction(fresh, { type: 'library', id: library._id, library: library._id, revision: library.revision }, 'restore', session));
	const { library: extra } = await Fixture.create(ctx, 'matches:\n- trigger: extra\n  replace: extra\n');
	const move = { action: 'move', source_library: extra._id, destination_library: library._id, items: [{ id: extra.snippets[0].id, base_revision: extra.snippets[0].revision }] };
	await Libraries.mutate(ctx, randomUUID(), move, (fresh, session) => Libraries.batch(fresh, move, session));
	assert.equal((await Libraries.get(ctx, library._id)).snippets.length, 17);
});

test('server creation, sync and moves enforce the canonical size of one library', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Canonical size limit' }))._id);
	const entries = Array.from({ length: 17 }, (_, index) => ({ trigger: 'large' + index, replace: 'x'.repeat(64000) }));
	const create = snippets => {
		const body = { name: 'Canonical size', snippets };
		return Libraries.mutate(ctx, randomUUID(), body, async (actor, session) => ({ library: await Libraries.create(actor, body, session) }));
	};
	const tooLarge = error => error.status === 409 && /Library exceeds the engine limit/.test(error.message);
	await assert.rejects(create(entries), tooLarge);
	assert.equal(await Library.countDocuments({ account: ctx.account }), 0);
	const { library } = await create(entries.slice(0, 16));
	const extra = (await create(entries.slice(16))).library;
	await assert.rejects(Fixture.upload(ctx, library, [{ id: randomUUID(), base_revision: null, value: entries[16] }]), tooLarge);
	const move = { action: 'move', source_library: extra._id, destination_library: library._id, items: [{ id: extra.snippets[0].id, base_revision: extra.snippets[0].revision }] };
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), move, (actor, session) => Libraries.batch(actor, move, session)), tooLarge);
	assert.equal((await Libraries.get(ctx, library._id)).revision, library.revision);
	assert.equal((await Libraries.get(ctx, extra._id)).snippets[0].id, extra.snippets[0].id);
});

test('native image source merges are idempotent, visible in sync and isolated by account', async () => {
	const ctx = await Fixture.user('owner', (await Account.create({ name: 'Source boundary' }))._id);
	const sharp = (await import('sharp')).default;
	const bytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#123456' } }).png().toBuffer();
	const image = await Assets.accept(ctx, bytes);
	const sources = ['https://example.test/one.png', 'https://example.test/two.png'];
	await Assets.mergeSources(ctx, image.id, [sources[0]]);
	await Assets.mergeSources(ctx, image.id, sources);
	await Assets.mergeSources(ctx, image.id, sources);
	const body = { name: 'Sources', snippets: [{ trigger: 'image', content: { version: 2, type: 'rich_text', markdown: `![](typerelay-asset:${image.id})`, variables: {} } }], library_asset_sources: { [image.id]: [sources[0]] } };
	const invalid = { ...body, library_asset_sources: { ['f'.repeat(64)]: sources } };
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), invalid, (fresh, session) => Libraries.create(fresh, invalid, session)), /image in this library/);
	const { library } = await Libraries.mutate(ctx, randomUUID(), body, async (fresh, session) => ({ library: await Libraries.create(fresh, body, session) }));
	const reader = await Fixture.user('member', ctx.account);
	await Fixture.settings(ctx, library, { members: [reader.user], editable: false });
	await SnippetAsset.updateOne({ account: ctx.account, id: image.id }, { $set: { source_urls: ['https://legacy.test/private.png'] } });
	assert.deepEqual((await Assets.get(reader, image.id)).source_urls, []);
	const readerAsset = (await Libraries.download(reader, 0)).assets.find(asset => asset.id === image.id);
	assert.deepEqual(readerAsset.source_urls, []);
	assert.equal(readerAsset.library_source_urls, undefined);
	assert.deepEqual((await Assets.presence(reader, [image.id])).assets[0].source_urls, []);
	const readerUrls = ['https://reader.test/local.png'];
	await Assets.mergeSources(reader, image.id, readerUrls);
	assert.deepEqual((await Assets.get(reader, image.id)).source_urls, readerUrls);
	assert.deepEqual((await Assets.presence(ctx, [image.id])).assets[0].source_urls, sources);
	const ownerAsset = (await Libraries.download(ctx, 0)).assets.find(asset => asset.id === image.id);
	assert.deepEqual(ownerAsset.source_urls, sources);
	assert.deepEqual(ownerAsset.library_source_urls, { [library._id]: [sources[0]] });
	assert.deepEqual((await Assets.get(ctx, image.id)).source_urls, sources);
	await assert.rejects(Assets.mergeSources(Fixture.outsider, image.id, ['https://other.test/']), error => error.status === 404);
	assert.deepEqual((await Assets.get(ctx, image.id)).source_urls, sources);
});

test('expired incremental cursors receive full deletion state and cannot restore purged snippets', async t => {
	const account = await Account.create({ name: 'History retention' }); const ctx = await Fixture.user('owner', account._id);
	const { library } = await Fixture.create(ctx); const record = library.snippets[0]; const old = (await Libraries.download(ctx, 0)).cursor;
	let target = { type: 'snippet', id: record.id, library: library._id, revision: record.revision };
	let body = { target, action: 'trash' };
	const trashed = await Libraries.mutate(ctx, randomUUID(), body, (fresh, session) => Libraries.trashAction(fresh, target, 'trash', session));
	target = { ...target, revision: trashed.library.records.find(row => row.id === record.id).revision }; body = { target, action: 'purge' };
	await Libraries.mutate(ctx, randomUUID(), body, (fresh, session) => Libraries.trashAction(fresh, target, 'purge', session));
	const deleted = await Libraries.download(ctx, old); assert.ok(deleted.tombstones.some(row => row.id === record.id));
	const history = Support.changeHistory; Support.changeHistory = 2; t.after(() => { Support.changeHistory = history; });
	for (let index = 0; index < 3; index++) await mongoose.connection.transaction(session => Support.change(ctx.account, library._id, 'snippets', session));
	assert.ok(await Change.countDocuments({ account: ctx.account }) <= 2);
	// A retried callback must still compare the original client cursor with the history floor.
	const transaction = mongoose.connection.transaction.bind(mongoose.connection);
	const retry = t.mock.method(mongoose.connection, 'transaction', async (read, options) => {
		await transaction(read, options);
		return transaction(read, options);
	}, { times: 1 });
	const snapshot = await Libraries.download(ctx, old);
	retry.mock.restore();
	assert.equal(snapshot.resync, true); assert.ok(snapshot.libraries.some(row => row._id === library._id)); assert.ok(snapshot.tombstones.some(row => row.id === record.id));
	assert.deepEqual((await Libraries.download(ctx, snapshot.cursor)).tombstones, []);
	await assert.rejects(Fixture.upload(ctx, snapshot.libraries.find(row => row._id === library._id), [{ id: record.id, base_revision: record.revision, value: { trigger: record.trigger, replace: 'Old offline edit' } }]), error => error.status === 410);
	await Account.updateOne({ _id: ctx.account }, { $unset: { sync_history_version: 1, sync_floor: 1 } });
	await Snippet.updateOne({ library: library._id, id: record.id }, { $unset: { purge_sequence: 1 } });
	const legacy = await Libraries.download(ctx, snapshot.cursor); assert.equal(legacy.resync, true); assert.ok(legacy.tombstones.some(row => row.id === record.id));
});

test('moves and draft uploads check the reviewed destination sharing without pinning unrelated edits', async () => {
	const account = await Account.create({ name: 'Sharing review' });
	const ctx = await Fixture.user('owner', account._id);
	const member = await Fixture.user('member', account._id);
	const { library: source } = await Fixture.create(ctx);
	let { library: destination } = await Fixture.create(ctx, 'matches: []');
	const move = { action: 'move', source_library: source._id, destination_library: destination._id, destination_audience: destination.audience, items: source.snippets.map(row => ({ id: row.id, base_revision: row.revision })) };
	const upload = { base_revision: destination.revision, destination_audience: destination.audience, changes: [{ id: randomUUID(), base_revision: null, value: { trigger: 'draft', replace: 'Private draft' } }] };
	const send = () => Libraries.mutate(ctx, randomUUID(), move, (actor, session) => Libraries.batch(actor, move, session));
	assert.equal(move.destination_audience, 'personal');
	({ library: destination } = await Fixture.settings(ctx, destination, {}));
	await assert.rejects(send(), { status: 409, message: /sharing changed/ });
	await assert.rejects(Libraries.mutate(ctx, randomUUID(), upload, (actor, session) => Libraries.upload(actor, destination._id, upload, session)), { status: 409, message: /sharing changed/ });
	move.destination_audience = destination.audience;
	({ library: destination } = await Fixture.settings(ctx, destination, { members: [member.user] }));
	await assert.rejects(send(), { status: 409, message: /sharing changed/ });
	assert.equal(destination.snippets.length, 0);
	const group = await Group.create({ account: ctx.account, name: 'Team', users: [] });
	const groupId = String(group._id);
	({ library: destination } = await Fixture.settings(ctx, destination, { groups: [groupId] }));
	move.destination_audience = destination.audience;
	const editGroup = body => Libraries.mutate(ctx, randomUUID(), body, (actor, session) => Team.group(actor, groupId, body, session));
	const updated = await editGroup({ name: 'Team', users: [member.user], base_revision: group.revision || 0 });
	await assert.rejects(send(), { status: 409, message: /sharing changed/ });
	const audience = async () => Libraries.view(ctx, await Libraries.raw(ctx, destination._id)).audience;
	move.destination_audience = await audience();
	const promoted = await Fixture.user('member', account._id);
	const membership = await Member.findOne({ account: ctx.account, user: promoted.user }).lean();
	await Libraries.mutate(ctx, randomUUID(), { role: 'admin' }, (actor, session) => Team.member(actor, String(membership._id), { role: 'admin' }, session));
	await assert.rejects(send(), { status: 409, message: /sharing changed/ });
	move.destination_audience = await audience();
	await editGroup({ name: 'Renamed', users: [member.user], base_revision: updated.group.revision });
	assert.deepEqual((await send()).moved, source.snippets.map(row => row.id));
});

test('mixed uploads identify just the conflicted snippets on first delivery and replay', async () => {
	const { library } = await Fixture.create(Fixture.owner);
	const [a, b] = library.snippets;
	await Fixture.upload(Fixture.owner, library, [Fixture.change(a, 'Peer')]);
	const changes = [Fixture.change(a, 'Offline'), Fixture.change(b, 'Accepted')];
	const op = randomUUID();
	for (let i = 0; i < 2; i++) {
		const result = await Fixture.upload(Fixture.owner, library, changes, op);
		assert.equal(result.conflicts.length, 1);
		assert.deepEqual(result.conflict_snippets, [a.id]);
		assert.equal(result.library.snippets.find(row => row.id === b.id).replace, 'Accepted');
	}
});

test('unresolved drafts stay within their editor audience across sharing, group and admin changes', async () => {
	const account = await Account.create({ name: 'Private drafts' });
	const owner = await Fixture.user('owner', account._id);
	const reader = await Fixture.user('member', account._id);
	const group = await Group.create({ account: account._id, name: 'Editors', users: [] });
	const groups = [String(group._id)];
	let { library } = await Fixture.create(owner);
	({ library } = await Fixture.settings(owner, library, { groups }));
	const change = Fixture.change(library.snippets[0], 'Draft');
	await Fixture.upload(owner, library, [Fixture.change(library.snippets[0], 'Peer')]);
	const conflict = await Fixture.upload(owner, library, [change]);
	const blocked = { status: 409, message: /Resolve conflicts/ };
	await assert.rejects(Fixture.settings(owner, conflict.library, { groups, members: [reader.user] }), blocked);
	const add = { name: group.name, users: [reader.user], base_revision: group.revision || 0 };
	await assert.rejects(Libraries.mutate(owner, randomUUID(), add, (ctx, session) => Team.group(ctx, groups[0], add, session)), blocked);
	const member = await Member.findOne({ account: account._id, user: reader.user }).lean();
	const promote = { role: 'admin' };
	await assert.rejects(Libraries.mutate(owner, randomUUID(), promote, (ctx, session) => Team.member(ctx, String(member._id), promote, session)), blocked);
	const shared = await Fixture.settings(owner, conflict.library, { members: [reader.user], editable: false });
	assert.equal((await Libraries.download(await Support.context(reader.user, reader.account), 0)).conflicts.length, 0);
	const resolve = { base_revision: shared.library.revision, choice: 'server' };
	await Libraries.mutate(owner, randomUUID(), resolve, (ctx, session) => Libraries.resolve(ctx, conflict.conflicts[0], resolve, session));
	await Fixture.settings(owner, shared.library, { members: [reader.user] });
});

test('regular creates and new readers cannot exceed 256 active libraries', async () => {
	const account = await Account.create({ name: 'Library count' });
	const owner = await Fixture.user('owner', account._id);
	const reader = await Fixture.user('member', account._id);
	const { library } = await Fixture.create(owner);
	await Library.insertMany(Array.from({ length: 256 }, (_, i) => ({ account: account._id, creator: reader.user, state: 'active', revision: 1, name: 'Library ' + i })));
	await assert.rejects(Fixture.create(reader, 'matches: []'), /Active libraries exceed/);
	await assert.rejects(Fixture.settings(owner, library, { members: [reader.user], editable: false }), /Active libraries exceed/);
	assert.equal(await Library.countDocuments({ creator: reader.user }), 256);
	assert.equal((await Libraries.get(owner, library._id)).shared, false);
});

test('ordinary edits enforce aggregate bytes for each reader and measure older libraries', async () => {
	const account = await Account.create({ name: 'Reader capacity' });
	const owner = await Fixture.user('owner', account._id);
	const reader = await Fixture.user('member', account._id);
	let { library } = await Fixture.create(owner);
	({ library } = await Fixture.settings(owner, library, { members: [reader.user], editable: false }));
	const others = await Library.insertMany(Array.from({ length: 8 }, (_, i) => ({ account: account._id, creator: reader.user, state: 'active', revision: 1, engine_bytes: 1048576 - 1024, name: 'Library ' + i })));
	await assert.rejects(Fixture.upload(owner, library, [Fixture.change(library.snippets[0], 'x'.repeat(10000))]), /Active snippets exceed/);
	await Library.updateOne({ _id: others[0]._id }, { $unset: { engine_bytes: 1 } });
	const result = await Fixture.upload(owner, library, [Fixture.change(library.snippets[0], 'x'.repeat(10000))]);
	assert.equal(result.library.revision, library.revision + 1);
	assert.equal((await Library.findById(others[0]._id).lean()).engine_bytes, 2);
});

test('an oversized legacy account can shrink a library with an unknown prior size', async () => {
	const account = await Account.create({ name: 'Legacy account' });
	const owner = await Fixture.user('owner', account._id);
	const { library } = await Fixture.create(owner);
	await Library.updateOne({ _id: library._id }, { $unset: { engine_bytes: 1 } });
	await Library.insertMany(Array.from({ length: 8 }, (_, i) => ({ account: account._id, creator: owner.user, state: 'active', revision: 1, engine_bytes: 1048576, name: 'Legacy ' + i })));
	const result = await Fixture.upload(owner, library, [Fixture.change(library.snippets[0], 'A')]);
	assert.equal(result.library.revision, library.revision + 1);
	await assert.rejects(Fixture.upload(owner, result.library, [Fixture.change(result.library.snippets[0], 'Growth')]), /Active snippets exceed/);
});

test('unsharing by another admin commits, returns only the access removal and safely replays', async () => {
	const { library } = await Fixture.create(Fixture.member);
	const { library: shared } = await Fixture.settings(Fixture.member, library, { editable: false });
	const body = { name: shared.name, base_revision: shared.revision, shared: false, editable: false, members: [], groups: [] };
	const operation = randomUUID();
	const disable = () => Libraries.mutate(Fixture.admin, operation, body, (ctx, session) => Libraries.settings(ctx, shared._id, body, session));
	const expected = { access_removed: { id: shared._id, revision: shared.revision + 1 } };
	assert.deepEqual(await disable(), expected);
	await assert.rejects(Libraries.get(Fixture.admin, shared._id), { status: 404 });
	const current = await Libraries.get(Fixture.member, shared._id);
	assert.equal(current.shared, false);
	assert.equal(current.revision, shared.revision + 1);
	assert.equal(current.snippets.length, library.snippets.length);
	assert.deepEqual(await disable(), expected);
});

test('a web receipt keeps the committed snippet revision even when the latest library has advanced', async () => {
	const ctx = Fixture.owner;
	const { library } = await Fixture.create(ctx);
	const snippet = library.snippets[0];
	const body = { operation_id: randomUUID(), base_revision: library.revision, changes: [Fixture.change(snippet, 'First revision')] };
	const req = { ctx, body, method: 'POST', route: { path: '/api/v2/libraries/:id/snippets' }, params: { id: library._id } };
	const result = await Libraries.mutateV2(req, (fresh, session) => Libraries.upload(fresh, library._id, body, session));
	const edited = result.library.snippets.find(item => item.id === snippet.id);
	await Fixture.upload(ctx, result.library, [Fixture.change(edited, 'Newer revision')]);
	const receipt = await Libraries.receipt(ctx, (await Libraries.operation(ctx, body.operation_id)).result);
	assert.equal(receipt.saved_revision, edited.revision);
	assert.equal(receipt.library.snippets.find(item => item.id === snippet.id).revision, edited.revision + 1);
});

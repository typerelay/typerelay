import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { PublicApi } from '../api/public.js';
import { Team } from '../services/team.js';
import { Group, Member, User, Library, Operation } from '../model/index.js';
import { Libraries } from '../services/libraries.js';
import { Yaml } from '../services/support.js';

test('YAML helper decodes split UTF-8 and limits output bytes', async t => {
	const yaml = '日😺';
	const output = Buffer.from(JSON.stringify({ yaml }));
	const oversized = Buffer.from(JSON.stringify({ yaml: '日'.repeat(Math.ceil(16 * 1048576 / 3)) }));
	const responses = [[output.subarray(0, 10), output.subarray(10, 13), output.subarray(13)], [oversized]];
	const kill = t.mock.fn();
	const spawn = t.mock.method(childProcess, 'spawn', () => {
		const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill });
		child.stdin.on('finish', () => {
			for (const chunk of responses.shift()) child.stdout.write(chunk);
			child.emit('close', 0);
		});
		return child;
	});
	syncBuiltinESMExports();
	try {
		assert.deepEqual(await Yaml.export([]), { yaml });
		assert.equal(kill.mock.callCount(), 0);
		await assert.rejects(Yaml.export([]), { status: 422, message: 'YAML helper output too large' });
		assert.equal(kill.mock.callCount(), 1);
	} finally {
		spawn.mock.restore();
		syncBuiltinESMExports();
	}
});

test('single and bulk Trash actions reject a mismatched library target before loading records', async t => {
	const library = '1'.repeat(24);
	const valid = { type: 'library', id: library, library, revision: 1 };
	const invalid = { ...valid, id: '2'.repeat(24) };
	for (const method of ['raw', 'get']) t.mock.method(Libraries, method, () => assert.fail('looked up a Trash item'));
	t.mock.method(Library, 'find', () => assert.fail('looked up Trash items'));
	const expected = { status: 400, message: 'Library Trash target IDs must match' };
	for (const action of ['trash', 'restore', 'purge']) await assert.rejects(Libraries.trashAction({}, invalid, action), expected);
	await assert.rejects(Libraries.empty({}, [valid, invalid]), expected);
});

test('public API search matches both the default and personal abbreviation', async t => {
	const snippet = { id: 'one', trigger: 'default', effective_trigger: 'personal', title: 'Heading', content: { text: 'Snippet body' } };
	t.mock.method(Libraries, 'list', async () => [{ name: 'Shared library', snippets: [snippet] }]);
	for (const q of ['DEFAULT', 'PERSONAL', 'heading', 'body']) {
		const result = await PublicApi.run('search_snippets', {}, {}, null, { q });
		assert.deepEqual(result.items, [{ ...snippet, library_name: 'Shared library' }]);
	}
});

test('public operation lookup ignores expired receipts and preserves scope checks', async t => {
	const ctx = { account: 'account', user: 'user', scopes: ['content:read'] };
	const result = { api_scope: 'content:write' };
	let expires = new Date(0);
	t.mock.method(Operation, 'findOne', filter => {
		const { expires: condition, ...identity } = filter;
		assert.deepEqual(identity, { account: ctx.account, user: ctx.user, operation: 'operation' });
		assert.ok(condition.$not.$lte instanceof Date);
		return { lean: async () => expires > condition.$not.$lte ? { result } : null };
	});
	const receipt = t.mock.method(Libraries, 'receipt', async (actor, stored) => { assert.equal(stored, result); return { revision: 1 }; });
	const lookup = () => PublicApi.run('get_operation', ctx, { id: 'operation' });
	assert.equal(await Libraries.operation(ctx, 'operation'), null);
	assert.deepEqual(await lookup(), { found: false });
	expires = new Date(Date.now() + 60000);
	await assert.rejects(lookup(), { status: 403, message: 'Required scope: content:write' });
	assert.equal(receipt.mock.callCount(), 0);
	ctx.scopes.push('content:write');
	assert.deepEqual(await lookup(), { found: true, revision: 1 });
});

test('team list matches profiles once by id and preserves membership order', async t => {
	let reads = 0;
	const members = Array.from({ length: 1000 }, (_, user) => ({ user }));
	const users = members.slice(1).reverse().map(({ user }) => ({ get _id() { reads++; return String(user); }, name: String(user) }));
	t.mock.method(Member, 'find', () => ({ lean: () => members }));
	t.mock.method(User, 'find', () => ({ select: () => ({ lean: () => users }) }));
	t.mock.method(Group, 'find', () => ({ lean: () => [] }));
	const result = await Team.list({ role: 'member' });
	assert.equal(result.members[0].profile, undefined);
	assert.equal(result.members[1].profile.name, '1');
	assert.equal(result.members.at(-1).profile.name, '999');
	assert.equal(reads, users.length);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { Assets } from '../services/assets.js';

test('animated GIF normalization and sync acceptance use per-frame height and preserve frames', async t => {
	t.mock.method(Assets, 'save', async (ctx, asset) => asset);
	const raw = Buffer.alloc(100 * 100 * 30 * 3);
	for (let frame = 0; frame < 30; frame++) raw.fill(frame * 8, frame * 100 * 100 * 3, (frame + 1) * 100 * 100 * 3);
	const input = await sharp(raw, { raw: { width: 100, height: 3000, channels: 3, pageHeight: 100 } }).gif().toBuffer();
	const normalized = await Assets.normalize(input);
	assert.equal(normalized.height, 100);
	assert.equal(normalized.width, 100);
	assert.equal(normalized.animated, true);
	assert.deepEqual(normalized.data, input);
	const accepted = await Assets.accept({}, normalized.data, normalized.id);
	assert.deepEqual(accepted, normalized);
	assert.equal((await sharp(accepted.data, { animated: true }).metadata()).pages, 30);
	await assert.rejects(Assets.accept({}, input, '0'.repeat(64)), /hash does not match/);
	const truncated = input.subarray(0, -25);
	assert.equal((await sharp(truncated, { animated: true }).metadata()).pages, 30);
	await assert.rejects(Assets.accept({}, truncated, Assets.id(truncated)), error => error.status === 422);
	await assert.rejects(Assets.normalize(truncated), error => error.status === 422);
});

test('oversized GIF frames are rejected before saving on normalization and sync', async () => {
	for (const [width, height] of [[2049, 1], [1, 2049]]) {
		const raw = Buffer.alloc(width * height * 2 * 3); raw.fill(255, width * height * 3);
		const input = await sharp(raw, { raw: { width, height: height * 2, channels: 3, pageHeight: height } }).gif().toBuffer();
		await assert.rejects(Assets.normalize(input), /Animated image dimensions/);
		await assert.rejects(Assets.accept({}, input), /Invalid normalized image dimensions/);
	}
});

test('sync validates the image pixels before saving a matching hash', async t => {
	const input = await sharp({ create: { width: 12, height: 12, channels: 4, background: '#125544' } }).png().toBuffer();
	const truncated = input.subarray(0, input.indexOf(Buffer.from('IDAT')) + 8);
	assert.equal((await sharp(truncated).metadata()).height, 12);
	const save = t.mock.method(Assets, 'save', async () => assert.fail('Invalid pixels reached storage'));
	await assert.rejects(Assets.accept({}, truncated, Assets.id(truncated)), error => error.status === 422);
	assert.equal(save.mock.callCount(), 0);
});

test('sync source metadata merges only into visible assets and rejects malformed input', async t => {
	const { AccountAccess } = await import('../services/account_access.js');
	const { SnippetAsset } = await import('../model/index.js');
	const id = 'a'.repeat(64); const session = {}; const ctx = { account: 'account', user: 'b'.repeat(24) }; const sources = ['https://example.test/one.png', 'https://example.test/two.png']; const stored = new Set([sources[0]]);
	t.mock.method(AccountAccess, 'write', async (account, action) => { assert.equal(account, ctx.account); return action(session); });
	t.mock.method(Assets, 'visible', async (context, ids, transaction) => { assert.equal(context, ctx); assert.equal(transaction, session); assert.deepEqual(ids, [id]); return [id]; });
	const incoming = change => change[0].$set['sources_by_user.' + ctx.user + '.urls'].$slice[0].$concatArrays[1].$filter.input.$literal;
	const update = t.mock.method(SnippetAsset, 'updateOne', async (filter, change, options) => { assert.deepEqual(filter, { account: ctx.account, id }); assert.equal(options.session, session); assert.equal(options.updatePipeline, true); for (const source of incoming(change)) stored.add(source); return { matchedCount: 1 }; });
	await Assets.mergeSources(ctx, id, sources);
	await Assets.mergeSources(ctx, id, sources);
	await Assets.mergeSources(ctx, id, [sources[1], sources[1]]);
	assert.deepEqual(incoming(update.mock.calls.at(-1).arguments[1]), [sources[1]]);
	assert.deepEqual([...stored], sources);
	for (const invalid of [null, 'url', [3], ['x'.repeat(65536)], ['ftp://example.test/a.png'], ['https://example.test/' + 'x'.repeat(2048)], Array.from({ length: 11 }, (_, index) => 'https://example.test/' + index)]) await assert.rejects(Assets.mergeSources(ctx, id, invalid), /Image sources must be/);
	assert.equal(update.mock.callCount(), 3);
	t.mock.method(Assets, 'visible', async () => []);
	await assert.rejects(Assets.mergeSources(ctx, id, sources), error => error.status === 404);
	assert.equal(update.mock.callCount(), 3);
});

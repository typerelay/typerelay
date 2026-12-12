import { test } from 'node:test';
import assert from 'node:assert/strict';

test('keyboard claim stays disabled in Google Docs frames and the popup cannot request insertion', async () => {
	let listener;
	globalThis.chrome = {
		storage: { local: { get: async () => ({}) } },
		runtime: { onMessage: { addListener: value => { listener = value; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
		alarms: { onAlarm: { addListener() {} } },
		tabs: { onUpdated: { addListener() {} } },
	};
	await import('../worker.js?insertion-test');
	const send = (message, sender = {}) => new Promise(resolve => listener(message, sender, resolve));
	const result = await send({ type: 'claim' }, { url: 'about:blank', tab: { id: 7, url: 'https://docs.google.com/document/d/example/edit' }, frameId: 3 });
	assert.deepEqual(result, { ok: true, value: { verified: false } });
	for (const type of ['insert', 'focus']) assert.deepEqual(await send({ type }), { ok: false, error: 'Unknown request' });
});

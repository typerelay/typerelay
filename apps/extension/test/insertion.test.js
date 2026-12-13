import { test } from 'node:test';
import assert from 'node:assert/strict';

test('only eligible keyboard claims use the native bridge', async () => {
	let listener;
	let onBridgeMessage;
	const bridgeConnections = [];
	const bridgeMessages = [];
	globalThis.chrome = {
		storage: { local: { get: async () => ({}) }, session: { get: async () => ({}) } },
		runtime: {
			onMessage: { addListener: value => { listener = value; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} },
			getPlatformInfo: async () => ({ os: 'mac' }),
			connectNative: name => {
				bridgeConnections.push(name);
				return {
					onMessage: { addListener: value => { onBridgeMessage = value; } }, onDisconnect: { addListener() {} },
					postMessage: message => { bridgeMessages.push(message); queueMicrotask(() => onBridgeMessage({ sequence: message.sequence, ok: true })); },
				};
			},
		},
		alarms: { onAlarm: { addListener() {} } },
		tabs: { onUpdated: { addListener() {} } },
	};
	await import('../dist/worker.js');
	const send = (message, sender = {}) => new Promise(resolve => listener(message, sender, resolve));
	const status = await send({ type: 'status' });
	assert.equal(status.ok, true);
	assert.equal(status.value.platform, 'mac');
	assert.deepEqual(bridgeConnections, []);
	const result = await send({ type: 'claim' }, { url: 'about:blank', tab: { id: 7, url: 'https://docs.google.com/document/d/example/edit' }, frameId: 3 });
	assert.deepEqual(result, { ok: true, value: { verified: false } });
	assert.deepEqual(bridgeConnections, []);
	for (let sequence = 1; sequence <= 2; sequence++) {
		assert.deepEqual(await send({ type: 'claim' }, { tab: { url: 'https://example.test' } }), { ok: true, value: { verified: true } });
		assert.deepEqual(bridgeMessages.at(-1), { sequence, active: true });
	}
	assert.deepEqual(bridgeConnections, ['com.typerelay.bridge']);
	for (const type of ['insert', 'focus']) assert.deepEqual(await send({ type }), { ok: false, error: 'Unknown request' });
});

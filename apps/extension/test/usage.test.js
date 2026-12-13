import test from 'node:test';
import assert from 'node:assert/strict';
import { Usage } from '../usage.js';

test('offline usage survives retry and stays bound to the originating identity', async () => {
	const identity = { server: 'https://example.test', account: 'one', user: 'owner' }; const state = { statisticsIdentity: identity }; let online = false; const sent = [];
	globalThis.chrome = { storage: { local: { async get(key) { return key === null ? { ...state } : Object.fromEntries([key].flat().map(key => [key, state[key]])); }, async set(values) { Object.assign(state, values); }, async remove(keys) { for (const key of keys) delete state[key]; } } } };
	try {
		const usage = new Usage(async request => { if (!online) throw new Error('offline'); const body = JSON.parse(request.options.body); sent.push(body); return { async json() { return { accepted: body.events.map(event => event.event_id), discarded: [] }; } }; }, () => identity.server);
		const event = { event_id: 'one-event', identity, library: 'library', characters: 10 };
		await usage.record(event); await usage.flush().catch(() => undefined); assert(state['usage-one-event']);
		state.statisticsIdentity = { ...identity, user: 'another' }; online = true; await usage.flush(); assert.equal(sent.length, 0); assert(state['usage-one-event']);
		state.statisticsIdentity = identity; await usage.flush(); assert.equal(sent.length, 1); assert.equal(sent[0].identity.user, 'owner'); assert.equal(state['usage-one-event'], undefined);
		await usage.flush(); assert.equal(sent.length, 1);
	} finally { delete globalThis.chrome; }
});

test('identity retention deletes only usage from other identities', async () => {
 const identity={server:'https://example.test',account:'one',user:'owner'};
 const state={'usage-old':{identity:{...identity,account:'two'}},'usage-current':{identity},tokens:{access_token:'secret'}};
 globalThis.chrome={storage:{local:{get:async keys=>keys === null ? { ...state } : Object.fromEntries(keys.map(key => [key, state[key]])),remove:async keys=>{for(const key of keys)delete state[key];}}}};
 try { const usage=new Usage(()=>{},()=>identity.server);await usage.retain(identity);assert.equal(state['usage-old'],undefined);assert(state['usage-current']);await usage.retain(null);assert.equal(state['usage-current'],undefined);assert(state.tokens); }
 finally {delete globalThis.chrome;}
});


test('usage uploads and retention only load key batches for queued events', async () => {
	const identity = { server: 'https://example.test', account: 'one', user: 'owner' };
	const state = { items: [{ secret: 'offline snippet' }], statisticsIdentity: identity, 'usage-old': { identity: { ...identity, account: 'old' } } };
	for (let index = 0; index < 205; index++) state['usage-' + index] = { identity, event_id: String(index) };
	const reads = [], sent = [];
	globalThis.chrome = { storage: { local: {
		getKeys: async () => Object.keys(state),
		get: async keys => {
			assert.ok(keys);
			const selected = [keys].flat();
			assert.ok(selected.length <= 101);
			assert.ok(selected.every(key => key === 'statisticsIdentity' || key.startsWith('usage-')));
			reads.push(selected);
			return Object.fromEntries(selected.map(key => [key, state[key]]));
		},
		remove: async keys => { for (const key of keys) delete state[key]; },
	} } };
	try {
		const usage = new Usage(async ({ options }) => {
			const { events } = JSON.parse(options.body);
			sent.push(events.length);
			return Response.json({ accepted: events.map(event => event.event_id), discarded: [] });
		}, () => identity.server);
		await usage.retain(identity);
		assert.equal(state['usage-old'], undefined);
		assert.deepEqual(reads.map(batch => batch.length), [100, 100, 6]);
		await usage.flush();
		assert.deepEqual(sent, [100, 100, 5]);
		assert.deepEqual(Object.keys(state), ['items', 'statisticsIdentity']);
	} finally { delete globalThis.chrome; }
});

for (const failure of [false, true]) test(`usage recorded during ${failure ? 'a failed' : 'an active'} upload is preserved`, async () => {
	const identity = { server: 'https://example.test', account: 'one', user: 'owner' };
	const state = { statisticsIdentity: identity };
	const started = Promise.withResolvers();
	const release = Promise.withResolvers();
	const sent = [];
	globalThis.chrome = { storage: { local: {
		getKeys: async () => Object.keys(state),
		get: async keys => Object.fromEntries([keys].flat().map(key => [key, state[key]])),
		set: async values => Object.assign(state, values),
		remove: async keys => { for (const key of keys) delete state[key]; },
	} } };
	try {
		const usage = new Usage(async ({ options }) => {
			const { events } = JSON.parse(options.body);
			const ids = events.map(event => event.event_id);
			sent.push(ids);
			if (sent.length === 1) { started.resolve(); await release.promise; }
			return Response.json({ accepted: [...ids, 'late'], discarded: [] });
		}, () => identity.server);
		await usage.record({ event_id: 'first', identity, library: 'library' });
		await started.promise;
		await usage.record({ event_id: 'late', identity, library: 'library' });
		const flushing = usage.flush();
		if (failure) {
			release.reject(Error('offline'));
			await assert.rejects(flushing, /offline/);
			assert.deepEqual(sent, [['first']]);
			assert.ok(state['usage-first']);assert.ok(state['usage-late']);
			await usage.flush();
			assert.deepEqual(sent, [['first'], ['first', 'late']]);
		} else {
			release.resolve();await flushing;
			assert.deepEqual(sent, [['first'], ['late']]);
		}
		assert.deepEqual(Object.keys(state), ['statisticsIdentity']);
	} finally { delete globalThis.chrome; }
});

test('late usage acknowledgements cannot remove events for a different identity', async () => {
	const original = { server: 'https://example.test', account: 'one', user: 'owner' };
	const next = { ...original, account: 'two' };
	const state = { statisticsIdentity: original, 'usage-event': { identity: original, event_id: 'event' } };
	const started = Promise.withResolvers();
	const release = Promise.withResolvers();
	globalThis.chrome = { storage: { local: {
		getKeys: async () => Object.keys(state),
		get: async keys => Object.fromEntries([keys].flat().map(key => [key, state[key]])),
		remove: async keys => { for (const key of keys) delete state[key]; },
	} } };
	try {
		const usage = new Usage(async () => { started.resolve(); await release.promise; return Response.json({ accepted: ['event'], discarded: [] }); }, () => original.server);
		const uploading = usage.flush();await started.promise;
		state.statisticsIdentity = next;
		state['usage-event'] = { identity: next, event_id: 'event' };
		release.resolve();await uploading;
		assert.deepEqual(state['usage-event'].identity, next);
	} finally { delete globalThis.chrome; }
});

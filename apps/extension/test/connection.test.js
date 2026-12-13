import { test } from 'node:test';
import assert from 'node:assert/strict';

class Fixture {
	static sequence = 0;
	static deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
	static async start() {
		const fixture = new Fixture();
		fixture.data = { tokens: { device: 'device-a', account: 'account-a', access_token: 'access', refresh_token: 'refresh', expires_in: 900, obtained_at: Date.now() } };
		fixture.session = {}; fixture.cache = new Map(); fixture.requests = [];
		fixture.reads = [];
		fixture.snapshot = { protocol: 6, cursor: 1, libraries: [{ _id: 'library', name: 'Private', state: 'active', snippets: [{ id: 'snippet', state: 'active', title: 'Private', content: { type: 'plain_text', text: 'Private text' } }] }] };
		const storage = data => ({ getKeys: async () => Object.keys(data), get: async keys => { if (data === fixture.data) fixture.reads.push(keys); return keys === null ? { ...data } : Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map(key => [key, data[key]])); }, set: async values => { if (values.items) await fixture.beforeItems?.(); if (values.tokens) await fixture.beforeTokens?.(); if (Object.keys(values).some(key => key.startsWith('usage-'))) await fixture.beforeUsage?.(); Object.assign(data, values); }, remove: async keys => { if (data === fixture.session) await fixture.beforeSessionRemove?.(); for (const key of typeof keys === 'string' ? [keys] : keys) delete data[key]; } });
		globalThis.chrome = { storage: { local: storage(fixture.data), session: storage(fixture.session) }, runtime: { onMessage: { addListener: listener => { fixture.listener = listener; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, getURL: () => 'chrome-extension://fixture/', getPlatformInfo: async () => ({ os: 'cros' }) }, tabs: { onUpdated: { addListener: listener => { fixture.update = listener; } }, remove: async () => {}, query: async () => [] }, alarms: { onAlarm: { addListener: handler => { fixture.alarm = handler; } } } };
		globalThis.caches = { delete: async () => { fixture.cache.clear(); }, open: async () => ({ match: async key => fixture.cache.get(key), put: async (key, value) => { await fixture.beforeCache?.(); fixture.cache.set(key, value); }, keys: async () => [...fixture.cache.keys()].map(url => ({ url })), delete: async key => { await fixture.beforeDelete?.(); return fixture.cache.delete(key.url ?? key); } }) };
		globalThis.fetch = async (url, options) => {
			fixture.requests.push(url);
			if (url.endsWith('/oauth/token')) return fixture.tokens ? fixture.tokens() : Response.json({ access_token: 'renewed', refresh_token: 'renewed-refresh', expires_in: 900 });
			if (url.endsWith('/connection')) return fixture.revoke ? fixture.revoke(options, url) : Response.json({ disconnected: true });
			if (url.includes('/sync?')) return fixture.response ? fixture.response() : Response.json(fixture.snapshot);
			if (url.includes('/assets/') && (fixture.assetError === true || url.endsWith('/' + fixture.assetError))) {
				if (!fixture.assetStatus) throw new TypeError('Download failed');
				return Response.json({ error: 'Download failed' }, { status: fixture.assetStatus });
			}
			if (url.includes('/api/v2/ai/')) return fixture.ai?.(url, options) ?? Response.json({});
			if (url.includes('/assets/')) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
			throw new Error(url);
		};
		await import(`../worker.js?connection-test=${++Fixture.sequence}`);
		return fixture;
	}
	send(type, data = {}) { return new Promise(resolve => this.listener({ type, ...data }, { url: 'chrome-extension://fixture/options.html' }, resolve)); }
	async signedOut() {
		assert.equal(this.data.tokens, undefined);
		assert.equal(this.data.items, undefined);
		assert.equal(this.cache.size, 0);
		assert.deepEqual((await this.send('snapshot')).value.items, []);
		assert.equal((await this.send('prepare', { id: 'snippet' })).ok, false);
	}
}

for (const stage of ['response', 'storage', 'cache']) test(`disconnect invalidates a sync delayed at ${stage}`, async () => {
	const fixture = await Fixture.start();
	const reached = Fixture.deferred(); const release = Fixture.deferred();
	const pause = async () => { reached.resolve(); await release.promise; };
	if (stage === 'response') fixture.response = async () => { await pause(); return Response.json(fixture.snapshot); };
	if (stage === 'storage') fixture.beforeItems = pause;
	if (stage === 'cache') { fixture.snapshot.libraries[0].snippets[0].content.assets = ['a'.repeat(64)]; fixture.beforeCache = pause; }
	const syncing = fixture.send('sync');
	await reached.promise;
	const disconnecting = fixture.send('disconnect');
	if (stage === 'response') { assert.equal((await disconnecting).ok, true); await fixture.signedOut(); }
	else await new Promise(resolve => setImmediate(resolve));
	release.resolve();
	assert.equal((await disconnecting).ok, true);
	await syncing;
	await fixture.signedOut();
});

test('concurrent sync requests share one snapshot instead of overwriting newer data', async () => {
	const fixture = await Fixture.start(); const reached = Fixture.deferred(); const release = Fixture.deferred();
	fixture.response = async () => { reached.resolve(); await release.promise; return Response.json(fixture.snapshot); };
	const first = fixture.send('sync'); await reached.promise; const second = fixture.send('sync');
	release.resolve();
	assert.equal((await first).ok, true); assert.equal((await second).ok, true);
	assert.equal(fixture.requests.filter(url => url.includes('/sync?')).length, 1);
});

for (const reconnect of ['pending', 'complete']) test(`a delayed disconnect leaves a ${reconnect} reconnect intact`, async () => {
	const fixture = await Fixture.start();
	const reached = Fixture.deferred(); const release = Fixture.deferred();
	const headers = [];
	fixture.revoke = async options => {
		headers.push(options.headers.Authorization);
		if (headers.length === 1) { reached.resolve(); await release.promise; return Response.json({}, { status: 401 }); }
		return Response.json({});
	};
	fixture.tokens = async () => Response.json({ access_token: 'renewed-old', expires_in: 900 });
	fixture.session.browserAuthError = 'Old error';
	const disconnecting = fixture.send('disconnect');
	await reached.promise;
	await fixture.signedOut();
	assert.equal(fixture.session.browserAuthError, undefined);
	let authorize;
	chrome.tabs.create = async ({ url }) => { authorize = new URL(url); };
	assert.equal((await fixture.send('connect')).ok, true);
	const state = authorize.searchParams.get('state');
	fixture.tokens = async () => Response.json({ access_token: 'new-account', expires_in: 900, account: 'new' });
	if (reconnect === 'complete') {
		const synced = Fixture.deferred();
		fixture.beforeItems = () => synced.resolve();
		fixture.update(1, { url: `https://app.typerelay.com/oauth/browser-callback?state=${state}&code=code` });
		await synced.promise;
		await new Promise(resolve => setImmediate(resolve));
	}
	fixture.session.browserAuthError = 'New error';
	fixture.tokens = async () => Response.json({ access_token: 'renewed-old', expires_in: 900 });
	release.resolve();
	assert.equal((await disconnecting).ok, true);
	assert.deepEqual(headers, ['Bearer access', 'Bearer renewed-old']);
	assert.equal(fixture.session.browserAuthError, 'New error');
	if (reconnect === 'pending') assert.equal(fixture.session.browserAuth.state, state);
	else {
		assert.equal(fixture.data.tokens.access_token, 'new-account');
		assert.equal(fixture.data.account, 'new');
		assert.equal(fixture.data.items[0].id, 'snippet');
	}
});

test('a sync started during local disconnect cleanup cannot repopulate the cache', async () => {
	const fixture = await Fixture.start();
	const clearing = Fixture.deferred(); const finishClear = Fixture.deferred();
	const syncing = Fixture.deferred(); const finishSync = Fixture.deferred();
	fixture.beforeSessionRemove = async () => { clearing.resolve(); await finishClear.promise; };
	fixture.response = async () => { syncing.resolve(); await finishSync.promise; return Response.json(fixture.snapshot); };
	const logout = fixture.send('disconnect'); await clearing.promise;
	const sync = fixture.send('sync'); await syncing.promise;
	finishClear.resolve();
	assert.equal((await logout).ok, true);
	finishSync.resolve();
	assert.equal((await sync).ok, false);
	await fixture.signedOut();
});

for (const status of [200, 401]) test(`old token refresh (${status}) cannot restore or clear a later connection`, async () => {
	const fixture = await Fixture.start(); const reached = Fixture.deferred(); const release = Fixture.deferred();
	fixture.data.tokens.obtained_at = 0;
	const revocations = [];
	fixture.revoke = async (options, url) => { revocations.push([url, options.headers.Authorization]); return Response.json({}); };
	let calls = 0;
	fixture.tokens = async () => {
		if (++calls === 1) {
			reached.resolve(); await release.promise;
			return Response.json(status === 200 ? { access_token: 'old', refresh_token: 'rotated', expires_in: 900 } : { error: 'Expired' }, { status });
		}
		return status === 200 ? Response.json({ error: 'Refresh token already rotated' }, { status: 401 }) : Response.json({ access_token: 'logout', refresh_token: 'logout', expires_in: 900 });
	};
	const syncing = fixture.send('sync'); await reached.promise;
	assert.equal((await fixture.send('disconnect')).ok, true);
	chrome.permissions = { contains: async () => true };
	chrome.tabs.create = async () => {};
	assert.equal((await fixture.send('connect', { origin: 'https://other.example.test' })).ok, true);
	fixture.data.tokens = { access_token: 'new-account', expires_in: 900, obtained_at: Date.now() };
	fixture.data.items = [{ id: 'new-account-snippet' }];
	release.resolve(); await syncing;
	assert.equal(fixture.data.tokens.access_token, 'new-account');
	assert.deepEqual(fixture.data.items, [{ id: 'new-account-snippet' }]);
	const original = 'https://app.typerelay.com/api/v2/connection';
	assert.deepEqual(revocations, [[original, status === 200 ? 'Bearer old' : 'Bearer logout']]);
});

test('disconnect cancels an OAuth exchange already in flight', async () => {
	const fixture = await Fixture.start(); const reached = Fixture.deferred(); const release = Fixture.deferred();
	delete fixture.data.tokens;
	fixture.session.browserAuth = { startedAt: Date.now(), state: 'state', verifier: 'verifier', redirect: 'https://app.typerelay.com/oauth/browser-callback' };
	fixture.tokens = async () => { reached.resolve(); await release.promise; return Response.json({ access_token: 'late-login', expires_in: 900 }); };
	const revocations = [];
	fixture.revoke = async (options, url) => { revocations.push([url, options.headers.Authorization]); return Response.json({}); };
	fixture.update(1, { url: 'https://app.typerelay.com/oauth/browser-callback?state=state&code=code' });
	await reached.promise;
	assert.equal((await fixture.send('disconnect')).ok, true);
	chrome.permissions = { contains: async () => true };
	chrome.tabs.create = async () => {};
	assert.equal((await fixture.send('connect', { origin: 'https://other.example.test' })).ok, true);
	const pending = fixture.session.browserAuth;
	release.resolve();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(revocations, [['https://app.typerelay.com/api/v2/connection', 'Bearer late-login']]);
	assert.equal(fixture.session.browserAuth, pending);
	await fixture.signedOut();
});

for (const action of ['disconnect', 'cancel-connect']) test(`${action} waits for an already-started OAuth credential write before clearing it`, async () => {
	const fixture = await Fixture.start(); const reached = Fixture.deferred(); const release = Fixture.deferred();
	delete fixture.data.tokens;
	fixture.session.browserAuth = { startedAt: Date.now(), state: 'state', verifier: 'verifier', redirect: 'https://app.typerelay.com/oauth/browser-callback' };
	const revocations = [];
	fixture.revoke = async options => { revocations.push([options.method, options.headers.Authorization]); return Response.json({}); };
	fixture.beforeTokens = async () => { reached.resolve(); await release.promise; };
	fixture.update(1, { url: 'https://app.typerelay.com/oauth/browser-callback?state=state&code=code' });
	await reached.promise;
	const cancelling = fixture.send(action);
	await new Promise(resolve => setImmediate(resolve));
	release.resolve();
	assert.equal((await cancelling).ok, true);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(revocations, [['DELETE', 'Bearer renewed']]);
	await fixture.signedOut();
});

test('an old denied sync does not clear a new connection', async () => {
	const fixture = await Fixture.start(); const reached = Fixture.deferred(); const release = Fixture.deferred();
	fixture.response = async () => { reached.resolve(); await release.promise; return Response.json({ error: 'Access denied' }, { status: 403 }); };
	const syncing = fixture.send('sync'); await reached.promise;
	await fixture.send('disconnect');
	fixture.data.tokens = { access_token: 'new-account', expires_in: 900, obtained_at: Date.now() };
	release.resolve(); await syncing;
	assert.equal(fixture.data.tokens.access_token, 'new-account');
});

for (const status of [401, 403]) test(`sync ${status} clears credentials only when unauthorized`, async () => {
 const f = await Fixture.start();
 f.data.items = [{id:'cached'}]; f.data['usage-old'] = {identity:{account:'old'}};
 f.response = async () => Response.json({error:'Denied'}, {status});
 assert.equal((await f.send('sync')).ok, false);
 if (status === 401) { await f.signedOut(); assert.equal(f.data['usage-old'], undefined); }
 else { assert.equal(f.data.tokens.access_token,'access'); assert.deepEqual(f.data.items,[{id:'cached'}]); }
});

test('sync removes usage from previous identities and disconnect removes all queued usage', async () => {
 const f = await Fixture.start();
 f.snapshot.statistics_identity = {account:'new',user:'user'};
 f.data['usage-old'] = {identity:{server:'https://app.typerelay.com',account:'old',user:'user'}};
 assert.equal((await f.send('sync')).ok,true); assert.equal(f.data['usage-old'],undefined);
 f.data['usage-new'] = {identity:f.data.statisticsIdentity};
 assert.equal((await f.send('disconnect')).ok,true); assert.equal(f.data['usage-new'],undefined);
});

test('disconnect drains an in-flight usage write before deleting the old queue', async () => {
 const f=await Fixture.start(); const reached=Fixture.deferred(); const release=Fixture.deferred();
 const identity={server:'https://app.typerelay.com',account:'old',user:'user'};f.data.statisticsIdentity=identity;
 f.beforeUsage=async()=>{reached.resolve();await release.promise;};
 const recording=f.send('usage',{event:{event_id:'late',identity,library:'library'}});await reached.promise;
 const disconnecting=f.send('disconnect');await new Promise(resolve=>setImmediate(resolve));release.resolve();
 await recording;assert.equal((await disconnecting).ok,true);assert.equal(f.data['usage-late'],undefined);
});

test('an incremental permission change prunes only unreferenced cached images', async () => {
 const f = await Fixture.start();
 const [privateId, sharedId] = ['a'.repeat(64), 'b'.repeat(64)];
 const library = f.snapshot.libraries[0];
 Object.assign(library.snippets[0], { revision: 1 });
 library.snippets[0].content.assets = [privateId, sharedId];
 f.snapshot.libraries.push({ ...library, _id: 'remaining', snippets: [{ ...library.snippets[0], id: 'other', content: { assets: [sharedId] } }] });
 assert.equal((await f.send('sync')).ok, true);
 assert.equal(f.cache.size, 2);
 f.snapshot = { protocol: 6, cursor: 2, libraries: [], accessible: ['remaining'] };
 f.beforeDelete = () => { throw Error('Temporary cache failure'); };
 assert.equal((await f.send('sync')).ok, false);
 assert.deepEqual(f.data.items.map(item => item.id), ['other']);
 delete f.beforeDelete;
 assert.equal((await f.send('sync')).ok, true);
 assert.ok(f.requests.some(url => url.endsWith('/sync?cursor=1')));
 assert.ok(f.requests.some(url => url.endsWith('/sync?cursor=2')));
 assert.deepEqual([...f.cache.keys()].map(key => key.split('/').at(-1)), [sharedId]);
});

test('a failed image download preserves successful sync time and counts only usable snippets', async () => {
	const f = await Fixture.start();
	const library = f.snapshot.libraries[0];
	const entry = library.snippets[0];
	const [oldId, cachedId, readyId, failedId] = ['a', 'b', 'c', 'd'].map(value => value.repeat(64));
	entry.revision = 1; entry.content.assets = [oldId];
	library.snippets.push({ ...entry, id: 'cached', content: { assets: [cachedId] } }, { ...entry, id: 'plain', content: { text: 'Plain' } });
	assert.equal((await f.send('sync')).ok, true);
	f.data.lastSync = 1000;
	entry.revision++; entry.content.assets = [failedId];
	library.snippets.push({ ...entry, id: 'ready', content: { assets: [readyId] } });
	f.snapshot.cursor++;
	f.assetError = failedId;
	f.assetStatus = 404;
	assert.equal((await f.send('sync')).ok, false);
	const failed = (await f.send('status')).value;
	assert.equal(failed.lastSync, 1000);
	assert.ok(f.requests.findIndex(url => url.endsWith('/' + failedId)) < f.requests.findIndex(url => url.endsWith('/' + readyId)));
	assert.equal(failed.count, 3);
	assert.deepEqual([...f.cache.keys()].map(key => key.split('/').at(-1)), [cachedId, readyId]);
	assert.equal(f.data.cursor, f.snapshot.cursor);
	assert.equal(f.data.prunedAssetCursor, null);
	f.assetError = false;
	f.snapshot.libraries = [];
	assert.equal((await f.send('sync')).ok, true);
	const retried = (await f.send('status')).value;
	assert.ok(retried.lastSync > failed.lastSync);
	assert.equal(retried.count, 4);
	assert.deepEqual([...f.cache.keys()].map(key => key.split('/').at(-1)), [cachedId, readyId, failedId]);
});

test('an initial failed asset sync reports no successful sync', async () => {
	const f = await Fixture.start();
	f.snapshot.libraries[0].snippets[0].content.assets = ['a'.repeat(64)];
	f.assetError = true;
	assert.equal((await f.send('sync')).ok, false);
	const { count, lastSync } = (await f.send('status')).value;
	assert.equal(count, 0);
	assert.equal(lastSync, undefined);
});

for (const status of [undefined, 503]) test(`asset sync pauses on ${status ?? 'network failure'} and keeps completed downloads`, async () => {
	const f = await Fixture.start();
	const [ready, unavailable, later] = ['a', 'b', 'c'].map(letter => letter.repeat(64));
	const library = f.snapshot.libraries[0];
	library.snippets = [ready, unavailable, later].map((asset, index) => ({ ...library.snippets[0], id: String(index), content: { assets: [asset] } }));
	f.assetError = unavailable;
	f.assetStatus = status;
	assert.equal((await f.send('sync')).ok, false);
	assert.deepEqual(f.requests.filter(url => url.includes('/assets/')).map(url => url.split('/').at(-1)), [ready, unavailable]);
	assert.equal(f.data.offlineCount, 1);
	assert.equal(f.data.prunedAssetCursor, null);
	f.assetError = false;
	f.requests.length = 0;
	assert.equal((await f.send('sync')).ok, true);
	assert.deepEqual(f.requests.filter(url => url.includes('/assets/')).map(url => url.split('/').at(-1)), [unavailable, later]);
	assert.equal(f.data.offlineCount, 3);
});

for (const type of ['plain_text', 'code']) test(`${type} preparation reads the snippet and usage identity together once`, async () => {
	const f = await Fixture.start();
	const item = { id: 'snippet', library_id: 'library', trigger: 'text', revision: 2, content: { type, text: 'Hello' } };
	f.data.items = [item];
	f.data.statisticsIdentity = { account: 'account-a', user: 'user-a' };
	const result = await f.send('prepare', { id: item.id });
	assert.deepEqual(f.reads.filter(keys => [keys].flat().includes('items')), [['items', 'statisticsIdentity']]);
	assert.deepEqual(result.value.item, item);
	assert.deepEqual(result.value.statisticsIdentity, f.data.statisticsIdentity);
	assert.equal(result.value.rendered.text, 'Hello');
});

test('AI settings messages cannot use credentials from a different connection', async () => {
	const f = await Fixture.start();
	const old = (await f.send('status')).value.aiConnection;
	await f.send('ai-request', { path: '/settings?scope=personal', connection: old });
	assert.equal((await f.send('disconnect')).ok, true);
	f.data.tokens = { device: 'device-b', account: 'account-b', access_token: 'other', expires_in: 900, obtained_at: Date.now() };
	const current = (await f.send('status')).value.aiConnection;
	assert.notEqual(old, current);
	const rejected = await f.send('ai-request', { method: 'PATCH', path: '/settings', connection: old, body: { routes: { search: 'private' } } });
	assert.match(rejected.error, /Connection changed/);
	assert.equal(f.requests.filter(url => url.includes('/api/v2/ai/')).length, 1);
	f.ai = async (url, options) => {
		assert.equal(options.headers.Authorization, 'Bearer other');
		return Response.json({ status: { enabled: false } });
	};
	assert.equal((await f.send('ai-request', { path: '/settings', connection: current })).ok, true);
});

test('AI settings response content is discarded when the connection changes', async () => {
	const f = await Fixture.start(); const reached = Fixture.deferred(); const release = Fixture.deferred();
	const { aiConnection } = (await f.send('status')).value;
	f.ai = async () => ({ ok: true, status: 200, json: async () => { reached.resolve(); await release.promise; return { settings: { routes: { search: 'private' } } }; } });
	const pending = f.send('ai-request', { path: '/settings?scope=personal', connection: aiConnection });
	await reached.promise;
	await f.send('disconnect');
	release.resolve();
	assert.match((await pending).error, /Connection changed/);
});

test('a render finishing after disconnect cannot return private text', async t => {
	const { Runtime } = await import('../runtime.js');
	const fixture = await Fixture.start(); const reached = Fixture.deferred(); const release = Fixture.deferred();
	fixture.data.items = [{ id: 'snippet', content: { type: 'template' } }];
	t.mock.method(Runtime, 'template', async () => { reached.resolve(); await release.promise; return { text: 'Private text' }; });
	const pending = fixture.send('prepare', { id: 'snippet' });
	await reached.promise;
	assert.equal((await fixture.send('disconnect')).ok, true);
	release.resolve();
	const response = await pending;
	assert.equal(response.ok, false);
	assert.match(response.error, /Connection changed/);
	assert.equal(response.value, undefined);
});

for (const change of ['removed', 'moved', 'edited', 'unchanged']) test(`popup checks the ${change} snippet after rendering finishes`, async t => {
 const fixture = await Fixture.start();
 const { Runtime } = await import('../runtime.js');
 const reached = Fixture.deferred(); const release = Fixture.deferred();
 t.mock.method(Runtime, 'template', async () => { reached.resolve(); await release.promise; return { text: 'Private text' }; });
 const library = fixture.snapshot.libraries[0];
 Object.assign(library.snippets[0], { revision: 1, content: { type: 'template', text: 'Private text' } });
 assert.equal((await fixture.send('sync')).ok, true);
 const prepared = fixture.send('prepare', { id: 'snippet' }); await reached.promise;
 if (change === 'removed') library.snippets = [];
 if (change === 'moved') { library._id = 'another'; fixture.snapshot.accessible = ['another']; }
 if (change === 'edited') library.snippets[0].revision++;
 fixture.snapshot.cursor++;
 assert.equal((await fixture.send('sync')).ok, true);
 release.resolve();
 const result = await prepared;
 assert.equal(result.ok, change === 'unchanged');
 if (result.ok) assert.equal(result.value.rendered.text, 'Private text');
 else assert.match(result.error, /snippet changed/);
});

test('concurrent sign-in requests share one authorization tab and state', async () => {
	const fixture = await Fixture.start();
	delete fixture.data.tokens;
	const reached = Fixture.deferred(); const release = Fixture.deferred();
	const opened = [];
	chrome.tabs.create = async ({ url }) => { opened.push(new URL(url)); reached.resolve(); await release.promise; };
	const first = fixture.send('connect');
	const second = fixture.send('connect', { origin: 'https://app.typerelay.com' });
	await reached.promise;
	const competing = await fixture.send('connect', { origin: 'https://app-eu.typerelay.com' });
	assert.match(competing.error, /sign-in is already starting/);
	release.resolve();
	for (const response of await Promise.all([first, second])) assert.deepEqual(response, { ok: true, value: { pending: true } });
	assert.equal(opened.length, 1);
	assert.equal(fixture.session.browserAuth.state, opened[0].searchParams.get('state'));
});

test('both callers see a shared tab failure and can retry sign-in', async () => {
	const fixture = await Fixture.start();
	delete fixture.data.tokens;
	let attempts = 0;
	chrome.tabs.create = async () => { if (++attempts === 1) throw new Error('Tab failed to open'); };
	const responses = await Promise.all([fixture.send('connect'), fixture.send('connect')]);
	assert.deepEqual(responses.map(response => response.error), ['Tab failed to open', 'Tab failed to open']);
	assert.equal(fixture.session.browserAuth, undefined);
	assert.equal((await fixture.send('connect')).ok, true);
	assert.equal(attempts, 2);
});

test('cancelling a stalled tab creation leaves only the new sign-in pending', async () => {
	const fixture = await Fixture.start();
	delete fixture.data.tokens;
	const opened = Fixture.deferred(); const release = Fixture.deferred();
	const removed = [];
	chrome.tabs.create = async () => { opened.resolve(); await release.promise; return { id: 7 }; };
	chrome.tabs.remove = async id => { removed.push(id); };
	const old = fixture.send('connect');
	await opened.promise;
	assert.equal((await fixture.send('cancel-connect')).ok, true);
	chrome.tabs.create = async () => ({ id: 8 });
	assert.equal((await fixture.send('connect')).ok, true);
	const pending = fixture.session.browserAuth;
	release.resolve();
	assert.match((await old).error, /cancelled/);
	assert.deepEqual(removed, [7]);
	assert.equal(fixture.session.browserAuth, pending);
});

test('unrelated tab updates and duplicate callbacks do not swallow or repeat a sign-in', async () => {
	const fixture = await Fixture.start();
	delete fixture.data.tokens;
	const redirect = 'https://app.typerelay.com/oauth/browser-callback';
	fixture.session.browserAuth = { startedAt: Date.now(), state: 'state', verifier: 'verifier', redirect };
	fixture.update(1, { url: 'https://example.test/' });
	fixture.update(2, { url: redirect + '?state=old&code=old' });
	for (const id of [3, 4]) fixture.update(id, { url: redirect + '?state=state&code=code' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(fixture.requests.filter(url => url.endsWith('/oauth/token')).length, 1);
	assert.equal(fixture.data.tokens.access_token, 'renewed');
	assert.equal(fixture.session.browserAuth, undefined);
});

for (const action of ['cancel-connect', 'disconnect']) test(action + ' allows a new sign-in while the previous token request is stalled', async () => {
	const fixture = await Fixture.start();
	const reached = Fixture.deferred(); const release = Fixture.deferred();
	delete fixture.data.tokens;
	const redirect = 'https://app.typerelay.com/oauth/browser-callback';
	fixture.session.browserAuth = { startedAt: Date.now(), state: 'state', verifier: 'verifier', redirect };
	fixture.tokens = async () => { reached.resolve(); await release.promise; return Response.json({ access_token: 'late-login', expires_in: 900 }); };
	const opened = [];
	chrome.tabs.create = async ({ url }) => opened.push(url);
	fixture.update(1, { url: redirect + '?state=state&code=code' });
	await reached.promise;
	assert.equal((await fixture.send('status')).value.authPending, true);
	assert.equal((await fixture.send(action)).ok, true);
	assert.equal((await fixture.send('connect')).ok, true);
	assert.equal(opened.length, 1);
	release.resolve();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(fixture.data.tokens, undefined);
	assert.equal(fixture.session.browserAuth.state, new URL(opened[0]).searchParams.get('state'));
});

for (const background of [false, true]) test('manual sync repairs an evicted image even with an unchanged cursor, background sync ' + background, async () => {
 const f = await Fixture.start();
 const id = 'a'.repeat(64);
 f.snapshot.libraries[0].snippets[0].content.assets = [id];
 assert.equal((await f.send('sync')).ok, true);
 assert.equal(f.cache.size, 1);
 f.cache.clear();
 f.snapshot.libraries = [];
 const reached = Fixture.deferred(); const release = Fixture.deferred();
 if (background) {
  f.response = async () => { reached.resolve(); await release.promise; return Response.json(f.snapshot); };
  f.alarm({ name: 'sync' }); await reached.promise;
 }
 const manual = f.send('sync');
 await new Promise(resolve => setImmediate(resolve));
 release.resolve();
 assert.equal((await manual).ok, true);
 assert.equal(f.cache.size, 1);
 assert.equal(f.requests.filter(url => url.endsWith('/' + id)).length, 2);
 f.data.tokens.account = 'workspace';
 assert.equal((await f.send('status')).value.account, 'workspace');
});

for (const failure of ['offline', 'server', 'renewal', 'retry', 'none']) test('logout verifies remote revocation after local cleanup: ' + failure, async () => {
	const fixture = await Fixture.start();
	let attempts = 0;
	fixture.revoke = async () => {
		assert.equal(fixture.data.tokens, undefined);
		attempts++;
		if (failure === 'offline') throw Error('Offline');
		if (failure === 'server') return new Response(null, { status: 503 });
		return new Response(null, { status: attempts === 1 ? 401 : failure === 'retry' ? 503 : 204 });
	};
	if (failure === 'renewal') fixture.tokens = async () => new Response(null, { status: 503 });
	const result = await fixture.send('disconnect');
	assert.deepEqual(result.value, { disconnected: true, revoked: failure === 'none' });
	assert.equal(attempts, ['retry', 'none'].includes(failure) ? 2 : 1);
	await fixture.signedOut();
});

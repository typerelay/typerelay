import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { hostedServers } from '../../server/public/server-region.js';

const source = stripTypeScriptTypes(readFileSync(new URL('../src/auth.ts', import.meta.url), 'utf8').replace(/^import .*$/gm, '').replace('export class Auth', 'globalThis.Auth = class Auth').replaceAll('import.meta.env.BASE_URL', "'/'"));
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
 const storage = new Map([['pending', { server: 'https://old.test', state: 'expected', verifier: 'verifier', created: Date.now() }]]);
 const requests = []; const actions = []; const events = []; const revocations = []; const opened = [];
 const context = { Preview: { enabled: false }, SecureStorage: { get: async key => storage.get(key) ?? null, set: async (key, value) => storage.set(key, value), remove: async key => storage.delete(key) }, Native: { call: async action => { events.push(action); actions.push(action); }, plugin: { androidVersion: async () => ({ sdk: 34 }), authenticate: async options => { opened.push(options); return {}; }, cancelAuthentication: async () => { events.push('cancel'); } } }, Capacitor: { getPlatform: () => 'android' }, Browser: { addListener: async (_, handler) => { context.dismiss = handler; return { remove: async () => {} }; }, open: async options => { opened.push(options); context.dismiss(); }, close: async () => { events.push('close'); } }, CapacitorHttp: { post: () => new Promise(resolve => requests.push(resolve)), delete: async request => { revocations.push(request); return { status: 200 }; } }, URL, Date, console, setTimeout, clearTimeout };
 vm.createContext(context); vm.runInContext(source, context);
 return Object.assign(context, { storage, requests, actions, events, revocations, opened });
}
const tokens = { access_token: 'access', refresh_token: 'refresh', account: 'old', user: 'one', device: 'phone', expires_in: 900, obtained_at: 0 };
const callback = 'com.typerelay.mobile://oauth/callback?state=expected&code=code';

function signOutFixture() {
 const f = fixture();
 f.Auth.tokens = tokens; f.Auth.server = 'https://old.test';
 f.storage.set('tokens', tokens);
 f.Swal = { fire: async () => ({ isConfirmed: true }) };
 const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
 const method = main.slice(main.indexOf(' static async signOut()'), main.indexOf(' static configureSwipeSettings()'));
 vm.runInContext(stripTypeScriptTypes('globalThis.MobileApp = class MobileApp { static draftJob = Promise.resolve(); static pendingDeletes = new Map(); static assetURLs = new Map(); static listeners = []; static switchScreen() {}' + method + '}'), f);
 return f;
}

test('logout drains a rotating grant and revokes the captured device after a 401', async () => {
 const f = signOutFixture(); const requests = [];
 f.CapacitorHttp.post = request => { requests.push(request); return new Promise(resolve => f.requests.push(resolve)); };
 f.CapacitorHttp.delete = async request => { f.revocations.push(request); return { status: f.revocations.length === 1 ? 401 : 200 }; };
 const rotating = f.Auth.access(true); const logout = f.MobileApp.signOut(); await tick();
 assert.equal(f.revocations.length, 0);
 f.requests[0]({ status: 200, data: { ...tokens, access_token: 'before-logout', refresh_token: 'rotated' } });
 await rotating; await tick();
 assert.equal(f.storage.has('tokens'), false);
 assert.deepEqual(f.actions, ['reset']);
 assert.equal(requests[1].data.refresh_token, 'rotated');
 f.Auth.version++; f.Auth.server = 'https://new.test'; f.Auth.tokens = { ...tokens, device: 'different' };
 f.requests[1]({ status: 200, data: { ...tokens, access_token: 'old-device-fresh' } });
 await logout;
 assert.deepEqual(f.revocations.map(request => [request.url, request.headers.Authorization]), [
  ['https://old.test/api/v2/connection', 'Bearer before-logout'], ['https://old.test/api/v2/connection', 'Bearer old-device-fresh']
 ]);
 assert.equal(f.Auth.tokens.device, 'different'); assert.equal(f.storage.has('tokens'), false);
});

test('logout clears local credentials and snippets when offline', async () => {
 const f = signOutFixture(); f.CapacitorHttp.delete = async () => { throw new Error('Offline'); };
 await assert.rejects(f.MobileApp.signOut(), /Local data was cleared/);
 assert.deepEqual(f.actions, ['reset']); assert.equal(f.storage.has('tokens'), false); assert.equal(f.Auth.tokens, null);
});

test('logout refuses a renewed grant for a different device', async () => {
 const f = signOutFixture(); f.CapacitorHttp.delete = async request => { f.revocations.push(request); return { status: 401 }; };
 const attempt = assert.rejects(f.MobileApp.signOut(), /could not be confirmed/); await tick();
 f.requests[0]({ status: 200, data: { ...tokens, device: 'different' } }); await attempt;
 assert.equal(f.revocations.length, 1); assert.equal(f.Auth.tokens, null);
});

test('preview logout refreshes an expired captured grant to reset the cache before revocation', async () => {
 const f = signOutFixture(); f.Preview.enabled = true; const events = [];
 f.Native.call = async (_, request) => { events.push('reset ' + request.access_token); if (request.access_token === 'access') throw Object.assign(new Error('Expired'), { code: '401' }); };
 f.Preview.request = async (url, method, body, token) => {
  events.push(method + ' ' + (body?.refresh_token || token));
  return { status: 200, data: url === '/oauth/token' ? { ...tokens, access_token: 'fresh' } : {} };
 };
 await f.MobileApp.signOut();
 assert.deepEqual(events, ['reset access', 'POST refresh', 'reset fresh', 'DELETE fresh']); assert.equal(f.Auth.tokens, null);
});

test('a delayed mobile sign-in cannot bind or restore credentials after sign-out', async () => {
 const f = fixture(); const pending = assert.rejects(f.Auth.complete(callback), /Connection changed/); await tick();
 await f.Auth.clear(); await f.Native.call('reset');
 f.requests[0]({ status: 200, data: tokens }); await pending;
 assert.equal(f.Auth.tokens, null); assert.equal(f.storage.has('tokens'), false); assert.deepEqual(f.actions, ['reset']); assert.equal(f.revocations.length, 1); assert.deepEqual(f.events, ['close', 'reset']);
});

for (const boundary of ['bind', 'tokens']) test('sign-out drains an in-flight ' + boundary + ' write before native reset', async () => {
 const f = fixture(); let release; const paused = new Promise(resolve => { release = resolve; });
 if (boundary === 'bind') f.Native.call = async action => { f.actions.push(action); if (action === 'bind') await paused; };
 else { const set = f.SecureStorage.set; f.SecureStorage.set = async (key, value) => { if (key === 'tokens') await paused; return set(key, value); }; }
 const pending = assert.rejects(f.Auth.complete(callback), /Connection changed/); await tick(); f.requests[0]({ status: 200, data: tokens }); await tick();
 let finished = false; const clear = f.Auth.clear().then(async () => { await f.Native.call('reset'); finished = true; }); await tick(); assert.equal(finished, false);
 release(); await pending; await clear;
 assert.equal(f.Auth.tokens, null); assert.equal(f.storage.has('tokens'), false); assert.equal(f.storage.has('server'), false); assert.equal(f.actions.at(-1), 'reset');
});

test('credential cleanup still clears pending auth and the server when token deletion fails', async () => {
 const f = fixture(); f.Auth.tokens = tokens; f.Auth.server = 'https://old.test'; f.Auth.lastServer = f.Auth.server;
 f.storage.set('tokens', tokens); f.storage.set('server', f.Auth.server);
 const remove = f.SecureStorage.remove;
 f.SecureStorage.remove = async key => { if (key === 'tokens') throw new Error('Secure store denied deletion'); return remove(key); };
 await assert.rejects(f.Auth.clear(), /denied deletion/);
 assert.equal(f.Auth.tokens, null);
 assert.equal(f.storage.has('pending'), false);
 assert.equal(f.storage.has('server'), false);
 assert.equal(f.storage.get('lastServer'), 'https://old.test');
});

for (const status of [200, 401]) test('stale refresh ' + status + ' cannot modify the next mobile account', async () => {
 const f = fixture(); f.Auth.tokens = tokens; f.Auth.server = 'https://old.test';
 const pending = assert.rejects(f.Auth.access(), /Connection changed/); await tick(); await f.Auth.clear();
 await f.Auth.save({ ...tokens, account: 'new' }); f.Auth.server = 'https://new.test';
 f.requests[0]({ status, data: tokens }); await pending;
 assert.equal(f.Auth.tokens.account, 'new'); assert.equal(f.storage.get('tokens').account, 'new'); assert.deepEqual(f.actions, []);
});

test('ordinary sign-in still binds and persists credentials', async () => {
 const f = fixture(); const pending = f.Auth.complete(callback); await tick(); f.requests[0]({ status: 200, data: tokens }); await pending;
 assert.equal(f.Auth.tokens.account, 'old'); assert.equal(f.Auth.server, 'https://old.test'); assert.equal(f.storage.has('pending'), false); assert.deepEqual(f.actions, ['bind']); assert.deepEqual(f.events, ['close', 'bind']);
});

test('preview reset uses the captured credential after storage is cleared', async () => {
 const code = stripTypeScriptTypes(readFileSync(new URL('../src/preview.ts', import.meta.url), 'utf8').replace(/^import .*$/gm, '').replace('export class Preview', 'globalThis.Preview = class Preview').replaceAll('import.meta.env.BASE_URL', "'/'").replaceAll('import.meta.env.VITE_MOBILE_PREVIEW', "'true'").replaceAll('import.meta.env.VITE_PREVIEW_API_ORIGIN', "'https://server.test'"));
 const requests = []; const context = { WebPlugin: class {}, Capacitor: { isNativePlatform: () => false }, SecureStorage: { get: async () => null }, localStorage: { getItem: () => 'test-client' }, fetch: async (url, options) => { requests.push(options); return { ok: true, json: async () => ({}) }; } };
 vm.createContext(context); vm.runInContext(code, context);
 await new context.Preview().execute({ request: JSON.stringify({ action: 'reset', access_token: 'captured' }) });
 assert.equal(requests[0].headers.Authorization, 'Bearer captured');
});

for (const status of [200, 401]) test('same-account reconnect rejects an earlier refresh ' + status, async () => {
 const f = fixture(); f.Auth.tokens = tokens; f.Auth.server = 'https://old.test';
 const old = assert.rejects(f.Auth.access(), /Connection changed/); await tick();
 const login = f.Auth.complete(callback); await tick();
 f.requests[1]({ status: 200, data: { ...tokens, access_token: 'new-access' } }); await login;
 f.requests[0]({ status, data: tokens }); await old;
 assert.equal(f.Auth.tokens.access_token, 'new-access'); assert.equal(f.storage.get('tokens').access_token, 'new-access'); assert.deepEqual(f.actions, ['bind']);
});

test('reconnect waits for an earlier credential write and prevents it replacing the new login', async () => {
 const f = fixture(); f.Auth.tokens = tokens; f.Auth.server = 'https://old.test'; let release; const paused = new Promise(resolve => { release = resolve; }); const set = f.SecureStorage.set;
 f.SecureStorage.set = async (key, value) => { if (key === 'tokens' && value.access_token === 'access') await paused; return set(key, value); };
 const old = f.Auth.access(); await tick(); f.requests[0]({ status: 200, data: tokens }); await tick();
 const login = f.Auth.complete(callback); await tick(); f.requests[1]({ status: 200, data: { ...tokens, access_token: 'new-access' } }); await tick();
 assert.deepEqual(f.actions, []); release(); await old; await login;
 assert.equal(f.storage.get('tokens').access_token, 'new-access'); assert.equal(f.Auth.tokens.access_token, 'new-access');
});

test('successful callback invokes onLogin and releases the completion job after generation changes', async () => {
 const f = fixture(); let handle; let logins = 0;
 f.App = { addListener: async (event, listener) => { handle = listener; }, getLaunchUrl: async () => null }; f.SecureStorage.setKeyPrefix = async () => {};
 await f.Auth.initialize(async () => { logins++; }); handle({ url: callback }); await tick(); f.requests[0]({ status: 200, data: tokens }); await f.Auth.completing;
 assert.equal(logins, 1); assert.equal(f.Auth.completing, null); assert.equal(f.Auth.completed.has(callback), true);
});

for (const boundary of ['server', 'tokens']) for (const status of [200, 401]) test('refresh started during reconnect ' + boundary + ' write cannot change the new session: ' + status, async () => {
 const f = fixture(); f.Auth.tokens = tokens; f.Auth.server = 'https://old.test'; let release; const paused = new Promise(resolve => { release = resolve; }); const set = f.SecureStorage.set;
 f.SecureStorage.set = async (key, value) => { if (key === boundary) await paused; return set(key, value); };
 const login = f.Auth.complete(callback); await tick(); f.requests[0]({ status: 200, data: { ...tokens, access_token: 'new-access' } }); await tick();
 const old = assert.rejects(f.Auth.access(), /Connection changed/); await tick(); release(); await login;
 f.requests[1]({ status, data: tokens }); await old;
 assert.equal(f.Auth.tokens.access_token, 'new-access'); assert.equal(f.storage.get('tokens').access_token, 'new-access'); assert.deepEqual(f.actions, ['bind']);
});

for (const value of [
 'https://unrelated.test/oauth/callback?state=expected&code=code',
 callback.replace('state=expected', 'state=wrong'),
 callback + '&state=expected', callback + '&code=other',
 callback.replace('&code=code', ''), callback + '&error=access_denied',
 callback + '#fragment'
]) test('invalid callback leaves the browser and pending sign-in untouched: ' + value, async () => {
 const f = fixture(); await assert.rejects(f.Auth.complete(value));
 assert.deepEqual(f.events, []); assert.equal(f.requests.length, 0); assert.equal(f.storage.has('pending'), true);
});

test('native bind failure is visible after browser dismissal and a fresh sign-in can retry', async () => {
 const f = fixture(); let handle; const errors = []; let logins = 0;
 f.App = { addListener: async (_, listener) => { handle = listener; }, getLaunchUrl: async () => null }; f.SecureStorage.setKeyPrefix = async () => {};
 f.Auth.onError = error => { f.events.push('error'); errors.push(error); };
 const call = f.Native.call; f.Native.call = async action => { await call(action); throw new Error('Storage permission denied'); };
 await f.Auth.initialize(async () => { logins++; }); handle({ url: callback }); await tick();
 f.requests[0]({ status: 200, data: tokens }); await tick();
 assert.deepEqual(f.events, ['close', 'bind', 'error']); assert.match(errors[0].message, /Storage permission/);
 assert.equal(f.Auth.completing, null); assert.equal(f.Auth.completed.has(callback), false); assert.equal(logins, 0);
 assert.equal(f.storage.has('pending'), false); assert.equal(f.storage.has('server'), false); assert.equal(f.storage.has('tokens'), false); assert.equal(f.Auth.tokens, null);
 assert.equal(f.revocations.length, 1); assert.equal(f.revocations[0].headers.Authorization, 'Bearer access');
 f.Native.call = call;
 f.crypto = globalThis.crypto; f.btoa = btoa; f.Uint8Array = Uint8Array; f.TextEncoder = TextEncoder; f.URLSearchParams = URLSearchParams; f.Capacitor = { getPlatform: () => 'ios' }; f.Browser.open = async () => {};
 await f.Auth.begin('https://old.test'); const pending = f.storage.get('pending'); assert.notEqual(pending.state, 'expected');
 const retry = 'com.typerelay.mobile://oauth/callback?state=' + pending.state + '&code=fresh';
 handle({ url: retry }); await tick(); f.requests[1]({ status: 200, data: tokens }); await f.Auth.completing;
 assert.equal(logins, 1); assert.equal(f.Auth.tokens.account, 'old'); assert.equal(f.storage.has('pending'), false);
});

for (const boundary of ['server', 'tokens', 'pending']) for (const reconnect of [false, true]) test('failed finalization restores credentials at ' + boundary + ', reconnect=' + reconnect, async () => {
 const f = fixture(); if (reconnect) { f.Auth.server = 'https://old.test'; f.Auth.tokens = tokens; f.storage.set('server', f.Auth.server); f.storage.set('tokens', tokens); }
 const call = f.Native.call; let identity = reconnect ? tokens.account : null;
 f.Native.call = async (action, values) => { await call(action); assert.equal(action, 'bind'); if (identity && identity !== values.account) throw new Error('Account already bound'); identity = values.account; };
 const method = boundary === 'pending' ? 'remove' : 'set'; const original = f.SecureStorage[method]; let fail = true;
 f.SecureStorage[method] = async (key, value) => { await original(key, value); if (key === boundary && fail) { fail = false; throw new Error('Secure storage failure'); } };
 const login = assert.rejects(f.Auth.complete(callback), /Secure storage failure/); await tick(); f.requests[0]({ status: 200, data: { ...tokens, access_token: 'new-access' } }); await login;
 assert.deepEqual(f.events, ['close']); assert.equal(f.storage.has('pending'), false); assert.equal(f.revocations.length, 1);
 assert.equal(f.storage.get('tokens')?.access_token, reconnect ? 'access' : undefined); assert.equal(f.storage.get('server'), reconnect ? 'https://old.test' : undefined);
 assert.equal(f.Auth.tokens?.access_token, reconnect ? 'access' : undefined);
 assert.equal(identity, reconnect ? tokens.account : null);
 if (!reconnect) {
  f.storage.set('pending', { server: 'https://new.test', state: 'retry', verifier: 'retry-verifier', created: Date.now() });
  const retry = f.Auth.complete(callback.replace('expected', 'retry')); await tick(); f.requests[1]({ status: 200, data: { ...tokens, account: 'new' } }); await retry;
  assert.equal(identity, 'new'); assert.equal(f.Auth.server, 'https://new.test'); assert.equal(f.Auth.tokens.account, 'new');
 }
});

test('a superseded token exchange preserves the newer sign-in', async () => {
 const f = fixture(); const initial = assert.rejects(f.Auth.complete(callback), /state mismatch/); await tick();
 Object.assign(f, { crypto: globalThis.crypto, btoa, Uint8Array, TextEncoder, URLSearchParams, Capacitor: { getPlatform: () => 'ios' } });
 await f.Auth.begin('https://new.test'); const current = f.storage.get('pending');
 f.requests[0]({ status: 200, data: tokens }); await initial;
 assert.equal(f.storage.get('pending'), current); assert.deepEqual(f.actions, []); assert.equal(f.revocations.length, 1);
 const retry = f.Auth.complete(callback.replace('expected', current.state)); await tick(); f.requests[1]({ status: 200, data: { ...tokens, account: 'new' } }); await retry;
 assert.equal(f.Auth.server, 'https://new.test'); assert.equal(f.Auth.tokens.account, 'new'); assert.deepEqual(f.actions, ['bind']);
});

test('startup keeps interrupted credentials from replacing a differently bound native account', async () => {
 const f = fixture(); const errors = [];
 f.App = { addListener: async () => {}, getLaunchUrl: async () => null }; f.SecureStorage.setKeyPrefix = async () => {};
 f.Auth.onError = error => errors.push(error);
 f.storage.set('server', 'https://new.test'); f.storage.set('tokens', { ...tokens, account: 'new' });
 f.Native.call = async action => { f.actions.push(action); throw new Error('Account already bound'); };
 await f.Auth.initialize(async () => {});
 assert.deepEqual(f.actions, ['check_binding']); assert.match(errors[0].message, /already bound/);
 await assert.rejects(f.Auth.access(), /Sign in first/);
});

test('sign-out while reading pending authorization does not dismiss another browser session', async () => {
 const f = fixture(); let release; const pending = f.storage.get('pending'); f.SecureStorage.get = () => new Promise(resolve => { release = () => resolve(pending); });
 const login = assert.rejects(f.Auth.complete(callback), /Connection changed/); await tick(); await f.Auth.clear(); release(); await login;
 assert.deepEqual(f.events, []); assert.equal(f.requests.length, 0);
});

test('preview sign-in never closes a native browser', async () => {
 const f = fixture(); f.Preview.enabled = true; f.location = { origin: 'https://preview.test' }; f.Auth.callback = 'https://preview.test/oauth/callback'; f.Preview.request = async () => ({ status: 200, data: tokens });
 await f.Auth.complete('https://preview.test/oauth/callback?state=expected&code=code'); assert.deepEqual(f.events, ['bind']);
});

test('duplicate accepted callbacks finalize and dismiss the browser only once', async () => {
 const f = fixture(); let handle; let logins = 0;
 f.App = { addListener: async (_, listener) => { handle = listener; }, getLaunchUrl: async () => null }; f.SecureStorage.setKeyPrefix = async () => {};
 await f.Auth.initialize(async () => { logins++; }); handle({ url: callback }); handle({ url: callback }); await tick();
 assert.equal(f.requests.length, 1); f.requests[0]({ status: 200, data: tokens }); await f.Auth.completing; handle({ url: callback }); await tick();
 assert.equal(logins, 1); assert.deepEqual(f.events, ['close', 'bind']);
});

test('expired authorization leaves the browser open', async () => {
 const f = fixture(); f.storage.get('pending').created -= 900001;
 await assert.rejects(f.Auth.complete(callback), /expired/); assert.deepEqual(f.events, []); assert.equal(f.requests.length, 0);
});

test('sign-out during browser dismissal prevents token exchange and binding', async () => {
 const f = fixture(); let release; f.Browser.close = () => new Promise(resolve => { f.events.push('close'); release = resolve; });
 const login = assert.rejects(f.Auth.complete(callback), /Connection changed/); await tick(); await f.Auth.clear(); release(); await login;
 assert.deepEqual(f.events, ['close']); assert.equal(f.requests.length, 0); assert.equal(f.storage.has('tokens'), false);
});

test('iOS sign-in uses the authentication session and completes its callback', async () => {
 const f = fixture(); Object.assign(f, { crypto: globalThis.crypto, btoa, Uint8Array, TextEncoder, URLSearchParams, Capacitor: { getPlatform: () => 'ios' } }); const handled = [];
 f.Auth.handle = async url => { handled.push(url); }; f.Native.plugin.authenticate = async options => { f.opened.push(options); return { url: callback }; };
 await f.Auth.begin('https://old.test');
 assert.equal(f.opened[0].scheme, 'com.typerelay.mobile'); assert.match(f.opened[0].url, /^https:\/\/old\.test\/oauth\/authorize\?/); assert.deepEqual(handled, [callback]);
});

test('create account opens signup with the authorization continuation', async () => {
 const f = fixture(); Object.assign(f, { crypto: globalThis.crypto, btoa, Uint8Array, TextEncoder, URLSearchParams });
 await f.Auth.begin('https://old.test', true);
 const url = new URL(f.opened[0].url); assert.equal(url.pathname, '/signup'); assert.match(url.searchParams.get('return_to'), /^\/oauth\/authorize\?.*client_id=typerelay-mobile/);
});

test('iOS completion dismisses the authentication session', async () => {
 const f = fixture(); f.Capacitor.getPlatform = () => 'ios'; const pending = f.Auth.complete(callback); await tick(); f.requests[0]({ status: 200, data: tokens }); await pending;
 assert.deepEqual(f.events, ['cancel', 'bind']);
});


test('EU sign-in pins the authorization origin and remembers it after sign-out', async () => {
 const f = fixture(); Object.assign(f, { crypto: globalThis.crypto, btoa, Uint8Array, TextEncoder, URLSearchParams });
 const eu = 'https://app-eu.typerelay.com';
 await f.Auth.begin(eu);
 assert.equal(f.storage.get('pending').server, eu);
 assert.equal(new URL(f.opened[0].url).origin, eu);
 await f.Auth.clear();
 assert.equal(f.storage.get('lastServer'), eu);
 assert.equal(f.storage.has('server'), false);
});


for (const dismissed of [false, true]) test('Android waits for token exchange with browser dismissed: ' + dismissed, async () => {
 const f = fixture(); let onUrl;
 Object.assign(f, { crypto: globalThis.crypto, btoa, Uint8Array, TextEncoder, URLSearchParams });
 f.App = { addListener: async (_, handler) => { onUrl = handler; }, getLaunchUrl: async () => null };
 f.SecureStorage.setKeyPrefix = async () => {};
 f.Browser.open = async options => { f.opened.push(options); };
 await f.Auth.initialize(async () => {});
 let finished = false;
 const attempt = f.Auth.begin('https://eu.test').then(() => { finished = true; });
 while (!f.opened.length) await tick();
 assert.equal(finished, false);
 onUrl({ url: callback.replace('expected', f.storage.get('pending').state) });
 await tick();
 if (dismissed) f.dismiss();
 await tick();
 assert.equal(finished, false);
 f.requests[0]({ status: 200, data: tokens });
 await attempt;
 assert.equal(f.Auth.server, 'https://eu.test');
});


for (const cancelUS of [false, true]) test('Android 13 completes EU callback after minimizing, with canceled US attempt: ' + cancelUS, async () => {
 const f = fixture(); let onUrl;
 Object.assign(f, { crypto: globalThis.crypto, btoa, Uint8Array, TextEncoder, URLSearchParams });
 f.Native.plugin.androidVersion = async () => ({ sdk: 33 });
 f.App = { addListener: async (_, handler) => { onUrl = handler; }, getLaunchUrl: async () => null };
 f.SecureStorage.setKeyPrefix = async () => {};
 f.Browser.open = async options => { f.opened.push(options); };
 await f.Auth.initialize(async () => {});
 let stale;
 if (cancelUS) {
  const us = f.Auth.begin('https://us.test');
  while (!f.opened.length) await tick();
  stale = callback.replace('expected', f.storage.get('pending').state);
  await f.Auth.cancelAndroidSignIn();
  await us;
  assert.equal(f.storage.has('pending'), false);
 }
 let finished = false;
 const eu = f.Auth.begin('https://eu.test').then(() => { finished = true; });
 while (f.opened.length < (cancelUS ? 2 : 1)) await tick();
 f.dismiss?.();
 if (stale) onUrl({ url: stale });
 await tick();
 assert.equal(finished, false);
 assert.equal(f.requests.length, 0);
 onUrl({ url: callback.replace('expected', f.storage.get('pending').state) });
 await tick();
 f.requests[0]({ status: 200, data: tokens });
 await eu;
 assert.equal(f.Auth.server, 'https://eu.test');
 assert.equal(f.Auth.androidAttempt, null);
});

test('signing out releases a pending Android reconnect', async () => {
 const f = signOutFixture();
 f.Native.plugin.androidVersion = async () => ({ sdk: 33 }); f.Browser.open = async () => {};
 const reconnect = f.Auth.openAndroid(f.Auth.server, 'pending'); await tick();
 assert.equal(f.Auth.androidAttempt.state, 'pending');
 await f.MobileApp.signOut(); await reconnect;
 assert.equal(f.Auth.androidAttempt, null); assert.equal(f.storage.has('pending'), false);
});

test('expiry releases a stalled Android launch and removes its dismissal listener', async () => {
 const f = fixture(); let expire; let removed = false;
 f.setTimeout = (callback, delay) => { assert.equal(delay, 900000); expire = callback; };
 f.Browser.addListener = async () => ({ remove: async () => { removed = true; } });
 f.Browser.open = () => new Promise(() => {});
 const attempt = f.Auth.openAndroid('https://eu.test', 'expected');
 await tick();
 expire();
 await attempt;
 assert.equal(f.Auth.androidAttempt, null);
 assert.equal(removed, true);
});


// The watchdog includes cold Pug and JSDOM startup during parallel builds.
test('Android 13 cancel button unlocks regional actions and allows EU sign-in', { timeout: 10000 }, async t => {
 const require = createRequire(new URL('../../server/package.json', import.meta.url));
 const shell = require('pug').renderFile(fileURLToPath(new URL('../views/ajax/shell.pug', import.meta.url)));
 const dom = new (require('jsdom').JSDOM)(shell, { runScripts: 'outside-only' });
 const f = fixture();
 t.after(() => { f.Auth.androidAttempt?.finish(); dom.window.close(); });
 Object.assign(f, { crypto: globalThis.crypto, btoa, Uint8Array, TextEncoder, URLSearchParams });
 f.Native.plugin.androidVersion = async () => ({ sdk: 33 });
 const first = Promise.withResolvers(), second = Promise.withResolvers(), reconnect = Promise.withResolvers();
 const launches = [first, second, reconnect];
 f.Browser.open = async ({ url }) => launches.shift().resolve(new URL(url));
 const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
 const section = (from, to) => main.slice(main.indexOf(from), main.indexOf(to));
 const busy = section(' static async busy(', ' static async refreshEmailConfirmation(');
 const login = section("  const form = MobileApp.$('login-form')", "  MobileApp.$('settings-sync').onclick");
 const cancelHandler = section("  const cancelSignIn =", "  Auth.onError = MobileApp.error");
 const reconnectHandler = section("  MobileApp.$('reconnect').onclick", "  MobileApp.$('keyboard-settings').onclick");
 Object.assign(dom.window, { Auth: f.Auth, hostedServers, Preview: f.Preview });
 dom.window.eval(stripTypeScriptTypes('class MobileApp { static $(id) { return document.getElementById(id); } static input(id) { return this.$(id); }' + busy + '}' + login + cancelHandler + reconnectHandler));
 const page = dom.window.document;
 const signIn = page.querySelector('#login-form [type=submit]');
 const actions = [signIn, page.querySelector('#signup-us'), page.querySelector('#signup-eu')];
 const cancel = page.querySelector('#cancel-sign-in');
 assert.equal(cancel.hidden, true);
 signIn.click();
 assert.equal((await first.promise).origin, hostedServers.us);
 assert.equal(cancel.hidden, false);
 assert.ok(actions.every(button => button.disabled));
 cancel.click();
 await tick();
 assert.equal(f.storage.has('pending'), false);
 assert.equal(cancel.hidden, true);
 assert.ok(actions.every(button => !button.disabled));
 page.querySelector('input[value=eu]').click();
 signIn.click();
 assert.equal((await second.promise).origin, hostedServers.eu);
 cancel.click();
 await tick();
 f.Auth.tokens = tokens; f.Auth.server = hostedServers.eu;
 page.querySelector('#login').hidden = true; page.querySelector('#signed-in').hidden = false; page.querySelector('#settings-screen').hidden = false;
 const reconnectButton = page.querySelector('#reconnect'); reconnectButton.click();
 assert.equal((await reconnect.promise).searchParams.get('reconnect'), '1');
 const cancelReconnect = page.querySelector('#cancel-reconnect');
 assert.equal(cancelReconnect.closest('[hidden]'), null);
 assert.equal(cancel.hidden, true);
 cancelReconnect.click(); await tick();
 assert.equal(f.storage.has('pending'), false);
 assert.equal(reconnectButton.disabled, false);
 assert.equal(cancelReconnect.hidden, true);
 assert.equal(f.Auth.tokens, tokens);
});

test('reconnect and refresh cannot switch users in the same workspace', async () => {
 const f = fixture();
 f.Auth.server = 'https://old.test'; f.Auth.tokens = tokens;
 f.storage.set('server', f.Auth.server); f.storage.set('tokens', tokens);
 const other = { ...tokens, user: 'two', access_token: 'other' };
 const login = assert.rejects(f.Auth.complete(callback), /switching users/);
 await tick(); f.requests[0]({ status: 200, data: other }); await login;
 assert.equal(f.Auth.tokens, tokens); assert.equal(f.storage.get('tokens'), tokens);
 assert.deepEqual(f.actions, []); assert.equal(f.revocations.length, 1);
 const refresh = assert.rejects(f.Auth.access(true), /verify this device/);
 await tick(); f.requests[1]({ status: 200, data: other }); await refresh;
 assert.equal(f.Auth.tokens, tokens); assert.equal(f.storage.get('tokens'), tokens);
});

test('legacy mobile credentials must prove the same device before opening drafts', async () => {
 const f = fixture();
 f.App = { addListener: async () => {}, getLaunchUrl: async () => null }; f.SecureStorage.setKeyPrefix = async () => {};
 f.storage.set('tokens', { ...tokens, user: undefined }); f.storage.set('server', 'https://old.test');
 let checked = false;
 f.Native.call = async (action, values) => {
  assert.equal(action, 'check_binding'); assert.equal(values.user, 'one'); assert.equal(values.legacy_refresh, true);
  assert.equal(f.Auth.tokens, null); checked = true;
 };
 const pending = f.Auth.initialize(async () => {}); await tick();
 assert.equal(f.Auth.tokens, null); assert.equal(checked, false);
 f.requests[0]({ status: 200, data: tokens }); await pending;
 assert.equal(checked, true); assert.equal(f.storage.get('tokens').user, 'one'); assert.equal(f.Auth.tokens.user, 'one');
});

test('expired legacy sign-in keeps drafts locked until an explicit local reset', async t => {
 const f = fixture(); const errors = [];
 f.App = { addListener: async () => {}, getLaunchUrl: async () => null }; f.SecureStorage.setKeyPrefix = async () => {};
 f.Auth.onError = error => errors.push(error);
 const legacy = { ...tokens, user: undefined };
 f.storage.set('tokens', legacy); f.storage.set('server', hostedServers.us);
 const startup = f.Auth.initialize(async () => {}); await tick();
 f.requests[0]({ status: 401, data: { error: 'Expired refresh' } }); await startup;
 assert.match(errors[0].message, /Expired/); assert.equal(f.Auth.tokens, null);
 assert.deepEqual(f.actions, ['suspend']);
 const require = createRequire(new URL('../../server/package.json', import.meta.url));
 const shell = require('pug').renderFile(fileURLToPath(new URL('../views/ajax/shell.pug', import.meta.url)));
 const dom = new (require('jsdom').JSDOM)(shell, { runScripts: 'outside-only' });
 t.after(() => dom.window.close());
 let confirmed = false; let warning;
 const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
 const section = (from, to) => main.slice(main.indexOf(from), main.indexOf(to));
 const login = section("  const form = MobileApp.$('login-form')", "  MobileApp.$('settings-sync').onclick");
 const signOut = section(' static async signOut()', ' static configureSwipeSettings()');
 const reconcile = section(' static reconcile(state:', "  MobileApp.$('sync-status').textContent = `${state.pending}");
 Object.assign(dom.window, { Auth: f.Auth, Native: f.Native, hostedServers, Preview: f.Preview, Swal: { fire: async options => { warning = options; return { isConfirmed: confirmed }; } } });
 dom.window.eval(stripTypeScriptTypes('window.MobileApp = class MobileApp { static $(id) { return document.getElementById(id); } static input(id) { return this.$(id); } static switchScreen() {} static draftJob = Promise.resolve(); static assetURLs = new Map(); static pendingDeletes = new Map(); static listeners = [() => MobileApp.reconcile({})];' + signOut + reconcile + '} }; MobileApp.reconcile({});' + login));
 const page = dom.window.document;
 const reset = page.querySelector('#reset-device');
 assert.equal(page.querySelector('#locked-device').hidden, false);
 reset.click(); await tick();
 assert.match(warning.text, /permanently.*unsynced edits and drafts/); assert.equal(warning.focusCancel, true);
 assert.equal(f.storage.get('tokens'), legacy); assert.deepEqual(f.actions, ['suspend']);
 confirmed = true; reset.click(); assert.equal(page.querySelector('#login-form [type=submit]').disabled, true); await tick();
 assert.deepEqual(f.actions, ['suspend', 'reset']);
 assert.equal(f.storage.has('tokens'), false); assert.equal(f.storage.has('server'), false);
 assert.equal(page.querySelector('#locked-device').hidden, true);
 assert.equal(page.querySelector('#login-form [type=submit]').disabled, false);
});

test('reconnect sends proof only to the original token endpoint and serializes refresh rotation', async () => {
 const f = fixture();
 Object.assign(f, { crypto: globalThis.crypto, btoa, Uint8Array, TextEncoder, URLSearchParams });
 f.Auth.tokens = tokens; f.Auth.server = 'https://old.test';
 const bodies = [];
 f.CapacitorHttp.post = request => { bodies.push(request); return new Promise(resolve => f.requests.push(resolve)); };
 await assert.rejects(f.Auth.begin('https://other.test'), /Sign out/);
 await f.Auth.begin(f.Auth.server);
 const url = new URL(f.opened[0].url);
 assert.equal(url.searchParams.get('reconnect'), '1');
 assert.equal(url.searchParams.has('reconnect_device'), false);
 assert.equal(url.searchParams.has('reconnect_token'), false);
 assert.ok(!url.href.includes(tokens.refresh_token));
 const refresh = f.Auth.access(true);
 const login = f.Auth.complete(callback.replace('expected', url.searchParams.get('state')));
 await tick(); assert.equal(f.requests.length, 1);
 f.requests[0]({ status: 200, data: { ...tokens, refresh_token: 'rotated' } });
 await refresh; await tick();
 const concurrent = f.Auth.access(true);
 assert.equal(f.requests.length, 2);
 assert.equal(bodies[1].url, 'https://old.test/oauth/token');
 assert.equal(bodies[1].data.reconnect_device, tokens.device);
 assert.equal(bodies[1].data.reconnect_token, 'rotated');
 f.requests[1]({ status: 200, data: { ...tokens, refresh_token: 'rotated', access_token: 'reconnected' } });
 await login;
 assert.equal(await concurrent, 'reconnected');
 assert.equal(f.Auth.refresh, null);
 assert.equal(f.Auth.tokens.device, tokens.device);
 assert.equal(f.revocations.length, 0);
});

for (const failure of ['bind', 'storage', 'authorization', 'unexpected device']) test('reconnect ' + failure + ' failure retains the existing mobile grant', async () => {
 const f = fixture();
 f.Auth.tokens = tokens; f.Auth.server = 'https://old.test';
 f.storage.set('tokens', tokens);
 f.storage.get('pending').device = tokens.device;
 if (failure === 'bind') f.Native.call = async () => { throw new Error('Bind failed'); };
 if (failure === 'storage') {
  const set = f.SecureStorage.set;
  f.SecureStorage.set = async (key, value) => { if (key === 'tokens' && value.access_token === 'reconnected') throw new Error('Storage failed'); return set(key, value); };
 }
 const login = assert.rejects(f.Auth.complete(callback), /failed|Update the server/);
 await tick();
 f.requests[0](failure === 'authorization' ? { status: 401, data: { error: 'Authorization failed' } } : { status: 200, data: { ...tokens, device: failure === 'unexpected device' ? 'unexpected' : tokens.device, access_token: 'reconnected' } });
 await login;
 assert.equal(f.Auth.tokens, tokens);
 assert.equal(f.storage.get('tokens'), tokens);
 assert.equal(f.Auth.refresh, null);
 assert.equal(f.revocations.length, failure === 'unexpected device' ? 1 : 0);
 const retry = f.Auth.access(true);
 await tick(); f.requests[1]({ status: 200, data: { ...tokens, access_token: 'recovered' } });
 assert.equal(await retry, 'recovered');
});

test('the mobile app accepts a new enrollment when the server verified the replaced device', async () => {
 const f = fixture();
 f.Auth.tokens = tokens; f.Auth.server = 'https://old.test';
 f.storage.get('pending').device = tokens.device;
 const login = f.Auth.complete(callback);
 await tick(); f.requests[0]({ status: 200, data: { ...tokens, device: 'new-device', replaced_device: tokens.device } });
 await login;
 assert.equal(f.storage.get('tokens').device, 'new-device');
 assert.equal(f.revocations.length, 0);
});

test('a preview callback replaces expired credentials before startup can clear the pending login', async () => {
 const f = fixture();
 const origin = 'https://preview.test';
 f.Preview.enabled = true;
 f.Auth.callback = origin + '/oauth/callback';
 f.location = { href: f.Auth.callback + '?state=expected&code=code', origin };
 f.history = { replaceState() {} };
 f.SecureStorage.setKeyPrefix = async () => {};
 f.storage.set('tokens', tokens); f.storage.set('server', 'https://old.test');
 f.storage.get('pending').device = tokens.device;
 const grants = [];
 f.Preview.request = async (_url, _method, body) => {
  grants.push(body.grant_type);
  return { status: 200, data: { ...tokens, device: 'new-device', replaced_device: tokens.device } };
 };
 await f.Auth.initialize(async () => {});
 assert.deepEqual(grants, ['authorization_code']);
 assert.equal(f.Auth.tokens.device, 'new-device');
});

import { Runtime } from './runtime.js';
import { Usage } from './usage.js';
import { resolveCursor, mergeItems } from './merge.js';

let origin = 'https://app.typerelay.com';
const originReady = chrome.storage.local.get('origin').then(data => { origin = data.origin || origin; });
const client = 'typerelay-browser';
const callbackPath = '/oauth/browser-callback';
const assetPath = id => `/api/v2/assets/${id}`;
const connectionIdentity = tokens => tokens?.device ? JSON.stringify([origin, tokens.account, tokens.device]) : null;
let refreshJob;
let completionJob;
let connectJob;
let syncJob;
// Serialize cache/storage writes with sign-out; network work must still belong to this connection.
const connection = {
	version: 0, writes: Promise.resolve(),
	assert(version) { if (version !== this.version) throw new Error('Connection changed; retry from the current account'); },
	write(version, action) {
		const result = this.writes.then(() => { this.assert(version); return action(); });
		this.writes = result.catch(() => undefined);
		return result;
	},
};
const usage = new Usage(({ path, options }) => request(path, options), () => origin, connection);
let bridge;
let bridgeSequence = 0;
const bridgeReplies = new Map();

const base64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

function invalidateConnection(retire = false) {
	if (retire && refreshJob) refreshJob.retired = true;
	refreshJob = null; syncJob = null;
	return ++connection.version;
}

async function clearStorage() {
	await chrome.storage.local.remove(['tokens', 'items', 'cursor', 'prunedAssetCursor', 'account', 'lastSync', 'offlineCount', 'statisticsIdentity']);
	await usage.retain(null);
	await caches.delete('typerelay-assets-v1');
}

async function clear() {
	const version = invalidateConnection(true);
	await connection.write(version, clearStorage);
	return version;
}

function refreshTokens(server, tokens) {
	return fetch(`${server}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', client_id: client, refresh_token: tokens.refresh_token }), redirect: 'error' });
}

const tokenValid = tokens => Date.now() < tokens.obtained_at + (tokens.expires_in - 60) * 1000;

async function token(force, expectedConnection) {
	const version = connection.version;
	const server = origin;
	const { tokens } = await chrome.storage.local.get('tokens');
	connection.assert(version);
	if (expectedConnection !== undefined && connectionIdentity(tokens) !== expectedConnection) throw new Error('Connection changed; retry from the current account');
	if (!tokens) throw new Error('Sign in to TypeRelay');
	if (!force && tokenValid(tokens)) return tokens.access_token;
	if (!refreshJob) {
		const job = { retired: false, promise: null };
		refreshJob = job;
		job.promise = (async () => {
			const response = await refreshTokens(server, tokens);
			if (!response.ok) {
				connection.assert(version);
				if (response.status === 401) await clear();
				throw new Error((await response.json().catch(() => ({}))).error || 'Sign-in expired');
			}
			const renewed = { ...await response.json(), obtained_at: Date.now() };
			try { await connection.write(version, () => chrome.storage.local.set({ tokens: renewed })); }
			catch (error) { if (job.retired) await revoke(server, renewed).catch(() => undefined); throw error; }
			return renewed.access_token;
		})().finally(() => { if (refreshJob === job) refreshJob = null; });
	}
	return refreshJob.promise;
}

function authorizedRequest(server, path, options, access) {
	return fetch(`${server}${path}`, { ...options, headers: { ...options.headers, Authorization: `Bearer ${access}`, 'X-TypeRelay-Sync-Protocol': '6', 'X-TypeRelay-Personal-Abbreviations': '1', 'X-TypeRelay-Tab-Actions': '1' }, redirect: 'error' });
}

async function request(path, options = {}, expectedConnection) {
	const version = connection.version;
	const server = origin;
	const send = async force => { const access = await token(force, expectedConnection); connection.assert(version); return authorizedRequest(server, path, options, access); };
	let response = await send(false);
	connection.assert(version);
	if (response.status === 401) response = await send(true);
	connection.assert(version);
	if (!response.ok) { if (response.status === 401) await clear(); throw Object.assign(new Error((await response.json().catch(() => ({}))).error || `TypeRelay request failed (${response.status})`), { status: response.status }); }
	return response;
}

async function revoke(server, tokens) {
	const send = access => authorizedRequest(server, '/api/v2/connection', { method: 'DELETE' }, access);
	if (tokenValid(tokens)) {
		const response = await send(tokens.access_token);
		if (response.status !== 401) return response.ok;
	}
	const renewed = await refreshTokens(server, tokens);
	return renewed.ok && (await send((await renewed.json()).access_token)).ok;
}

async function disconnect() {
	const version = invalidateConnection(true);
	const server = origin;
	completionJob = null;
	connectJob = null;
	const { tokens } = await connection.write(version, async () => {
		const stored = await chrome.storage.local.get('tokens');
		await chrome.storage.session.remove(['browserAuth', 'browserAuthError']);
		await clearStorage();
		if (version === connection.version) invalidateConnection(true);
		return stored;
	});
	const revoked = !tokens || await revoke(server, tokens).catch(() => false);
	return { disconnected: true, revoked };
}

function connect(selectedOrigin) {
	selectedOrigin ||= origin;
	if (connectJob) {
		if (selectedOrigin !== connectJob.origin) throw new Error('A sign-in is already starting. Try again once it opens.');
		return connectJob.promise;
	}
	const job = { origin: selectedOrigin, promise: null };
	connectJob = job;
	job.promise = startConnect(job).finally(() => { if (connectJob === job) connectJob = null; });
	return job.promise;
}

async function startConnect(job) {
	await connection.writes;
	if (connectJob !== job) throw new Error('Sign-in was cancelled.');
	const selectedOrigin = job.origin;
	let version = connection.version;
	if (selectedOrigin !== origin) {
		const server = new URL(selectedOrigin);
		if (server.protocol !== 'https:' || server.origin !== selectedOrigin) throw new Error('Enter a valid HTTPS server.');
		if ((await chrome.storage.local.get('tokens')).tokens || completionJob) throw new Error('Sign out before changing servers.');
		if (!await chrome.permissions.contains({ origins: [`${selectedOrigin}/*`] })) throw new Error('Allow access to this server to sign in.');
		connection.assert(version);
		version = invalidateConnection(true);
		await connection.write(version, async () => {
			await chrome.storage.session.remove(['browserAuth', 'browserAuthError']);
			await clearStorage();
			await chrome.storage.local.set({ origin: selectedOrigin });
			origin = selectedOrigin;
		});
	}
	const { browserAuth } = await chrome.storage.session.get('browserAuth');
	connection.assert(version);
	if (completionJob || browserAuth?.startedAt > Date.now() - 900000) return { pending: true };
	const verifier = base64(crypto.getRandomValues(new Uint8Array(48)));
	const state = base64(crypto.getRandomValues(new Uint8Array(48)));
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
	const redirect = `${origin}${callbackPath}`;
	const params = new URLSearchParams({ client_id: client, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256', code_challenge: base64(new Uint8Array(digest)), state, client_type: 'browser', os: 'web', device_name: 'Type Relay Chrome' });
	await connection.write(version, async () => {
		await chrome.storage.session.set({ browserAuth: { verifier, state, redirect, startedAt: Date.now() } });
		await chrome.storage.session.remove('browserAuthError');
	});
	connection.assert(version);
	try {
		const tab = await chrome.tabs.create({ url: `${origin}/oauth/authorize?${params}` });
		if (connectJob !== job) {
			if (tab?.id !== undefined) await chrome.tabs.remove(tab.id).catch(() => undefined);
			throw new Error('Sign-in was cancelled.');
		}
	} catch (error) { if (version === connection.version) await connection.write(version, () => chrome.storage.session.remove('browserAuth')); throw error; }
	return { pending: true };
}

async function finishPending(tabId, url) {
	const version = connection.version;
	try {
		await originReady;
		if (!url.startsWith(origin + callbackPath)) return;
		const callback = new URL(url);
		if (callback.origin !== origin || callback.pathname !== callbackPath || callback.searchParams.getAll('state').length !== 1) return;
		const state = callback.searchParams.get('state');
		const { browserAuth } = await chrome.storage.session.get('browserAuth');
		if (version !== connection.version) return;
		if (completionJob?.state === state) return completionJob.promise;
		if (!browserAuth || browserAuth.startedAt <= Date.now() - 900000 || state !== browserAuth.state) return;
		const job = { state, promise: finishConnect(tabId, callback, browserAuth, version) };
		completionJob = job;
		try { await job.promise; } finally { if (completionJob === job) completionJob = null; }
	} catch (error) {
		if (version === connection.version) await connection.write(version, () => chrome.storage.session.set({ browserAuthError: error.message || String(error) }));
	}
}

async function finishConnect(tabId, callback, browserAuth, version) {
	const server = callback.origin;
	await connection.write(version, () => chrome.storage.session.remove('browserAuth'));
	let issued;
	try {
		if (callback.searchParams.getAll('code').length !== 1) throw new Error('Invalid Type Relay sign-in response');
		const response = await fetch(`${server}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', client_id: client, redirect_uri: browserAuth.redirect, code_verifier: browserAuth.verifier, code: callback.searchParams.get('code') }), redirect: 'error' });
		if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Sign-in failed');
		issued = { ...await response.json(), obtained_at: Date.now() };
		connection.assert(version);
		version = await clear();
		await connection.write(version, () => chrome.storage.local.set({ tokens: issued, account: issued.account }));
		issued = null;
		connection.assert(version);
		await chrome.tabs.remove(tabId).catch(() => undefined);
		connection.assert(version);
		await sync();
	} catch (error) {
		if (issued) await revoke(server, issued).catch(() => undefined);
		if (version === connection.version) await connection.write(version, () => chrome.storage.session.set({ browserAuthError: error.message || String(error) }));
	}
}

async function sync(checkAssets = false) {
	const version = connection.version;
	if (syncJob) {
		if (!checkAssets || syncJob.checkAssets) return syncJob;
		await syncJob.catch(() => undefined);
		connection.assert(version);
		return sync(true);
	}
	syncJob = (async () => {
		const stored = await chrome.storage.local.get(['items', 'cursor', 'prunedAssetCursor', 'offlineCount']);
		const cursor = resolveCursor(stored);
		const response = await request(`/api/v2/sync?cursor=${cursor}`);
		const snapshot = await response.json();
		if (snapshot.protocol !== 6) throw new Error('TypeRelay sync protocol mismatch');
		const items = mergeItems(Array.isArray(stored.items) ? stored.items : [], snapshot);
		const statisticsIdentity = snapshot.statistics_identity ? { server: origin, account: snapshot.statistics_identity.account, user: snapshot.statistics_identity.user } : null;
		const prune = checkAssets || cursor === 0 || snapshot.resync || snapshot.cursor !== stored.prunedAssetCursor || items.length !== stored.items?.length || snapshot.libraries.length > 0;
		const available = new Set();
		const countAvailable = () => items.filter(item => (item.content?.assets || []).every(id => available.has(id))).length;
		await connection.write(version, () => chrome.storage.local.set({ items, cursor: snapshot.cursor, statisticsIdentity, ...(prune && { prunedAssetCursor: null, offlineCount: countAvailable() }), ...(stored.offlineCount === undefined && stored.cursor !== stored.prunedAssetCursor && { lastSync: null }) }));
		if (prune) {
			const missing = new Set(items.flatMap(item => item.content?.assets || []));
			try {
				const cache = await connection.write(version, () => caches.open('typerelay-assets-v1'));
				const unreferenced = [];
				for (const key of await cache.keys()) {
					const id = key.url.split('/').at(-1);
					if (key.url === origin + assetPath(id) && missing.delete(id)) available.add(id);
					else unreferenced.push(key);
				}
				for (const key of unreferenced) await connection.write(version, () => cache.delete(key));
				let failed;
				for (const id of missing) {
					if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid asset ID');
					connection.assert(version);
					let image;
					try { image = await request(assetPath(id)); }
					catch (error) {
						connection.assert(version);
						if (error.status !== 404 && error.status !== 410) throw error;
						failed ??= error;
						continue;
					}
					await connection.write(version, () => cache.put(origin + assetPath(id), image));
					available.add(id);
				}
				if (failed) throw failed;
			} catch (error) {
				if (version === connection.version) await connection.write(version, () => chrome.storage.local.set({ offlineCount: countAvailable() }));
				throw error;
			}
		}
		await connection.write(version, () => chrome.storage.local.set({ lastSync: Date.now(), offlineCount: items.length, ...(prune && { prunedAssetCursor: snapshot.cursor }) }));
		await connection.write(version, () => usage.retain(statisticsIdentity));
		await usage.flush().catch(() => undefined);
		await connection.write(version, () => chrome.storage.session.remove('browserAuthError'));
		return { count: items.length, cursor: snapshot.cursor };
	})().finally(() => { if (version === connection.version) syncJob = null; });
	syncJob.checkAssets = checkAssets;
	return syncJob;
}

async function assetUrl(id) {
	const response = await (await caches.open('typerelay-assets-v1')).match(`${origin}${assetPath(id)}`);
	if (!response) throw new Error('Image unavailable offline; sync TypeRelay');
	const bytes = new Uint8Array(await response.arrayBuffer());
	let encoded = '';
	for (let offset = 0; offset < bytes.length; offset += 32768) encoded += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
	return `data:${response.headers.get('Content-Type') || 'application/octet-stream'};base64,${btoa(encoded)}`;
}

async function render(item, values = {}, preview = false) {
	const content = item.content;
	if (content.type === 'plain_text' || content.type === 'code') return { text: content.text, fields: [], enter_actions: 0 };
	if (content.type === 'template') return Runtime.template(content, values, preview);
	if (content.type === 'rich_text') {
		const assets = Object.fromEntries(await Promise.all((content.assets || []).map(async id => [id, await assetUrl(id)])));
		return Runtime.rich(content, values, preview, assets);
	}
	throw new Error('Unsupported snippet format');
}

async function prepared(id, values, preview) {
	const version = connection.version;
	const { item, statisticsIdentity } = await connection.write(version, () => preparedItem(id, version));
	if (!item) throw new Error('Snippet no longer available');
	const rendered = await render(item, values, preview);
	connection.assert(version);
	if (item.content.type === 'plain_text' || item.content.type === 'code') return { item, rendered, statisticsIdentity };
	return connection.write(version, async () => {
		const { item: current, statisticsIdentity } = await preparedItem(id, version);
		if (!current || current.library_id !== item.library_id || current.revision !== item.revision) throw new Error('This snippet changed. Search again.');
		return { item: current, rendered, statisticsIdentity };
	});
}

async function preparedItem(id, version) {
	const { items = [], statisticsIdentity } = await chrome.storage.local.get(['items', 'statisticsIdentity']);
	connection.assert(version);
	return { item: items.find(row => row.id === id), statisticsIdentity };
}

async function claim() {
	const platform = await chrome.runtime.getPlatformInfo();
	if (platform.os === 'cros') return true;
	if (!bridge) {
		try {
			bridge = chrome.runtime.connectNative('com.typerelay.bridge');
			bridge.onMessage.addListener(message => { if (message?.sequence && bridgeReplies.has(message.sequence)) { bridgeReplies.get(message.sequence)(message.ok === true); bridgeReplies.delete(message.sequence); } });
			bridge.onDisconnect.addListener(() => { bridge = null; for (const resolve of bridgeReplies.values()) resolve(false); bridgeReplies.clear(); });
		} catch { return false; }
	}
	const sequence = ++bridgeSequence;
	return new Promise(resolve => { bridgeReplies.set(sequence, resolve); bridge.postMessage({ sequence, active: true }); setTimeout(() => { if (bridgeReplies.has(sequence)) { bridgeReplies.delete(sequence); resolve(false); } }, 600); });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
	(async () => {
		await originReady;
		switch (message.type) {
			case 'ai-request': {
				if (!sender.url?.startsWith(chrome.runtime.getURL(''))) throw new Error('AI requests must be initiated from the extension UI.');
				const method = message.method || 'GET', path = message.path, version = connection.version;
				if (!(method === 'GET' && ['/settings', '/settings?scope=personal'].includes(path)) && !(method === 'PATCH' && path === '/settings') && !(method === 'POST' && path === '/search')) throw new Error('Unsupported extension AI request.');
				if (!message.connection) throw new Error('Sign in to TypeRelay');
				await connection.writes;
				connection.assert(version);
				const response = await request('/api/v2/ai' + path, { method, headers: { 'Content-Type': 'application/json' }, ...(message.body === undefined ? {} : { body: JSON.stringify(message.body) }) }, message.connection);
				const result = await response.json();
				connection.assert(version);
				return result;
			}
			case 'connect': { if (sender.url && new URL(sender.url).protocol !== 'chrome-extension:') throw new Error('Open extension settings to sign in.'); return connect(message.origin); }
			case 'disconnect': return disconnect();
			case 'sync': return sync(true);
			case 'status': {
				let auth = await chrome.storage.session.get(['browserAuth', 'browserAuthError']);
				if (auth.browserAuth) {
					const callbacks = await chrome.tabs.query({ url: `${origin}/*` });
					for (const tab of callbacks) if (tab.url?.startsWith(`${origin}${callbackPath}`)) await finishPending(tab.id, tab.url);
					auth = await chrome.storage.session.get(['browserAuth', 'browserAuthError']);
				}
				const platform = await chrome.runtime.getPlatformInfo();
				const version = connection.version;
				await connection.writes;
				const data = await chrome.storage.local.get(['tokens', 'offlineCount', 'lastSync', 'prefix']);
				if (data.offlineCount === undefined) {
					const legacy = await chrome.storage.local.get(['items', 'cursor', 'prunedAssetCursor']);
					if (legacy.cursor === legacy.prunedAssetCursor) data.offlineCount = legacy.items?.length;
					else {
						data.offlineCount = legacy.items?.filter(item => !item.content?.assets?.length).length;
						data.lastSync = undefined;
					}
				}
				connection.assert(version);
				return { connected: !!data.tokens, account: data.tokens?.account, aiConnection: connectionIdentity(data.tokens), count: data.offlineCount || 0, lastSync: data.lastSync, prefix: data.prefix || ';', origin, platform: platform.os, authPending: !!completionJob || auth.browserAuth?.startedAt > Date.now() - 900000, authError: auth.browserAuthError };
			}
			case 'cancel-connect': {
				if (completionJob) await disconnect();
				else {
					connectJob = null;
					await connection.write(invalidateConnection(), () => chrome.storage.session.remove(['browserAuth', 'browserAuthError']));
				}
				return { cancelled: true };
			}
			case 'snapshot': { const data = await chrome.storage.local.get(['items', 'prefix']); return { items: data.items || [], prefix: data.prefix || ';' }; }
			case 'prefix': { if (!",;./'[]\\`=".includes(message.value) || message.value.length !== 1) throw new Error('Invalid prefix'); await chrome.storage.local.set({ prefix: message.value }); return { prefix: message.value }; }
			case 'match': return Runtime.match(message.before, message.prefix, message.triggers);
			case 'usage': return connection.write(connection.version, () => usage.record(message.event));
			case 'prepare': return prepared(message.id, message.values || {}, !!message.preview);
			case 'claim': return { verified: sender.tab?.url && new URL(sender.tab.url).hostname === 'docs.google.com' ? false : await claim() };
			default: throw new Error('Unknown request');
		}
	})().then(value => reply({ ok: true, value }), error => reply({ ok: false, error: error.message || String(error) }));
	return true;
});

chrome.runtime.onInstalled.addListener(async details => { chrome.alarms.create('sync', { periodInMinutes: 2 }); if (['install', 'update'].includes(details.reason) && !(await chrome.storage.local.get('tokens')).tokens) await chrome.runtime.openOptionsPage(); });
chrome.runtime.onStartup.addListener(() => chrome.alarms.create('sync', { periodInMinutes: 2 }));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => { if (changeInfo.url) void finishPending(tabId, changeInfo.url); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'sync') void originReady.then(() => chrome.storage.local.get('tokens')).then(data => data.tokens && sync()).catch(() => undefined); });

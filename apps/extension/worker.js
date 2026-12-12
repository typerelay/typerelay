import { Runtime } from './runtime.js';
import { Usage } from './usage.js';
import { resolveCursor, mergeItems } from './merge.js';

let origin = 'https://app.typerelay.com';
const originReady = chrome.storage.local.get('origin').then(data => { origin = data.origin || origin; });
const client = 'typerelay-browser';
const usage = new Usage(path => request(path.path, path.options), () => origin);
const callbackPath = '/oauth/browser-callback';
const assetPath = id => `/api/v2/assets/${id}`;
let refreshJob;
let completionJob;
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
let bridge;
let bridgeVerified = false;
let bridgeSequence = 0;
const bridgeReplies = new Map();

const base64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

async function clear() {
	const version = ++connection.version;
	refreshJob = null; syncJob = null;
	await connection.write(version, async () => {
		await chrome.storage.local.remove(['tokens', 'items', 'cursor', 'prunedAssetCursor', 'account', 'lastSync', 'statisticsIdentity']);
		await usage.retain(null);
		await caches.delete('typerelay-assets-v1');
	});
	return version;
}

async function token(force = false) {
	const version = connection.version;
	const { tokens } = await chrome.storage.local.get('tokens');
	connection.assert(version);
	if (!tokens) throw new Error('Sign in to TypeRelay');
	if (!force && Date.now() < tokens.obtained_at + (tokens.expires_in - 60) * 1000) return tokens.access_token;
	refreshJob ||= (async () => {
		const response = await fetch(`${origin}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', client_id: client, refresh_token: tokens.refresh_token }), redirect: 'error' });
		connection.assert(version);
		if (!response.ok) { if (response.status === 401) await clear(); throw new Error((await response.json().catch(() => ({}))).error || 'Sign-in expired'); }
		const renewed = { ...await response.json(), obtained_at: Date.now() };
		await connection.write(version, () => chrome.storage.local.set({ tokens: renewed }));
		return renewed.access_token;
	})().finally(() => { if (connection.version === version) refreshJob = null; });
	return refreshJob;
}

async function request(path, options = {}) {
	const version = connection.version;
	const server = origin;
	const send = async force => { const access = await token(force); connection.assert(version); return fetch(`${server}${path}`, { ...options, headers: { ...options.headers, Authorization: `Bearer ${access}`, 'X-TypeRelay-Sync-Protocol': '6', 'X-TypeRelay-Personal-Abbreviations': '1', 'X-TypeRelay-Tab-Actions': '1' }, redirect: 'error' }); };
	let response = await send(false);
	connection.assert(version);
	if (response.status === 401) response = await send(true);
	connection.assert(version);
	if (!response.ok) { if (response.status === 401) await clear(); throw new Error((await response.json().catch(() => ({}))).error || `TypeRelay request failed (${response.status})`); }
	return response;
}

async function connect(selectedOrigin) {
	if (selectedOrigin && selectedOrigin !== origin) {
		const server = new URL(selectedOrigin);
		if (server.protocol !== 'https:' || server.origin !== selectedOrigin) throw new Error('Enter a valid HTTPS server.');
		if ((await chrome.storage.local.get('tokens')).tokens || completionJob) throw new Error('Sign out before changing servers.');
		if (!await chrome.permissions.contains({ origins: [`${selectedOrigin}/*`] })) throw new Error('Allow access to this server to sign in.');
		await chrome.storage.session.remove(['browserAuth', 'browserAuthError']);
		await clear();
		await chrome.storage.local.set({ origin: selectedOrigin });
		origin = selectedOrigin;
	}
	const { browserAuth } = await chrome.storage.session.get('browserAuth');
	if (browserAuth?.startedAt > Date.now() - 900000) return { pending: true };
	const verifier = base64(crypto.getRandomValues(new Uint8Array(48)));
	const state = base64(crypto.getRandomValues(new Uint8Array(48)));
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
	const redirect = `${origin}${callbackPath}`;
	const params = new URLSearchParams({ client_id: client, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256', code_challenge: base64(new Uint8Array(digest)), state, client_type: 'browser', os: 'web', device_name: 'Type Relay Chrome' });
	await chrome.storage.session.set({ browserAuth: { verifier, state, redirect, startedAt: Date.now() } });
	await chrome.storage.session.remove('browserAuthError');
	try { await chrome.tabs.create({ url: `${origin}/oauth/authorize?${params}` }); }
	catch (error) { await chrome.storage.session.remove('browserAuth'); throw error; }
	return { pending: true };
}

async function finishConnect(tabId, url) {
	await originReady;
	let version = connection.version;
	const { browserAuth } = await chrome.storage.session.get('browserAuth');
	if (!browserAuth || browserAuth.startedAt <= Date.now() - 900000) return;
	const callback = new URL(url);
	if (callback.origin !== origin || callback.pathname !== callbackPath || callback.searchParams.getAll('state').length !== 1 || callback.searchParams.get('state') !== browserAuth.state) return;
	await connection.write(version, () => chrome.storage.session.remove('browserAuth'));
	try {
		if (callback.searchParams.getAll('code').length !== 1) throw new Error('Invalid Type Relay sign-in response');
		const response = await fetch(`${origin}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', client_id: client, redirect_uri: browserAuth.redirect, code_verifier: browserAuth.verifier, code: callback.searchParams.get('code') }), redirect: 'error' });
		if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Sign-in failed');
		const tokens = { ...await response.json(), obtained_at: Date.now() };
		connection.assert(version);
		version = await clear();
		await connection.write(version, () => chrome.storage.local.set({ tokens, account: tokens.account }));
		await chrome.tabs.remove(tabId).catch(() => undefined);
		await sync();
	} catch (error) { if (version === connection.version) await connection.write(version, () => chrome.storage.session.set({ browserAuthError: error.message || String(error) })); }
}

function finishPending(tabId, url) {
	const version = connection.version;
	completionJob ||= finishConnect(tabId, url).catch(error => { if (version === connection.version) return connection.write(version, () => chrome.storage.session.set({ browserAuthError: error.message || String(error) })); }).finally(() => { completionJob = null; });
	return completionJob;
}

async function sync() {
	if (syncJob) return syncJob;
	const version = connection.version;
	syncJob = (async () => {
		const stored = await chrome.storage.local.get(['items', 'cursor', 'prunedAssetCursor']);
		const cursor = resolveCursor(stored);
		const response = await request(`/api/v2/sync?cursor=${cursor}`);
		const snapshot = await response.json();
		if (snapshot.protocol !== 6) throw new Error('TypeRelay sync protocol mismatch');
		const cache = await connection.write(version, () => caches.open('typerelay-assets-v1'));
		const items = mergeItems(Array.isArray(stored.items) ? stored.items : [], snapshot);
		const statisticsIdentity = snapshot.statistics_identity ? { server: origin, account: snapshot.statistics_identity.account, user: snapshot.statistics_identity.user } : null;
		const prune = cursor === 0 || snapshot.resync || snapshot.cursor !== stored.prunedAssetCursor || items.length !== stored.items?.length || snapshot.libraries.length > 0;
		await connection.write(version, async () => { await chrome.storage.local.set({ items, cursor: snapshot.cursor, lastSync: Date.now(), statisticsIdentity, ...(prune && { prunedAssetCursor: null }) }); await usage.retain(statisticsIdentity); });
		if (prune) {
			const referenced = new Set(items.flatMap(item => item.content?.assets || []));
			for (const key of await cache.keys()) {
				const id = key.url.split('/').at(-1);
				if (key.url !== origin + assetPath(id) || !referenced.delete(id)) await connection.write(version, () => cache.delete(key));
			}
			for (const id of referenced) {
				if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid asset ID');
				connection.assert(version);
				const image = await request(assetPath(id));
				await connection.write(version, () => cache.put(origin + assetPath(id), image));
			}
			await connection.write(version, () => chrome.storage.local.set({ prunedAssetCursor: snapshot.cursor }));
		}
		await usage.flush().catch(() => undefined);
		await connection.write(version, () => chrome.storage.session.remove('browserAuthError'));
		return { count: items.length, cursor: snapshot.cursor };
	})().finally(() => { if (version === connection.version) syncJob = null; });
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
	const { items = [] } = await chrome.storage.local.get('items');
	const item = items.find(row => row.id === id);
	if (!item) throw new Error('Snippet no longer available');
	const rendered = await render(item, values, preview);
	return connection.write(version, async () => {
		const { items = [], statisticsIdentity } = await chrome.storage.local.get(['items', 'statisticsIdentity']);
		connection.assert(version);
		const current = items.find(row => row.id === id);
		if (!current || current.library_id !== item.library_id || current.revision !== item.revision) throw new Error('This snippet changed. Search again.');
		return { item: current, rendered, statisticsIdentity };
	});
}

async function claim(active = true) {
	const platform = await chrome.runtime.getPlatformInfo();
	if (platform.os === 'cros') return true;
	if (!bridge) {
		try {
			bridge = chrome.runtime.connectNative('com.typerelay.bridge');
			bridge.onMessage.addListener(message => { if (message?.sequence && bridgeReplies.has(message.sequence)) { bridgeReplies.get(message.sequence)(message.ok === true); bridgeReplies.delete(message.sequence); bridgeVerified = message.ok === true; } });
			bridge.onDisconnect.addListener(() => { bridge = null; bridgeVerified = false; for (const resolve of bridgeReplies.values()) resolve(false); bridgeReplies.clear(); });
		} catch { return false; }
	}
	const sequence = ++bridgeSequence;
	return new Promise(resolve => { bridgeReplies.set(sequence, resolve); bridge.postMessage({ sequence, active }); setTimeout(() => { if (bridgeReplies.has(sequence)) { bridgeReplies.delete(sequence); resolve(false); } }, 600); });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
	(async () => {
		await originReady;
		switch (message.type) {
			case 'ai-request': {
				if (!sender.url?.startsWith(chrome.runtime.getURL(''))) throw new Error('AI requests must be initiated from the extension UI.');
				const method=message.method||'GET';const path=message.path;
				if (!(method==='GET'&&['/settings','/settings?scope=personal'].includes(path))&&!(method==='PATCH'&&path==='/settings')&&!(method==='POST'&&path==='/search')) throw new Error('Unsupported extension AI request.');
				const response=await request('/api/v2/ai'+path,{method,headers:{'Content-Type':'application/json'},...(message.body===undefined?{}:{body:JSON.stringify(message.body)})});
				return response.json();
			}
			case 'connect': { if (sender.url && new URL(sender.url).protocol !== 'chrome-extension:') throw new Error('Open extension settings to sign in.'); return connect(message.origin); }
			case 'disconnect': { connection.version++; refreshJob = null; syncJob = null; await request('/api/v2/connection', { method: 'DELETE' }).catch(() => undefined); await clear(); await chrome.storage.session.remove(['browserAuth', 'browserAuthError']); return { disconnected: true }; }
			case 'sync': return sync();
			case 'status': {
				let auth = await chrome.storage.session.get(['browserAuth', 'browserAuthError']);
				if (auth.browserAuth) {
					const callbacks = await chrome.tabs.query({ url: `${origin}/*` });
					for (const tab of callbacks) if (tab.url?.startsWith(`${origin}${callbackPath}`)) await finishPending(tab.id, tab.url);
					auth = await chrome.storage.session.get(['browserAuth', 'browserAuthError']);
				}
				const data = await chrome.storage.local.get(['tokens', 'items', 'lastSync', 'prefix']);
				const platform = await chrome.runtime.getPlatformInfo();
				return { connected: !!data.tokens, count: data.items?.length || 0, lastSync: data.lastSync, bridgeVerified: platform.os === 'cros' || await claim(false), prefix: data.prefix || ';', origin, platform: platform.os, authPending: auth.browserAuth?.startedAt > Date.now() - 900000, authError: auth.browserAuthError };
			}
			case 'cancel-connect': { if (completionJob) await clear(); else { connection.version++; refreshJob = null; syncJob = null; } await chrome.storage.session.remove(['browserAuth', 'browserAuthError']); return { cancelled: true }; }
			case 'snapshot': { const data = await chrome.storage.local.get(['items', 'prefix']); return { items: data.items || [], prefix: data.prefix || ';' }; }
			case 'focus': { if (sender.tab?.id == null || sender.frameId == null) return {}; await chrome.storage.session.set({ [`frame-${sender.tab.id}`]: sender.frameId }); return {}; }
			case 'insert': {
				const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
				if (!tab?.id) throw new Error('No active Chrome tab');
				if (tab.url && new URL(tab.url).hostname === 'docs.google.com') throw new Error('Google Docs insertion is not supported yet. Copy your snippet and paste it into the document.');
				if (tab.url && !/^https?:/.test(tab.url)) throw new Error('Open a web page and focus an editable field before inserting.');
				const state = await chrome.storage.session.get(`frame-${tab.id}`);
				const frameId = state[`frame-${tab.id}`] ?? 0;
				let response;
				try { response = await chrome.tabs.sendMessage(tab.id, { type: 'insert', id: message.id }, { frameId }); }
				catch (error) {
					if (!error.message?.includes('Receiving end does not exist')) throw error;
					try { await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, files: ['content.js'] }); }
					catch { throw new Error('Cannot access this page. Reload it, allow Type Relay site access, and focus an editable field before trying again.'); }
					try { response = await chrome.tabs.sendMessage(tab.id, { type: 'insert', id: message.id }, { frameId }); }
					catch { throw new Error('Reload this page and focus an editable field before trying again.'); }
				}
				if (!response?.ok) throw new Error(response?.error || 'Focus an editable field first');
				return {};
			}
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

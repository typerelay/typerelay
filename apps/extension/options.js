import { ServerRegion } from './server-region.js';
import { send } from './messages.js';
import { AiClient } from './ai.js';
let aiOrigin = '', aiConnection = null;
const ai = new AiClient({ request: (path, method = 'GET', body) => send({ type: 'ai-request', path, method, body, connection: aiConnection }), identity: () => aiConnection, notify: (message, icon) => Swal.fire({ toast: true, position: "top-end", title: message, icon: icon || "success", timer: 4000, showConfirmButton: false }), manage: () => chrome.tabs.create({ url: aiOrigin + '/?account=' + encodeURIComponent(ai.status?.identity?.account || '') + '#settings-ai' }) });

const $ = selector => document.querySelector(selector);
let prefix = ';';
let prefixVersion = 0;
let prefixSaving = false;
let connected = false;
let logoutWarning = '';
let syncBusy = false;
let connectBusy = false;
let refreshSerial = 0;
let selectedOrigin;
const serverRegion = new ServerRegion($('#server-form'), true);

$('#version').textContent = `Typerelay Extension Version ${chrome.runtime.getManifest().version}`;

function setConnectBusy(value) {
	connectBusy = value;
	serverRegion.disabled = value;
	$('#connect').disabled = value;
	$('#restart-connect').disabled = value;
}

async function refresh() {
	const serial = ++refreshSerial;
	const prefixAtRequest = prefixVersion;
	const canRefreshPrefix = !prefixSaving;
	let state;
	try { state = await send({ type: 'status' }); }
	catch (error) { if (serial === refreshSerial) throw error; return; }
	if (serial !== refreshSerial) return;
	if (state.aiConnection !== aiConnection) { ai.reset(); aiConnection = state.aiConnection; }
	aiOrigin = state.origin;
	if (state.connected && !ai.status) void ai.refresh().catch(() => ai.update());
	connected = state.connected;
	const workspace = state.origin + '/' + (state.account ? '?account=' + encodeURIComponent(state.account) : '');
	$('#statistics-link').href = workspace + (state.account ? '&view=statistics' : '') + '#statistics';
	$('#account-state').textContent = state.connected ? `Signed in to ${state.origin}` : state.authPending ? 'Finish sign-in in the Chrome tab.' : '';
	if (connected || state.authPending) logoutWarning = '';
	$('#auth-error').textContent = state.authError || logoutWarning;
	$('#auth-error').hidden = !$('#auth-error').textContent;
	$('#server-form').hidden = state.connected || !!state.authPending;
	if (!selectedOrigin) { selectedOrigin = new URL(state.origin); serverRegion.set(state.origin); }
	$('#restart-connect').hidden = state.connected || !state.authPending;
	$('#disconnect').hidden = !state.connected;
	$('#sync').disabled = !state.connected || syncBusy;
	$('#sync-summary').textContent = state.connected ? `${state.count} snippets available offline.` : 'Sign in to sync your snippets.';
	$('#last-sync').textContent = state.lastSync ? `Last synced ${new Date(state.lastSync).toLocaleString()}` : '';
	if (canRefreshPrefix && !prefixSaving && prefixAtRequest === prefixVersion) $('#prefix').value = prefix = state.prefix;
	$('#edit').href = workspace;
}

$('#server-form').addEventListener('submit', async event => {
	event.preventDefault();
	if (connectBusy || connected) return;
	setConnectBusy(true);
	try {
		$('#auth-error').hidden = true;
		const value = serverRegion.value.trim().replace(/^https:\/\//i, '');
		const server = value === selectedOrigin?.host ? selectedOrigin : new URL(`https://${value}`);
		if (!value || server.username || server.password || server.pathname !== '/' || server.search || server.hash || /[\s\\/?#@]/.test(value)) throw new Error('Enter a server hostname, without a path.');
		if (!await chrome.permissions.request({ origins: [`${server.origin}/*`] })) throw new Error('Allow access to this server to sign in.');
		await send({ type: 'connect', origin: server.origin });
		selectedOrigin = server;
		serverRegion.set(server.origin);
		await refresh();
	} catch (error) { $('#auth-error').textContent = error.message; $('#auth-error').hidden = false; }
	finally { setConnectBusy(false); }
});
$('#restart-connect').addEventListener('click', async () => { setConnectBusy(true); try { await send({ type: 'cancel-connect' }); await send({ type: 'connect' }); await refresh(); } catch (error) { $('#auth-error').textContent = error.message; $('#auth-error').hidden = false; } finally { setConnectBusy(false); } });
$('#disconnect').addEventListener('click', async () => {
	const button = $('#disconnect'); button.disabled = true;
	try {
		const result = await send({ type: 'disconnect' });
		logoutWarning = result.revoked === false ? 'Logged out on this browser. We could not confirm logout on the server. Revoke this extension in Settings under Devices.' : '';
		await refresh();
	} catch (error) { $('#auth-error').textContent = error.message; $('#auth-error').hidden = false; }
	finally { button.disabled = false; }
});
$('#sync').addEventListener('click', async () => { syncBusy = true; $('#sync').disabled = true; $('#sync-status').textContent = 'Syncing…'; try { await send({ type: 'sync' }); await refresh(); $('#sync-status').textContent = 'Synced'; } catch (error) { $('#sync-status').textContent = error.message; } finally { syncBusy = false; $('#sync').disabled = !connected; } });
$('#prefix').addEventListener('change', async event => {
	if (prefixSaving) return;
	const control = event.target, value = control.value;
	prefixVersion++; prefixSaving = control.disabled = true;
	try { await send({ type: 'prefix', value }); control.value = prefix = value; $('#prefix-status').textContent = 'Saved'; }
	catch (error) { control.value = prefix; $('#prefix-status').textContent = error.message; }
	finally { prefixSaving = control.disabled = false; }
});
chrome.storage.onChanged.addListener((changes, area) => {
	const old = changes.tokens?.oldValue, next = changes.tokens?.newValue;
	const changed = area === 'local' && (changes.origin || (changes.tokens && (!old || !next || old.account !== next.account || old.device !== next.device)));
	if (changed) { aiConnection = null; ai.reset(); }
	if ((area === 'local' && ['origin', 'tokens', 'items', 'offlineCount', 'lastSync'].some(key => key in changes)) || (area === 'session' && ['browserAuth', 'browserAuthError'].some(key => key in changes))) void refresh().catch(error => { $('#auth-error').textContent = error.message; $('#auth-error').hidden = false; });
});
window.addEventListener('focus', () => void refresh().catch(() => undefined));
void refresh().catch(error => { $('#auth-error').textContent = error.message; $('#auth-error').hidden = false; });

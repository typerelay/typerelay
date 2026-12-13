import { send } from './messages.js';
import { promptFields } from './prompt.js';
import { AiClient } from './ai.js';

const $ = selector => document.querySelector(selector);
let items = [];
let matches = [];
let selectedIndex = -1;
let openingOptions = false;
let copying = null;
let session = 0;
let updates = 0;
let aiOrigin = '', aiConnection = null;
const ai = new AiClient({ request: (path, method = 'GET', body) => send({ type: 'ai-request', path, method, body, connection: aiConnection }), identity: () => aiConnection, notify: (message, icon) => Swal.fire({ toast: true, position: "top-end", title: message, icon: icon || "success", timer: 4000, showConfirmButton: false }), manage: () => chrome.tabs.create({ url: aiOrigin + '/?account=' + encodeURIComponent(ai.status?.identity?.account || '') + '#settings-ai' }) });
ai.bindSearch(document.querySelector('[data-ai-search]'),async()=>({libraries:[...new Set(items.map(item=>item.library_id))]}),async result=>{let current=await send({type:'snapshot'});if(current.items?.some(item=>!Number.isSafeInteger(item.revision))){await send({type:'sync'});current=await send({type:'snapshot'});}const item=current.items?.find(item=>item.id===result.id&&item.library_id===result.library);if(!item||item.revision!==result.revision)throw Error('This snippet changed. Sync and search again.');await copy(item);});
function status(message) { $('#status').textContent = message; $('#status').hidden = !message; }

async function openSettings() {
	if (openingOptions) return;
	openingOptions = true;
	try { await chrome.runtime.openOptionsPage(); window.close(); }
	catch (error) { openingOptions = false; status(error.message); }
}

function keyNames(rendered) { return [rendered.enter_actions && 'Enter', rendered.tab_actions && 'Tab'].filter(Boolean).join(' and '); }

function requireCopyable(rendered) {
	const keys = keyNames(rendered);
	if (keys) throw new Error('Snippets with ' + keys + ' key actions cannot be copied. Clipboard unchanged.');
}

async function copy(item) {
	if (copying) return;
	copying = item;
	const version = session;
	status('');
	const row = document.getElementById('result-' + item.id);
	row?.setAttribute('aria-busy', 'true');
	try {
		if (!Number.isSafeInteger(item.revision)) {
			await send({ type: 'sync' });
			await refresh();
			throw Error('Snippet list refreshed. Select the snippet again.');
		}
		const prepare = async (values, preview) => {
			const result = await send({ type: 'prepare', id: item.id, values, preview });
			if (version !== session || copying !== item) throw Error('This snippet is no longer available.');
			if (result.item.library_id !== item.library_id || result.item.revision !== item.revision) { await refresh(); throw Error('This snippet changed. Search again.'); }
			return result;
		};
		const preview = await prepare({}, true);
		requireCopyable(preview.rendered);
		const fields = preview.rendered.fields || [];
		let values = {};
		if (fields.length) {
			const panel = $('#copy-prompt');
			panel.replaceChildren($('#prompt-template').content.cloneNode(true));
			$('#signed-in').hidden = true;
			panel.hidden = false;
			try { values = await promptFields(panel, preview.rendered, 'Copy'); }
			finally {
				panel.hidden = true; panel.replaceChildren();
				if (version === session) { $('#signed-in').hidden = false; $('#search').focus(); }
			}
			if (values === null) return;
		}
		const result = await prepare(values, false);
		requireCopyable(result.rendered);
		if (result.item.content.type === 'rich_text' && result.rendered.html) {
			await window.navigator.clipboard.write([new window.ClipboardItem({ 'text/plain': new Blob([result.rendered.text], { type: 'text/plain' }), 'text/html': new Blob([result.rendered.html], { type: 'text/html' }) })]);
		} else await window.navigator.clipboard.writeText(result.rendered.text);
		await send({ type: 'usage', event: { event_id: crypto.randomUUID(), identity: result.statisticsIdentity, library: result.item.library_id, snippet: result.item.id, shared: result.item.shared, action: 'copy', client: 'extension', occurred_at: new Date().toISOString(), characters: Math.max(0, (result.rendered.characters ?? [...result.rendered.text].length)) } }).catch(() => undefined);
		if (result.rendered.cursor) status('Copied text. Cursor positioning was omitted.'); else window.close();
	} catch (error) { status(error.message); }
	finally { if (copying === item) copying = null; row?.removeAttribute('aria-busy'); }
}

function select(index, scroll = false) {
	selectedIndex = matches.length ? (index + matches.length) % matches.length : -1;
	for (const [position, row] of [...$('#results').children].entries()) row.setAttribute('aria-selected', String(position === selectedIndex));
	const selected = $('#results').children[selectedIndex];
	if (selected) { $('#search').setAttribute('aria-activedescendant', selected.id); if (scroll) selected.scrollIntoView?.({ block: 'nearest' }); }
	else $('#search').removeAttribute('aria-activedescendant');
}

function results(preserve = false) {
	const selectedId = preserve && matches[selectedIndex]?.id;
	const query = $('#search').value.trim().toLowerCase();
	const list = $('#results');
	if (!query) { matches = []; list.replaceChildren(); list.hidden = true; $('#search').setAttribute('aria-expanded', 'false'); $('#search-message').hidden = true; $('#search-message').textContent = ''; select(-1); return; }
	matches = items.filter(item => [item.trigger, item.title, item.library].some(value => value?.toLowerCase().includes(query))).slice(0, 20);
	const existing = new Map([...list.children].map(row => [row.id, row]));
	for (const [index, item] of matches.entries()) {
		const id = 'result-' + item.id;
		const signature = JSON.stringify([item.library_id, item.revision, item.title, item.trigger, item.library, item.abbreviation_collision]);
		const previous = existing.get(id);
		if (preserve && Number.isSafeInteger(item.revision) && previous?.dataset.signature === signature) {
			if (previous !== list.children[index]) list.insertBefore(previous, list.children[index] || null);
			existing.delete(id);
			continue;
		}
		const row = $('#result-template').content.firstElementChild.cloneNode(true);
		row.id = id;
		row.dataset.signature = signature;
		row.querySelector('strong').textContent = item.title || item.trigger || 'Untitled snippet';
		row.querySelector('small').textContent = item.library + ' · ' + (item.trigger || 'Search only') + (item.abbreviation_collision ? ' · Abbreviation paused: duplicate' : '');
		row.querySelector('.result-summary').addEventListener('click', () => void copy(item));
		const detail = row.querySelector('.detail');
		const preview = row.querySelector('.preview');
		preview.id = 'preview-' + item.id;
		detail.setAttribute('aria-controls', preview.id);
		let previewSerial = 0;
		detail.addEventListener('click', async () => {
			select(matches.findIndex(match => match.id === item.id));
			$('#search').focus({ preventScroll: true });
			const serial = ++previewSerial;
			preview.hidden = !preview.hidden;
			detail.setAttribute('aria-expanded', String(!preview.hidden));
			if (preview.hidden) return;
			const message = preview.querySelector('.preview-status');
			const plain = preview.querySelector('.preview-text');
			const rich = preview.querySelector('.preview-rich');
			message.textContent = 'Loading…';
			message.hidden = false;
			plain.hidden = true;
			rich.hidden = true;
			try {
				const result = await send({ type: 'prepare', id: item.id, preview: true });
				if (!row.isConnected || serial !== previewSerial) return;
				if (result.item.content.type === 'rich_text' && result.rendered.html) {
					const parser = new window.DOMParser();
					const shell = parser.parseFromString($('#preview-shell').innerHTML, 'text/html');
					const content = document.createElement('template');
					content.innerHTML = result.rendered.html;
					for (const element of content.content.querySelectorAll('script, style, meta, link, base, iframe, object, embed, form')) element.remove();
					for (const element of content.content.querySelectorAll('*')) for (const attribute of [...element.attributes]) if (!['src', 'alt', 'width', 'height', 'colspan', 'rowspan'].includes(attribute.name) || (attribute.name === 'src' && (element.tagName !== 'IMG' || !/^data:image\//i.test(attribute.value)))) element.removeAttribute(attribute.name);
					shell.querySelector('#preview-content').replaceChildren(...content.content.childNodes);
					rich.srcdoc = shell.documentElement.outerHTML;
					rich.hidden = false;
				} else { plain.textContent = result.rendered.cursor ? result.rendered.text.slice(0, result.rendered.cursor.utf16) + '▏ [Cursor position]' + result.rendered.text.slice(result.rendered.cursor.utf16) : result.rendered.text; plain.hidden = false; }
				const keys = keyNames(result.rendered);
				message.textContent = keys ? 'This snippet uses ' + keys + ' key actions. Use the desktop app to run them.' : '';
				message.hidden = !keys;
			} catch (error) { if (row.isConnected && serial === previewSerial) message.textContent = error.message; }
		});
		list.insertBefore(row, list.children[index] || null);
	}
	for (const row of existing.values()) row.remove();
	list.hidden = !matches.length;
	$('#search').setAttribute('aria-expanded', String(!!matches.length));
	$('#search-message').hidden = !!matches.length;
	$('#search-message').textContent = matches.length ? '' : 'No snippets found.';
	select(Math.max(0, matches.findIndex(item => item.id === selectedId)));
}

async function refresh() {
	const version = session;
	const state = await send({ type: 'status' });
	if (version !== session) return;
	if (state.aiConnection !== aiConnection) { ai.reset(); aiConnection = state.aiConnection; }
	aiOrigin = state.origin;
	$('#open-app').href = state.origin + '/' + (state.account ? '?account=' + encodeURIComponent(state.account) : '');
	$('#open-app').hidden = !state.origin;
	if (!state.connected) { $('#signed-out').hidden = false; $('#signed-in').hidden = true; status(state.authError || 'Sign in from options.'); await openSettings(); return; }
	$('#signed-out').hidden = true;
	$('#signed-in').hidden = false;
	status(state.authError || '');
	void ai.refresh().then(() => {
		if (version === session) $('#ai-create').href = aiOrigin + '/?account=' + encodeURIComponent(ai.status?.identity?.account || '') + '#ai-create';
	}).catch(() => ai.update());
	const before = updates;
	const snapshot = await send({ type: 'snapshot' });
	if (version !== session) return;
	if (updates === before) { items = snapshot.items; results(true); }
	$('#search').focus();
}

$('#settings').addEventListener('click', () => void openSettings());
$('#search').addEventListener('input', () => results());
$('#search').addEventListener('keydown', event => {
	if (event.key === 'ArrowDown' && matches.length) { event.preventDefault(); select(selectedIndex + 1, true); }
	if (event.key === 'ArrowUp' && matches.length) { event.preventDefault(); select(selectedIndex - 1, true); }
	if (event.key === 'Enter' && !event.isComposing && !event.repeat && selectedIndex >= 0) { event.preventDefault(); void copy(matches[selectedIndex]); }
});
void refresh().catch(error => status(error.message));

chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local') return;
	const old = changes.tokens?.oldValue;
	const next = changes.tokens?.newValue;
	const changed = changes.server || changes.origin || (changes.tokens && (!old || !next || old.account !== next.account || old.device !== next.device || old.user !== next.user));
	if (!changed && !changes.items) return;
	updates++;
	items = changed ? [] : changes.items.newValue || [];
	if (changed) {
		session++;
		$('#open-app').hidden = true;
		aiConnection = null;
		ai.reset();
		$('#signed-in').hidden = true;
		$('#search').value = '';
		$('[data-ai-query]').value = '';
	} else {
		ai.cancel();
		for (const row of document.querySelectorAll('[data-ai-result]')) {
			if (!items.some(item => item.id === row.dataset.snippet && item.library_id === row.dataset.library && item.revision === Number(row.dataset.revision))) row.remove();
		}
	}
	$('[data-ai-search-status]').textContent = '';
	if (copying && !items.some(item => item.id === copying.id && item.library_id === copying.library_id && item.revision === copying.revision)) {
		copying = null;
		$('#copy-prompt [data-cancel]')?.click();
	}
	results(true);
	if (changes.tokens && !next) { $('#signed-out').hidden = false; status('Sign in from options.'); }
	else if (changed) void refresh().catch(error => status(error.message));
});

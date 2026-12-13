(() => {
if (globalThis.typeRelayContentReady) return;
globalThis.typeRelayContentReady = true;

const triggers = new Map();
let prefix = ';';
let ownedUntil = 0;
const MAX_BEFORE = 128;
let promptCancel;
let session = 0;
const confirmingKeys = new Set();
const expansionEditors = new Map();
const googleDocs = [location.origin, ...Array.from(location.ancestorOrigins || [])].includes('https://docs.google.com');

const send = async message => { const response = await chrome.runtime.sendMessage(message); if (!response?.ok) throw new Error(response?.error || 'TypeRelay is unavailable'); return response.value; };

function editorFor(target) {
	if (!(target instanceof Element)) return null;
	if (target instanceof HTMLTextAreaElement) return !target.disabled && !target.readOnly ? target : null;
	if (target instanceof HTMLInputElement) return ['text', 'search'].includes(target.type) && !target.disabled && !target.readOnly ? target : null;
	const editable = target.closest('[contenteditable]');
	return editable?.isContentEditable ? editable : null;
}

function selectionFor(editor) {
	if (editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement) return { start: editor.selectionStart, end: editor.selectionEnd, direction: editor.selectionDirection };
	const selection = editor.ownerDocument.getSelection();
	return selection?.rangeCount && editor.contains(selection.anchorNode) ? selection.getRangeAt(0).cloneRange() : null;
}

function moved(saved, current) {
	if (!current) return false;
	if ('start' in saved) return saved.start !== current.start || saved.end !== current.end;
	return !current.collapsed || saved.compareBoundaryPoints(Range.START_TO_START, current) !== 0;
}

function beforeCaret(editor, saved = selectionFor(editor)) {
	if (!saved) return null;
	if ('start' in saved) return saved.start === saved.end ? editor.value.slice(Math.max(0, saved.start - MAX_BEFORE), saved.start) : null;
	if (!saved.collapsed || !editor.contains(saved.startContainer)) return null;
	// The matcher only reads the last 128 characters, so walk text nodes backwards from the caret instead of copying the whole field.
	const container = saved.startContainer;
	const walker = editor.ownerDocument.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
	let text = '';
	let node;
	if (container.nodeType === Node.TEXT_NODE) { text = container.data.slice(Math.max(0, saved.startOffset - MAX_BEFORE), saved.startOffset); walker.currentNode = container; node = walker.previousNode(); }
	else { const next = container.childNodes[saved.startOffset]; walker.currentNode = next || container; node = next ? walker.previousNode() : walker.lastChild() || walker.previousNode(); }
	while (node && text.length < MAX_BEFORE) { text = node.data.slice(text.length - MAX_BEFORE) + text; node = walker.previousNode(); }
	return text.slice(-MAX_BEFORE);
}

function restore(editor, saved) {
	editor.focus();
	if ('start' in saved) editor.setSelectionRange(saved.start, saved.end, saved.direction);
	else { const selection = editor.ownerDocument.getSelection(); selection.removeAllRanges(); selection.addRange(saved); }
}

function reinsertDelimiter(editor, saved, key, expected) {
	if (!editor.isConnected || !saved || document.activeElement !== editor || !document.hasFocus()) return;
	const text = key === ' ' ? ' ' : editor instanceof HTMLInputElement ? '' : '\n';
	if (!text) return;
	try { insert(editor, saved, expected, 0, { text }); } catch { /* A changed or unavailable field must stay untouched. */ }
}

async function notice(message) {
	try {
		const host = document.createElement('div');
		const shadow = host.attachShadow({ mode: 'closed' });
		const css = await fetch(chrome.runtime.getURL('notice.css')).then(response => response.text());
		const style = document.createElement('style');
		style.textContent = css;
		const panel = document.createElement('div');
		panel.className = 'notice';
		panel.setAttribute('role', 'alert');
		const text = document.createElement('span');
		text.textContent = message;
		panel.append(text);
		shadow.append(style, panel);
		document.documentElement.append(host);
		setTimeout(() => host.remove(), 5000);
	} catch { /* The page can still use its unchanged field when a notice cannot load. */ }
}

async function promptFields(rendered, editor, saved, version) {
	const host = document.createElement('div');
	host.style.position = 'fixed';
	host.style.zIndex = '2147483647';
	host.style.inset = '0';
	const shadow = host.attachShadow({ mode: 'closed' });
	const html = await fetch(chrome.runtime.getURL('prompt.html')).then(response => response.text());
	const css = await fetch(chrome.runtime.getURL('prompt.css')).then(response => response.text());
	if (session !== version || promptCancel || document.activeElement !== editor || !document.hasFocus()) return null;
	const style = document.createElement('style');
	style.textContent = css;
	shadow.append(style);
	const panel = document.createElement('div');
	panel.innerHTML = html;
	shadow.append(panel);
	const cancel = shadow.querySelector('[data-cancel]');
	promptCancel = cancel;
	(editor.closest('dialog, [role="dialog"], [aria-modal="true"]') || document.documentElement).append(host);
	try {
		const { promptFields } = await import(chrome.runtime.getURL('prompt.js'));
		if (session !== version || document.activeElement !== editor || !document.hasFocus()) return null;
		return await promptFields(shadow, rendered);
	} finally {
		const focused = document.activeElement === host && document.hasFocus();
		host.remove();
		if (promptCancel === cancel) promptCancel = null;
		if (focused && editor.isConnected) restore(editor, selectionFor(editor) || saved);
	}
}

function insert(editor, saved, expected, erase, rendered, rich) {
	if (!editor.isConnected || !saved) throw new Error('The original field is no longer available');
	if (editor instanceof HTMLInputElement && /[\r\n]/.test(rendered.text)) throw new Error('This single-line field cannot insert multiline text. Use a textarea or Copy.');
	if (expected && (editorFor(editor) !== editor || !beforeCaret(editor, saved)?.endsWith(expected))) throw new Error('The field changed; abbreviation left unchanged');
	const current = expected && selectionFor(editor);
	if (!current || !moved(saved, current)) return replaceSelection(editor, saved, expected, erase, rendered, rich);
	// Live DOM ranges track edits. Text controls need offsets adjusted by the actual inserted length.
	const length = editor.value?.length;
	try {
		replaceSelection(editor, saved, expected, erase, rendered, rich);
		if ('start' in current) {
			const adjust = offset => offset >= saved.start ? offset + editor.value.length - length : Math.min(offset, saved.start - erase);
			current.start = adjust(current.start);
			current.end = adjust(current.end);
		}
	} finally { if (document.activeElement === editor) restore(editor, current); }
}

function replaceSelection(editor, saved, expected, erase, rendered, rich) {
	restore(editor, saved);
	if (editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement) {
		const start = editor.selectionStart;
		const begin = erase ? start - erase : start;
		const end = erase ? start : editor.selectionEnd;
		if (editor.maxLength >= 0 && editor.value.length - (end - begin) + rendered.text.length > editor.maxLength) throw new Error('This field is too short for the complete snippet. Field unchanged.');
		editor.setSelectionRange(begin, end);
		if (!document.execCommand('insertText', false, rendered.text)) { restore(editor, saved); throw new Error('This field rejected an undoable insertion'); }
		if (rendered.cursor) editor.setSelectionRange(begin + rendered.cursor.utf16, begin + rendered.cursor.utf16);
		return;
	}
	const selection = editor.ownerDocument.getSelection();
	if (erase) { selection.collapseToEnd(); for (let index = 0; index < erase; index++) selection.modify('extend', 'backward', 'character'); }
	if (erase && expected && selection.toString() !== expected) { restore(editor, saved); throw new Error('The rich editor moved; abbreviation left unchanged'); }
	if (rich && rendered.html) {
		// Chrome can insert the HTML but report failure when its final node is formatting whitespace.
		if (!document.execCommand('insertHTML', false, rendered.html.trim())) { restore(editor, saved); throw new Error('This editor rejected formatted insertion'); }
	} else if (!document.execCommand('insertText', false, rendered.text)) { restore(editor, saved); throw new Error('This editor rejected insertion'); }
	if (rendered.cursor) { for (let index = 0; index < rendered.cursor.backward_graphemes; index++) selection.modify('move', 'backward', 'character'); }
}

function requireSupported(rendered) {
	const keys = [rendered.enter_actions && 'Enter', rendered.tab_actions && 'Tab'].filter(Boolean).join(' and ');
	if (keys) throw new Error('Chrome cannot perform ' + keys + ' key actions. The field was left unchanged.');
}

async function expand(editor, saved, match, expected, erase, version) {
	const unchanged = item => item?.id === match.id && item.library_id === match.library_id && item.revision === match.revision && item.trigger === match.trigger && (!match.content || item.content?.type === match.content.type) && !item.abbreviation_collision;
	const prepare = async (values, preview) => {
		const result = await send({ type: 'prepare', id: match.id, values, preview });
		if (session !== version || prefix !== expected[0] || !unchanged(result.item) || !unchanged(triggers.get(match.trigger))) throw new Error('Abbreviation changed');
		return result;
	};
	let values = {};
	if (!['plain_text', 'code'].includes(match.content?.type)) {
		const preview = await prepare({}, true);
		requireSupported(preview.rendered);
		if (document.activeElement !== editor || !document.hasFocus()) throw new Error('The original field lost focus; abbreviation left unchanged');
		if (preview.rendered.fields?.length) values = await promptFields(preview.rendered, editor, saved, version);
		if (values === null || session !== version) return;
	}
	const result = await prepare(values, false);
	requireSupported(result.rendered);
	if (document.activeElement !== editor || !document.hasFocus()) throw new Error('The original field lost focus; abbreviation left unchanged');
	insert(editor, saved, expected, erase, result.rendered, result.item.content.type === 'rich_text');
	await send({ type: 'usage', event: { event_id: crypto.randomUUID(), identity: result.statisticsIdentity, library: result.item.library_id, snippet: result.item.id, shared: result.item.shared, action: 'insert', client: 'extension', occurred_at: new Date().toISOString(), characters: Math.max(0, (result.rendered.characters ?? [...result.rendered.text].length) - erase) } }).catch(() => undefined);
}

function updateTriggers(items) {
	triggers.clear();
	for (const item of items) {
		if (!item.abbreviation_collision && typeof item.trigger === 'string' && /^[a-z0-9-]{1,63}$/.test(item.trigger)) triggers.set(item.trigger, item);
	}
	void claim();
}

async function claim() {
	if (googleDocs || !triggers.size) { ownedUntil = 0; return; }
	if (!document.hasFocus() || !editorFor(document.activeElement) || promptCancel) { ownedUntil = 0; return; }
	try { if ((await send({ type: 'claim' })).verified && triggers.size) ownedUntil = Date.now() + 650; else ownedUntil = 0; } catch { ownedUntil = 0; }
}

let itemsChanged = false;
let prefixChanged = false;
chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local') return;
	const old = changes.tokens?.oldValue;
	const next = changes.tokens?.newValue;
	if (changes.server || changes.origin || (changes.tokens && (!old || !next || old.account !== next.account || old.device !== next.device || old.user !== next.user))) {
		session++;
		promptCancel?.click();
		itemsChanged = true;
		updateTriggers([]);
	}
	if (changes.items) { itemsChanged = true; updateTriggers(changes.items.newValue || []); }
	if (changes.prefix) { prefixChanged = true; prefix = changes.prefix.newValue || ';'; }
});

void send({ type: 'snapshot' }).then(snapshot => {
	if (!itemsChanged) updateTriggers(snapshot.items || []);
	if (!prefixChanged) prefix = snapshot.prefix;
}).catch(() => undefined);
// Heartbeat must stay under the native 700 ms browser lease (crates/client/src/browser_lease.rs) or both sides expand.
setInterval(claim, 400);

window.addEventListener('blur', () => confirmingKeys.clear());
document.addEventListener('focusin', event => { if (editorFor(event.target)) void claim(); }, true);
document.addEventListener('keyup', event => { if (event.isTrusted && confirmingKeys.delete(event.code || event.key)) { event.preventDefault(); event.stopImmediatePropagation(); } }, true);

document.addEventListener('keydown', event => {
	if (!event.isTrusted || ![' ', 'Enter'].includes(event.key)) return;
	const editor = editorFor(event.target);
	const pending = expansionEditors.get(editor);
	if (confirmingKeys.has(event.code || event.key) || (pending && !promptCancel && !moved(pending, selectionFor(editor)))) { confirmingKeys.add(event.code || event.key); event.preventDefault(); event.stopImmediatePropagation(); return; }
	if (pending || event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || promptCancel || Date.now() > ownedUntil) return;
	if (!editor) return;
	const before = beforeCaret(editor);
	if (!before) return;
	const match = before.match(/[,;./'\[\]\\`=][a-z0-9-]{1,63}$/);
	if (!match || match[0][0] !== prefix) return;
	const item = triggers.get(match[0].slice(1));
	if (!item) return;
	const saved = selectionFor(editor);
	confirmingKeys.add(event.code || event.key);
	expansionEditors.set(editor, saved);
	event.preventDefault();
	event.stopImmediatePropagation();
	const version = session;
	void send({ type: 'match', before, prefix, triggers: [item.trigger] }).then(result => {
		if (session !== version) return;
		if (document.activeElement !== editor || !document.hasFocus()) throw new Error('The original field lost focus; abbreviation left unchanged');
		if (!result || result.trigger !== item.trigger || result.erase !== match[0].length) throw new Error('Abbreviation changed');
		return expand(editor, saved, item, match[0], result.erase, version);
	}).catch(error => { if (session !== version) return; reinsertDelimiter(editor, saved, event.key, match[0]); notice(error.message); }).finally(() => { expansionEditors.delete(editor); });
}, true);

})();

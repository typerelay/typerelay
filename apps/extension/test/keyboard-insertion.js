import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

export async function keyboardInsertion(markup, { rendered, initial = ';brb', caret = initial.length, type = 'template', url = 'https://example.test', ancestors = [], acceptRich = true } = {}) {
	const dom = new JSDOM(markup, { url, runScripts: 'outside-only', pretendToBeVisual: true });
	const document = dom.window.document;
	const editor = document.querySelector('input,textarea,[contenteditable]');
	const rich = editor.hasAttribute('contenteditable');
	const sent = [];
	const commands = [];
	const notices = [];
	const selection = document.getSelection();
	const item = { id: 'one', trigger: 'brb', content: { type } };
	let keydown;
	const add = document.addEventListener.bind(document);
	document.addEventListener = (name, handler, ...args) => {
		if (name === 'keydown') keydown = handler;
		add(name, handler, ...args);
	};
	const attachShadow = dom.window.Element.prototype.attachShadow;
	dom.window.Element.prototype.attachShadow = function (options) {
		const shadow = attachShadow.call(this, options);
		notices.push(shadow);
		return shadow;
	};
	Object.defineProperty(dom.window.location, 'ancestorOrigins', { value: ancestors });
	dom.window.fetch = async () => ({ text: async () => '' });
	dom.window.chrome = { storage: { onChanged: { addListener() {} } }, runtime: { getURL: name => name, sendMessage: async message => {
		sent.push(message);
		switch (message.type) {
			case 'snapshot': return { ok: true, value: { items: [item], prefix: ';' } };
			case 'claim': return { ok: true, value: { verified: true } };
			case 'match': return { ok: true, value: { trigger: item.trigger, erase: 4 } };
			case 'prepare': return { ok: true, value: { item, rendered } };
			default: return { ok: true, value: {} };
		}
	} } };
	document.execCommand = (command, _ui, text) => {
		commands.push(command);
		if (!rich) { editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end'); return true; }
		if (command !== 'insertHTML' || !acceptRich) return false;
		selection.deleteFromDocument();
		editor.insertAdjacentHTML('beforeend', text);
		return !text.endsWith('\n');
	};
	if (rich) {
		editor.textContent = initial;
		Object.defineProperty(editor, 'isContentEditable', { value: true });
		selection.modify = () => { const range = selection.getRangeAt(0); range.setStart(editor.firstChild, range.startOffset - 1); };
	} else editor.value = initial;
	dom.window.eval(readFileSync(new URL('../content.js', import.meta.url), 'utf8'));
	await tick();
	editor.focus();
	if (rich) selection.collapse(editor.firstChild, caret);
	else editor.setSelectionRange(caret, caret);
	await tick();
	const event = { key: ' ', target: editor, isTrusted: true, preventDefault() { this.prevented = true; }, stopImmediatePropagation() {} };
	keydown(event);
	await tick();
	return { dom, editor, selection, commands, sent, event, notice: notices.map(shadow => shadow.textContent).join(' ') };
}

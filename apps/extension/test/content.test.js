import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function fixture(snapshot = { items: [{ id: 'one', trigger: 'brb' }, { id: 'two', trigger: 'other' }], prefix: ';' }) {
	const dom = new JSDOM('<textarea></textarea><input>', { url: 'https://example.test', runScripts: 'outside-only' });
	const document = dom.window.document;
	const handlers = {};
	dom.window.setInterval = handler => { handlers.heartbeat = handler; };
	const add = document.addEventListener.bind(document);
	document.addEventListener = (type, handler, ...args) => { handlers[type] = handler; add(type, handler, ...args); };
	document.hasFocus = () => true;
	const messages = [];
	const matches = [];
	let delayed;
	let change;
	dom.window.chrome = { storage: { onChanged: { addListener(handler) { change = handler; } } }, runtime: { getURL: name => name, onMessage: { addListener() {} }, sendMessage: async message => {
		messages.push(message.type);
		if (message.type === 'snapshot') return { ok: true, value: await snapshot };
		if (message.type === 'claim') return { ok: true, value: { verified: true } };
		if (message.type === 'match') { matches.push(message); return { ok: true, value: { trigger: 'brb', erase: 4 } }; }
		if (message.type === 'prepare') { if (delayed) await delayed; return { ok: true, value: { item: { id: 'one', trigger: 'brb', content: { type: 'plain_text' } }, rendered: { text: 'Hello' } } }; }
		return { ok: true, value: {} };
	} } };
	dom.window.fetch = async () => ({ text: async () => '' });
	document.execCommand = (_command, _ui, text) => { const editor = document.activeElement; editor.value = editor.value.slice(0, editor.selectionStart) + text + editor.value.slice(editor.selectionEnd); return true; };
	dom.window.eval(readFileSync(new URL('../content.js', import.meta.url), 'utf8'));
	await tick();
	const editor = document.querySelector('textarea'); editor.value = ';brb'; editor.focus(); editor.setSelectionRange(4, 4); await tick();
	const event = (key, options = {}) => ({ key, target: editor, isTrusted: true, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...options });
	return { dom, editor, handlers, messages, matches, event, change, delay: promise => { delayed = promise; } };
}

test('focus and heartbeat claim the desktop lease only while usable abbreviations exist', async () => {
	const f = await fixture({ items: [], prefix: ';' });
	try {
		const claims = () => f.messages.filter(type => type === 'claim').length;
		await f.handlers.heartbeat();
		assert.equal(claims(), 0);
		const unusable = [{ trigger: '' }, { trigger: 'bad trigger' }, { trigger: 'brb', abbreviation_collision: true }];
		f.change({ items: { newValue: unusable } }, 'local');
		f.handlers.focusin({ target: f.editor }); await f.handlers.heartbeat();
		assert.equal(claims(), 0);
		f.change({ items: { newValue: [...unusable, { trigger: 'ok' }] } }, 'local');
		await f.handlers.heartbeat();
		assert.equal(claims(), 2);
		f.change({ items: {} }, 'local');
		f.handlers.focusin({ target: f.editor }); await f.handlers.heartbeat();
		assert.equal(claims(), 2);
	} finally { f.dom.window.close(); }
});

for (const key of [' ', 'Enter']) test(`${key === ' ' ? 'Space' : 'Enter'} consumes match and held repeats, inserts once`, async () => {
	const f = await fixture();
	try {
		const first = f.event(key); f.handlers.keydown(first); assert.equal(first.prevented, true);
		const repeat = f.event(key, { repeat: true }); f.handlers.keydown(repeat); assert.equal(repeat.prevented, true);
		const up = f.event(key); f.handlers.keyup(up); assert.equal(up.stopped, true);
		const tap = f.event(key); f.handlers.keydown(tap); assert.equal(tap.prevented, true);
		await tick(); await tick();
		assert.equal(f.editor.value, 'Hello'); assert.equal(f.messages.filter(type => type === 'match').length, 1);
		assert.deepEqual([...f.matches[0].triggers], ['brb']);
	} finally { f.dom.window.close(); }
});

for (const changed of ['prefix', 'items', 'logout', 'prefix and items']) test(`a delayed startup snapshot preserves a newer ${changed} event`, async () => {
	const snapshot = Promise.withResolvers();
	const f = await fixture(snapshot.promise);
	try {
		const oldItem = { id: 'one', trigger: 'brb' }; const newItem = { id: 'new', trigger: 'now' };
		const changes = {};
		if (changed.includes('prefix')) changes.prefix = { newValue: ',' };
		if (changed.includes('items')) changes.items = { newValue: [newItem] };
		if (changed === 'logout') changes.items = { oldValue: [oldItem] };
		f.change(changes, 'local');
		const initialPrefix = changed === 'items' ? '.' : ';';
		snapshot.resolve({ items: [oldItem], prefix: initialPrefix });
		await tick();
		const prefix = changes.prefix?.newValue || initialPrefix;
		const trigger = changes.items?.newValue ? 'now' : 'brb';
		const type = abbreviation => {
			f.editor.value = abbreviation; f.editor.setSelectionRange(abbreviation.length, abbreviation.length);
			const event = f.event(' '); f.handlers.keydown(event); return event.prevented;
		};
		if (changed !== 'logout' && (changes.prefix || changes.items)) assert.equal(type(';brb'), undefined);
		assert.equal(type(prefix + trigger), changed === 'logout' ? undefined : true);
		if (changed !== 'logout') assert.deepEqual([...f.matches[0].triggers], [trigger]);
		await tick();
	} finally { f.dom.window.close(); }
});

test('unmatched, modified, repeated and composing Enter pass normally', async () => {
	const f = await fixture();
	try {
		for (const options of [{ shiftKey: true }, { ctrlKey: true }, { repeat: true }, { isComposing: true }]) { const event = f.event('Enter', options); f.handlers.keydown(event); assert.equal(event.prevented, undefined); }
		f.editor.value = ';missing'; f.editor.setSelectionRange(8, 8);
		const event = f.event('Enter'); f.handlers.keydown(event); assert.equal(event.prevented, undefined);
	} finally { f.dom.window.close(); }
});

test('late preparation cannot steal focus or submit', async () => {
	const f = await fixture({ items: [{ id: 'one', trigger: 'brb', content: { type: 'plain_text' } }], prefix: ';' });
	try {
		let finish; f.delay(new Promise(resolve => { finish = resolve; }));
		const event = f.event('Enter'); f.handlers.keydown(event); await tick();
		const other = f.dom.window.document.querySelector('input'); other.focus(); finish(); await tick(); await tick();
		assert.equal(f.editor.value, ';brb'); assert.equal(f.dom.window.document.activeElement, other); assert.equal(event.prevented, true);
		assert.equal(f.messages.filter(type => type === 'prepare').length, 1);
	} finally { f.dom.window.close(); }
});

for (const change of [
	{ items: { newValue: [{ id: 'one', trigger: 'brb', revision: 2, content: { type: 'plain_text' } }] } },
	{ tokens: { oldValue: { account: 'old' }, newValue: { account: 'new' } } },
]) test(`a pending plain text expansion ignores a stale reply after ${Object.keys(change)[0]} changes`, async () => {
	const f = await fixture({ items: [{ id: 'one', trigger: 'brb', content: { type: 'plain_text' } }], prefix: ';' });
	try {
		const release = Promise.withResolvers();f.delay(release.promise);
		f.handlers.keydown(f.event('Enter'));await tick();
		f.change(change, 'local');release.resolve();await tick();
		assert.equal(f.editor.value, change.tokens ? ';brb' : ';brb\n');
		assert.equal(f.messages.filter(type => type === 'prepare').length, 1);
		assert.equal(f.messages.includes('usage'), false);
	} finally { f.dom.window.close(); }
});

test('pending guards survive another editor finishing and distinguish keypad release', async () => {
	const f = await fixture();
	try {
		let finish; f.delay(new Promise(resolve => { finish = resolve; }));
		f.handlers.keydown(f.event('Enter', { code: 'Enter' }));
		const keypadUp = f.event('Enter', { code: 'NumpadEnter' }); f.handlers.keyup(keypadUp); assert.equal(keypadUp.stopped, undefined);
		const held = f.event('Enter', { code: 'Enter', repeat: true }); f.handlers.keydown(held); assert.equal(held.prevented, true);
		f.handlers.keyup(f.event('Enter', { code: 'Enter' }));
		const other = f.dom.window.document.querySelector('input'); other.value = ';brb'; other.focus(); other.setSelectionRange(4, 4);
		f.handlers.keydown(f.event('Enter', { target: other, code: 'Enter' })); f.handlers.keyup(f.event('Enter', { target: other, code: 'Enter' })); await tick();
		const second = f.event('Enter', { target: other, code: 'Enter' }); f.handlers.keydown(second); assert.equal(second.prevented, true);
		assert.equal(f.messages.filter(type => type === 'match').length, 2);
		finish(); await tick(); await tick(); assert.equal(f.editor.value, ';brb'); assert.equal(other.value, 'Hello');
	} finally { f.dom.window.close(); }
});

test('a new word can end with a space while the previous expansion is pending', async () => {
	const f = await fixture();
	try {
		let finish; f.delay(new Promise(resolve => { finish = resolve; }));
		f.handlers.keydown(f.event(' ')); f.handlers.keyup(f.event(' '));
		f.editor.setRangeText('word', 4, 4, 'end');
		const next = f.event(' '); f.handlers.keydown(next);
		assert.equal(next.prevented, undefined);
		f.editor.setRangeText(' ', 8, 8, 'end');
		finish(); await tick(); await tick();
		assert.equal(f.editor.value, 'Helloword ');
		assert.equal(f.editor.selectionStart, 10);
	} finally { f.dom.window.close(); }
});

test('a window blur releases confirmation keys when Chrome does not deliver keyup', async () => {
	const f = await fixture();
	try {
		const first = f.event('Enter', { code: 'Enter' }); f.handlers.keydown(first);
		assert.equal(first.prevented, true);
		f.dom.window.dispatchEvent(new f.dom.window.Event('blur'));
		const outside = f.dom.window.document.querySelector('input'); outside.focus();
		const next = f.event('Enter', { code: 'Enter', target: outside }); f.handlers.keydown(next);
		assert.equal(next.prevented, undefined);
		const up = f.event('Enter', { code: 'Enter', target: outside }); f.handlers.keyup(up);
		assert.equal(up.stopped, undefined);
		await tick();
	} finally { f.dom.window.close(); }
});

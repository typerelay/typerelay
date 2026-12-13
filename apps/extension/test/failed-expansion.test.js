import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

async function abbreviation(markup, initial, key, prepare, pending) {
	const dom = new JSDOM(markup, { url: 'https://failed.test', runScripts: 'outside-only', pretendToBeVisual: true });
	const document = dom.window.document;
	const handlers = {};
	const add = document.addEventListener.bind(document);
	document.addEventListener = (type, handler, ...args) => { handlers[type] = handler; add(type, handler, ...args); };
	document.hasFocus = () => true;
	const commands = [];
	let changed;
	dom.window.chrome = { storage: { onChanged: { addListener(callback) { changed = callback; } } }, runtime: { getURL: name => name, onMessage: { addListener() {} }, sendMessage: async message => {
		if (message.type === 'snapshot') return { ok: true, value: { items: [{ id: 'one', trigger: 'brb' }], prefix: ';' } };
		if (message.type === 'claim') return { ok: true, value: { verified: true } };
		if (message.type === 'match') return { ok: true, value: { trigger: 'brb', erase: 4 } };
		if (message.type === 'prepare') return prepare(message, changed);
		return { ok: true, value: {} };
	} } };
	dom.window.fetch = async () => ({ text: async () => '' });
	document.execCommand = (command, _ui, text) => { commands.push(command); const editor = document.querySelector('input,textarea'); editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end'); return true; };
	dom.window.eval(readFileSync(new URL('../content.js', import.meta.url), 'utf8'));
	await tick();
	const editor = document.querySelector('input,textarea');
	editor.value = initial; editor.focus(); editor.setSelectionRange(4, 4); await tick();
	const event = { key, target: editor, isTrusted: true, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
	handlers.keydown(event); pending?.(editor); await tick(); await tick(); await tick();
	return { dom, editor, commands, event };
}

const tooShort = () => ({ ok: true, value: { item: { id: 'one', trigger: 'brb', content: { type: 'plain_text' } }, rendered: { text: 'x'.repeat(9000), fields: [] } } });
const unavailable = () => ({ ok: false, error: 'Snippet no longer available' });

test('a space swallowed for a snippet that no longer fits is re-inserted', async () => {
	const fixture = await abbreviation('<textarea maxlength="10"></textarea>', ';brbXXXX', ' ', tooShort);
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, ';brb XXXX'); assert.deepEqual(fixture.commands, ['insertText']); } finally { fixture.dom.window.close(); }
});

test('an Enter swallowed for an unavailable snippet is re-inserted as a newline in a textarea', async () => {
	const fixture = await abbreviation('<textarea></textarea>', ';brbXXXX', 'Enter', unavailable);
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, ';brb\nXXXX'); assert.deepEqual(fixture.commands, ['insertText']); } finally { fixture.dom.window.close(); }
});

test('a space swallowed for an unavailable snippet is re-inserted in an input', async () => {
	const fixture = await abbreviation('<input>', ';brbXXXX', ' ', unavailable);
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, ';brb XXXX'); } finally { fixture.dom.window.close(); }
});

test('an Enter swallowed for an unavailable snippet leaves a single-line input unchanged', async () => {
	const fixture = await abbreviation('<input>', ';brbXXXX', 'Enter', unavailable);
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, ';brbXXXX'); assert.deepEqual(fixture.commands, []); } finally { fixture.dom.window.close(); }
});

for (const [type, text] of [['plain_text', 'first\nsecond'], ['code', 'first\r\nsecond']]) test(`${type} multiline without a cursor leaves a single-line input unchanged`, async () => {
	const prepare = () => ({ ok: true, value: { item: { id: 'one', trigger: 'brb', content: { type } }, rendered: { text, fields: [] } } });
	const fixture = await abbreviation('<input>', ';brbXYZ', 'Enter', prepare);
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, ';brbXYZ'); assert.deepEqual(fixture.commands, []); } finally { fixture.dom.window.close(); }
});

test('a successful expansion never re-inserts the delimiter', async () => {
	const fixture = await abbreviation('<textarea></textarea>', ';brbXXXX', ' ', () => ({ ok: true, value: { item: { id: 'one', trigger: 'brb', content: { type: 'plain_text' } }, rendered: { text: 'Hello!', fields: [] } } }));
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, 'Hello!XXXX'); assert.deepEqual(fixture.commands, ['insertText']); } finally { fixture.dom.window.close(); }
});

for (const stage of [1, 2]) for (const change of [{ revision: 2 }, { library_id: 'other' }, { trigger: 'away' }, { abbreviation_collision: true }]) {
	test('abbreviation preserves input when ' + Object.keys(change)[0] + ' changes during prepare ' + stage, async () => {
		let count = 0;
		const fixture = await abbreviation('<textarea></textarea>', ';brb', ' ', () => ({ ok: true, value: { item: { id: 'one', trigger: 'brb', content: { type: 'plain_text' }, ...(++count === stage ? change : {}) }, rendered: { text: 'Unexpected', fields: [] } } }));
		try { assert.equal(count, stage); assert.equal(fixture.editor.value, ';brb '); } finally { fixture.dom.window.close(); }
	});
}

for (const changes of [{ items: { newValue: [] } }, { items: { newValue: [{ id: 'one', trigger: 'brb', revision: 2 }] } }, { prefix: { newValue: ',' } }]) {
	test('a stale render cannot expand after a live storage update ' + JSON.stringify(changes), async () => {
		const fixture = await abbreviation('<textarea></textarea>', ';brb', ' ', (message, changed) => {
			if (!message.preview) changed(changes, 'local');
			return { ok: true, value: { item: { id: 'one', trigger: 'brb', content: { type: 'plain_text' } }, rendered: { text: 'Obsolete', fields: [] } } };
		});
		try { assert.equal(fixture.editor.value, ';brb '); } finally { fixture.dom.window.close(); }
	});
}

const ready = () => ({ ok: true, value: { item: { id: 'one', trigger: 'brb', content: { type: 'plain_text' } }, rendered: { text: 'Ready!', cursor: { utf16: 1 } } } });

for (const [prepare, result] of [[ready, 'Ready!'], [unavailable, ';brb ']]) {
	test(prepare.name + ' keeps rapid typing and the next keystroke in order', async () => {
		const fixture = await abbreviation('<textarea></textarea>', ';brb-tail', ' ', prepare, editor => editor.setRangeText('abc', 4, 4, 'end'));
		const { editor } = fixture;
		try {
			editor.setRangeText('d', editor.selectionStart, editor.selectionEnd, 'end');
			assert.equal(editor.value, result + 'abcd-tail');
		} finally { fixture.dom.window.close(); }
	});

	test(prepare.name + ' preserves a backwards selection made while the abbreviation is pending', async () => {
		const fixture = await abbreviation('<input>', ';brb-tail', ' ', prepare, editor => editor.setSelectionRange(5, 9, 'backward'));
		const { editor } = fixture;
		try {
			assert.equal(editor.value, result + '-tail');
			assert.equal(editor.value.slice(editor.selectionStart, editor.selectionEnd), 'tail');
			assert.equal(editor.selectionDirection, 'backward');
		} finally { fixture.dom.window.close(); }
	});

	test(prepare.name + ' leaves a changed abbreviation and selection untouched', async () => {
		const fixture = await abbreviation('<textarea></textarea>', ';brb', ' ', prepare, editor => { editor.value = 'changed'; editor.setSelectionRange(1, 3); });
		const { editor } = fixture;
		try {
			assert.equal(editor.value, 'changed');
			assert.deepEqual([editor.selectionStart, editor.selectionEnd], [1, 3]);
			assert.deepEqual(fixture.commands, []);
		} finally { fixture.dom.window.close(); }
	});
}

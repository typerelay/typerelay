import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyboardInsertion } from './keyboard-insertion.js';

test('oversized snippet in a maxlength input preserves the abbreviation and typed delimiter', async () => {
	const fixture = await keyboardInsertion('<input maxlength="20">', { rendered: { text: 'a'.repeat(26) } });
	try { assert.equal(fixture.event.prevented, true); assert.match(fixture.notice, /too short/); assert.equal(fixture.editor.value, ';brb '); assert.deepEqual(fixture.commands, ['insertText']); } finally { fixture.dom.window.close(); }
});

test('snippet that fits exactly inserts', async () => {
	const fixture = await keyboardInsertion('<input maxlength="26">', { rendered: { text: 'a'.repeat(26) } });
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, 'a'.repeat(26)); assert.deepEqual(fixture.commands, ['insertText']); } finally { fixture.dom.window.close(); }
});

test('field without maxlength accepts a long snippet', async () => {
	const fixture = await keyboardInsertion('<input>', { rendered: { text: 'a'.repeat(26) } });
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, 'a'.repeat(26)); } finally { fixture.dom.window.close(); }
});

test('cursor snippet that fits still inserts and positions the cursor', async () => {
	const fixture = await keyboardInsertion('<textarea maxlength="20"></textarea>', { rendered: { text: 'Hi', cursor: { utf16: 1 } }, initial: 'before;brb' });
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, 'beforeHi'); assert.equal(fixture.editor.selectionStart, 7); assert.equal(fixture.editor.selectionEnd, 7); } finally { fixture.dom.window.close(); }
});

test('replacing an abbreviation that frees room inserts the complete snippet', async () => {
	const fixture = await keyboardInsertion('<textarea maxlength="10"></textarea>', { rendered: { text: 'Hello!' }, initial: ';brbXXXX', caret: 4 });
	try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, 'Hello!XXXX'); assert.deepEqual(fixture.commands, ['insertText']); } finally { fixture.dom.window.close(); }
});

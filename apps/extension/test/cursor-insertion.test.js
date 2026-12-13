import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyboardInsertion } from './keyboard-insertion.js';

test('cursor insertion positions within rendered Unicode text and preserves surrounding value', async () => {
 const fixture = await keyboardInsertion('<textarea></textarea>', { rendered: { text: '😀e\u0301\nworld', fields: [], cursor: { utf16: 5, backward_utf16: 5, backward_graphemes: 5 } }, initial: 'before ;brbafter', caret: 11 });
 try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, 'before 😀e\u0301\nworldafter'); assert.equal(fixture.editor.selectionStart, 12); assert.equal(fixture.editor.selectionEnd, 12); assert.deepEqual(fixture.commands, ['insertText']); } finally { fixture.dom.window.close(); }
});

test('marked insertion rejects maxlength truncation and single-line multiline fields before mutation', async () => {
 for (const [markup, rendered, initial, message] of [
  ['<input maxlength="6">', { text: 'abcd', fields: [], cursor: { utf16: 3 } }, ';brbXYZ', /too short/],
  ['<textarea maxlength="6"></textarea>', { text: 'abcd', fields: [], cursor: { utf16: 3 } }, ';brbXYZ', /too short/],
  ['<input>', { text: 'a\nbc', fields: [], cursor: { utf16: 2 } }, ';brb', /single-line/]
 ]) {
  const fixture = await keyboardInsertion(markup, { rendered, initial, caret: 4 });
  try { assert.equal(fixture.event.prevented, true); assert.match(fixture.notice, message); assert.equal(fixture.editor.value, initial.slice(0, 4) + (initial.length < 6 ? ' ' : '') + initial.slice(4)); } finally { fixture.dom.window.close(); }
 }
});


test('cursor insertion accepts long suffixes at start, middle and end', async () => {
 const text = 'a'.repeat(60000);
 for (const offset of [0, 30000, 60000]) {
  const fixture = await keyboardInsertion('<textarea></textarea>', { rendered: { text, fields: [], cursor: { utf16: offset, backward_utf16: text.length - offset, backward_graphemes: text.length - offset } }, initial: 'before ;brbafter', caret: 11 });
  try { assert.equal(fixture.event.prevented, true); assert.equal(fixture.editor.value, 'before ' + text + 'after'); assert.equal(fixture.editor.selectionStart, 7 + offset); assert.equal(fixture.editor.selectionEnd, 7 + offset); } finally { fixture.dom.window.close(); }
 }
});

for (const markup of ['<input>', '<textarea></textarea>']) test(`keyboard matching sends only the final 128 characters from ${markup}`, async () => {
 const before = 'private text '.repeat(1000) + 'x'.repeat(124) + ';brb';
 const fixture = await keyboardInsertion(markup, { initial: before + '-tail', caret: before.length, rendered: { text: 'Hi' } });
 try {
  assert.equal(fixture.sent.find(message => message.type === 'match').before, 'x'.repeat(124) + ';brb');
  assert.equal(fixture.editor.value, before.slice(0, -4) + 'Hi-tail');
 } finally { fixture.dom.window.close(); }
});

for (const type of ['plain_text', 'code']) test(`keyboard expansion prepares ${type} content once`, async () => {
 const fixture = await keyboardInsertion('<textarea></textarea>', { type, rendered: { text: 'Hi\nthere' } });
 try {
  const requests = fixture.sent.filter(message => message.type === 'prepare');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].preview, false);
  assert.equal(fixture.editor.value, 'Hi\nthere');
 } finally { fixture.dom.window.close(); }
});

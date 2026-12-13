import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyboardInsertion } from './keyboard-insertion.js';

for (const acceptRich of [true, false]) test(`rich insertion ${acceptRich ? 'preserves code spacing without a false Chrome failure' : 'reports an editor rejection and preserves its selection'}`, async () => {
	const text = '  first\n  second\n';
	const html = '<pre><code>' + text + '</code></pre>\n';
	const fixture = await keyboardInsertion('<div contenteditable="true" tabindex="0"></div>', { rendered: { html, text }, initial: 'Before ;brb', type: 'rich_text', acceptRich });
	try {
		const { commands, editor, selection, dom } = fixture;
		assert.deepEqual(commands, acceptRich ? ['insertHTML'] : ['insertHTML', 'insertText']);
		assert.equal(dom.window.document.activeElement, editor);
		if (acceptRich) assert.equal(editor.innerHTML, 'Before ' + html.trim());
		else { assert.match(fixture.notice, /rejected formatted insertion/); assert.equal(editor.textContent, 'Before ;brb'); assert.equal(selection.anchorNode, editor.firstChild); assert.equal(selection.anchorOffset, 11); }
	} finally { fixture.dom.window.close(); }
});

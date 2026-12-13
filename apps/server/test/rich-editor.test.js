import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import pug from 'pug';

test('TipTap rich editor round-trips GFM, raw HTML, asset images and source mode', async () => {
	const markdown = '# Heading\n\n| A | B |\n|---|---|\n| C | D |\n\n<div data-custom="kept"><u>Raw</u></div>\n\n![Dot](typerelay-asset:' + 'a'.repeat(64) + ')';
	const html = pug.renderFile('./views/ajax/form.pug', { kind: 'snippet', snippet: { title: 'Rich', trigger: 'rich', replace: markdown, content: { type: 'rich_text', markdown, variables: {} } }, library: { _id: 'one', name: 'Rich', permissions: { edit: true } }, destinations: [] });
	const dom = new JSDOM('<div id="workspace" data-account="account"></div>' + html, { pretendToBeVisual: true });
	assert.deepEqual([...dom.window.document.querySelectorAll('#snippet-type option')].map(option => option.textContent), ['Text', 'Code', 'Rich text']);
	assert.deepEqual([...dom.window.document.querySelectorAll('.row.align-items-center.g-0 > div > .snippet-label')].map(label => label.textContent), ['Abbreviation', 'Title (optional)', 'Type']);
	assert.equal(dom.window.document.querySelectorAll('.snippet-label').length, 4);
	assert.equal(dom.window.document.querySelector('#template-options > .input-group') !== null, true);
	const variableDefinition = dom.window.document.querySelector('#variable-definition').content;
	assert.equal(variableDefinition.querySelector('[data-input-options].variable-checks') !== null, true);
	assert.equal(variableDefinition.querySelectorAll('.form-check.variable-check').length, 2);
	assert.ok(dom.window.document.querySelector('#template-options').compareDocumentPosition(dom.window.document.querySelector('#replace')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
	assert.ok(dom.window.document.querySelector('#template-options').compareDocumentPosition(dom.window.document.querySelector('#rich-options')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
	assert.equal(dom.window.document.querySelector('#copy-code'), null);
	for (const key of ['window', 'document', 'MutationObserver', 'HTMLElement', 'Node', 'Event', 'navigator', 'getComputedStyle']) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
	dom.window.Range.prototype.getClientRects = () => [];
	dom.window.Range.prototype.getBoundingClientRect = () => new dom.window.DOMRect();
	globalThis.requestAnimationFrame = callback => setTimeout(callback, 0);
	globalThis.cancelAnimationFrame = clearTimeout;
	const { RichEditor } = await import('../browser/rich-editor.js');
	const { TemplateEditor } = await import('../public/template-editor.js');
	const { TemplateRuntime } = await import('../public/template-runtime.js');
	const field = document.querySelector('#replace');
	const originalParent = field.parentNode;
	const editor = new RichEditor(field, document.querySelector('#rich-editor'), document.querySelector('#rich-toolbar'), { readonly: false, onError: error => { throw error; } });
	try {
		assert.equal(field.parentElement.id, 'rich-options');
		assert.equal(field.previousElementSibling.id, 'rich-toolbar');
		assert.match(document.querySelector('#rich-editor img').getAttribute('src'), /^\/snippet-assets\/account\//);
		assert.equal(document.querySelectorAll('[data-rich-command="link"] svg, [data-rich-command="image"] svg').length, 2);
		assert.equal(document.querySelector('[data-rich-command="source"]').classList.contains('ms-2'), true);
		const pasted = new dom.window.File(['image'], 'paste.png', { type: 'image/png' });
		assert.deepEqual(editor.clipboardFiles({ files: [], items: [{ kind: 'file', type: 'image/png', getAsFile: () => pasted }, { kind: 'string', type: 'text/plain', getAsFile: () => null }] }), [pasted]);
		let handledFiles; editor.files = async files => { handledFiles = files; }; const pasteEvent = new dom.window.Event('paste', { bubbles: true, cancelable: true }); Object.defineProperty(pasteEvent, 'clipboardData', { value: { files: [], items: [{ kind: 'file', type: 'image/png', getAsFile: () => pasted }] } }); document.querySelector('#rich-editor').dispatchEvent(pasteEvent); await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(pasteEvent.defaultPrevented, true); assert.deepEqual(handledFiles, [pasted]);
		const roundTrip = editor.content();
		assert.match(roundTrip, /# Heading/);
		assert.match(roundTrip, /\| A\s+\| B\s+\|/);
		assert.match(roundTrip, /data-custom="kept"/);
		assert.match(roundTrip, new RegExp('typerelay-asset:' + 'a'.repeat(64)));
		const sourceToggle = editor.toolbar.querySelector('[data-rich-command="source"]');
		sourceToggle.click();
		assert.equal(field.hidden, false); assert.equal(field.previousElementSibling.id, 'rich-toolbar');
		assert.equal(sourceToggle.disabled, false);
		assert.ok([...editor.toolbar.querySelectorAll('button,input')].every(control => control === sourceToggle || control.disabled));
		field.value += '\n\n**Source edit**';
		const manualSource = field.value;
		const insertTable = editor.toolbar.querySelector('[data-rich-command="table"]');
		insertTable.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
		const uploadInput = editor.toolbar.querySelector('[data-rich-image-file]');
		Object.defineProperty(uploadInput, 'files', { value: [pasted] });
		handledFiles = null;
		uploadInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
		assert.equal(field.value, manualSource);
		assert.equal(handledFiles, null);
		sourceToggle.click();
		assert.equal(insertTable.disabled, false); assert.equal(uploadInput.disabled, false);
		assert.match(editor.content(), /\*\*Source edit\*\*/);
		editor.editor.chain().focus().setTextSelection({ from: 1, to: 8 }).toggleUnderline().setTextAlign('center').run(); const formatted = editor.content(); assert.match(formatted, /<u>|text-decoration|underline/); assert.match(formatted, /text-align|align=/);
		const template = new TemplateEditor({ richView: editor }); template.preview = () => {};
		template.attach();
		const picker = document.querySelector('#variable-kind');
		assert.equal(picker.querySelector('[value="key:tab"]').textContent, 'Tab keypress');
		picker.value = 'key:tab';
		editor.editor.commands.setContent('BeforeAfter', { contentType: 'markdown' });
		editor.editor.commands.setTextSelection(7);
		document.querySelector('#insert-variable').click();
		assert.equal(editor.content(), 'Before\n\n{{key:tab}}\n\nAfter');
		editor.toggleSource(); field.setSelectionRange(field.value.length, field.value.length);
		document.querySelector('#insert-variable').click();
		assert.match(editor.content(), /After\n\n\{\{key:tab\}\}$/m);
		editor.toggleSource();
		const escaped = [
			String.raw`\{{key:tab}}`,
			String.raw`A \{{key:enter}} B and \\\{{key:tab}} C`,
			String.raw`**Bold\{{key:tab}}** and \{{key:enter}}`,
			'Keep \u2060 as written. ' + String.raw`A \{{key:enter}}`,
			String.raw`<p style="text-align:center">A \{{key:tab}} B</p>`,
			'Inline code: `' + String.raw`\{{key:tab}}` + '`',
			'```text\n' + String.raw`\{{key:enter}}` + '\n```',
			'<div data-custom="kept">' + String.raw`\{{key:tab}}` + '</div>',
			'{{key:tab}}',
			'After',
			'{{key:enter}}',
		].join('\n\n');
		for (const source of [escaped, String.raw`Before \\{{key:tab}} after \\\\{{key:enter}}`]) {
			editor.toggleSource(); field.value = source; editor.toggleSource();
			assert.equal(editor.content(), source);
			editor.toggleSource();
			assert.equal(field.value, source);
			editor.toggleSource();
			assert.equal(editor.content(), source);
		}
		editor.editor.commands.setContent('', { contentType: 'markdown' });
		const typed = String.raw`Before \{{key:tab}} after \\\{{key:enter}}`;
		editor.editor.view.dispatch(editor.editor.state.tr.insertText(typed));
		assert.equal(field.value, typed);
		assert.equal(editor.content(), typed);
		assert.equal(editor.editor.getText(), typed);
		editor.editor.commands.setContent('', { contentType: 'markdown' });
		const pastedEscape = String.raw`\{{key:enter}} next \\{{key:tab}}`;
		assert.equal(editor.editor.view.pasteText(pastedEscape, new dom.window.Event('paste')), true);
		assert.equal(editor.content(), pastedEscape);
		editor.editor.commands.setContent({ type: 'doc', content: [{ type: 'codeBlock', attrs: { language: 'text' }, content: [{ type: 'text', text: pastedEscape }] }] });
		assert.equal(editor.content().trimEnd(), '```text\n' + pastedEscape + '\n```');
		document.querySelector('#snippet-type').value = 'plain_text';
		field.value = 'Some text'; field.setSelectionRange(4, 4);
		document.querySelector('#insert-variable').click();
		assert.equal(field.value, 'Some{{key:tab}} text');
		assert.equal(TemplateRuntime.preview({ steps: [{ kind: 'text', text: 'A' }, { kind: 'tab' }, { kind: 'text', text: 'B' }, { kind: 'enter' }] }), 'A⇥ [Tab key]B⏎ [Enter key]');
		await new Promise(resolve => setTimeout(resolve, 0));
		delete editor.files;
		editor.editor.commands.setContent('Before paste and keep this', { contentType: 'markdown' });
		editor.editor.commands.setTextSelection({ from: 8, to: 13 });
		let finishUpload;
		editor.options.upload = () => new Promise(resolve => { finishUpload = resolve; });
		const paste = new dom.window.Event('paste', { bubbles: true, cancelable: true });
		const another = new dom.window.File(['image'], 'another.png', { type: 'image/png' });
		Object.defineProperty(paste, 'clipboardData', { value: { files: [pasted, another] } });
		editor.host.dispatchEvent(paste);
		assert.equal(editor.pending.size, 1);
		editor.editor.view.dispatch(editor.editor.state.tr.insertText('Earlier ', 1));
		const end = editor.editor.state.doc.content.size - 1;
		editor.editor.commands.setTextSelection({ from: end - 4, to: end });
		finishUpload({ id: 'b'.repeat(64) });
		await new Promise(resolve => setTimeout(resolve, 0));
		finishUpload({ id: 'c'.repeat(64) });
		await Promise.all(editor.pending);
		assert.equal(editor.content(), `Earlier Before ![paste.png](typerelay-asset:${'b'.repeat(64)})![another.png](typerelay-asset:${'c'.repeat(64)}) and keep this`);
		const { doc, selection } = editor.editor.state;
		assert.equal(doc.textBetween(selection.from, selection.to), 'this');

		editor.editor.commands.setContent('Replace this', { contentType: 'markdown' });
		editor.editor.commands.setTextSelection({ from: 1, to: 8 });
		const overlapping = editor.files([pasted]);
		editor.editor.view.dispatch(editor.editor.state.tr.insertText('new ', 5));
		finishUpload({ id: 'b'.repeat(64) });
		await overlapping;
		assert.equal(editor.content(), 'Replnew ace this');

		editor.host.dispatchEvent(paste);
		const beforeSource = Promise.all(editor.pending);
		assert.equal(editor.pending.size, 1);
		editor.toggleSource(); field.value = '**Keep Markdown edits**'; editor.toggleSource();
		assert.equal(editor.pending.size, 0);
		finishUpload({ id: 'b'.repeat(64) });
		await beforeSource;
		assert.equal(editor.content(), '**Keep Markdown edits**');
		const first = 'a'.repeat(64), second = 'b'.repeat(64), refreshed = 'c'.repeat(64);
		const paragraph = `<p style="text-align:center">One <img src="typerelay-asset:${first}" alt="&lt;A&gt;" title="&quot;quoted&quot;" width="128"> end</p>`;
		const heading = `<h2 style="text-align:right">Two <img src="typerelay-asset:${second}" alt="B"> end</h2>`;
		editor.toggleSource(); field.value = `${paragraph}\n\n${heading}`; editor.toggleSource();
		assert.equal(editor.content().trimEnd(), `${paragraph}\n\n${heading}`);
		editor.toggleSource(); editor.toggleSource();
		assert.deepEqual([...editor.host.querySelectorAll('p img, h2 img')].map(image => image.dataset.asset), [first, second]);

		const images = () => {
			const found = [];
			editor.editor.state.doc.descendants((node, position) => { if (node.type.name === 'image') found.push({ node, position }); });
			return found;
		};
		const pendingRefresh = Promise.withResolvers();
		editor.options.refresh = id => { assert.equal(id, first); return pendingRefresh.promise; };
		editor.editor.commands.setNodeSelection(images()[0].position);
		const refreshing = editor.refreshImage();
		editor.editor.view.dispatch(editor.editor.state.tr.insertText('Earlier ', 1));
		editor.editor.commands.setNodeSelection(images()[1].position);
		pendingRefresh.resolve({ id: refreshed });
		await refreshing;
		assert.deepEqual(images().map(({ node }) => node.attrs.src), [`typerelay-asset:${refreshed}`, `typerelay-asset:${second}`]);
		assert.equal(editor.editor.state.selection.node.attrs.src, `typerelay-asset:${second}`);

		const removedRefresh = Promise.withResolvers();
		editor.options.refresh = () => removedRefresh.promise;
		editor.editor.commands.setNodeSelection(images()[0].position);
		const refreshingRemoved = editor.refreshImage();
		editor.editor.commands.insertContent({ type: 'image', attrs: { src: `typerelay-asset:${refreshed}` } });
		removedRefresh.resolve({ id: first });
		await refreshingRemoved;
		assert.deepEqual(images().map(({ node }) => node.attrs.src), [`typerelay-asset:${refreshed}`, `typerelay-asset:${second}`]);
		editor.setReadonly(true); assert.equal(editor.editor.isEditable, false);
		editor.setReadonly(false);
		const beforeDestroy = editor.files([pasted]);
		const lastContent = editor.content();
		editor.destroy();
		finishUpload({ id: first });
		await beforeDestroy;
		assert.equal(field.value, lastContent);
	} finally { if (!editor.editor.isDestroyed) editor.destroy(); assert.equal(field.parentNode, originalParent); dom.window.close(); }
});

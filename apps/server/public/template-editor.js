import { TemplateRuntime } from './template-runtime.js';
import { RichTextRuntime } from './rich-text-runtime.js';
export class TemplateEditor {
	constructor(client) { this.client = client; this.variables = {}; this.sequence = 0; }
	attach() {
		const area = document.querySelector('#replace');
		if (!area) return;
		const root = document.querySelector('#template-options');
		root.hidden = document.querySelector('#snippet-type').value === 'code';
		if (area !== this.area) {
			this.original = { type: area.dataset.originalType, text: area.defaultValue };
			this.area = area; this.variables = JSON.parse(root.dataset.variables); this.names = '';
			area.addEventListener('input', () => this.schedule());
			root.addEventListener('input', event => { const field = event.target.dataset.vfield; if (field) { const name = event.target.closest('[data-variable]').dataset.variable; this.variables[name][field] = event.target.type === 'checkbox' ? event.target.checked : event.target.value; this.schedule(); } });
			document.querySelector('#insert-variable').onclick = () => {
				if (this.client.codeReadonly) return;
				const kind = document.querySelector('#variable-kind').value;
				if (kind === 'cursor:here' && document.querySelector('#snippet-type').value === 'rich_text') return this.client.toast('Cursor position is supported only in Text snippets.', 'error');
				const name = kind === 'custom' ? document.querySelector('#variable-name').value : kind;
				if (kind === 'custom' && (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name) || ['date', 'time', 'timestamp'].includes(name))) return this.client.toast('Choose a field name; date, time and timestamp are built-ins.', 'error');
				const rich = document.querySelector('#snippet-type').value === 'rich_text';
				const keypress = kind.startsWith('key:');
				const token = '{{' + name + '}}';
				if (rich && this.client.richView && !this.client.richView.source) this.client.richView.insertText(token, keypress); else { area.setRangeText(rich && keypress ? '\n\n' + token + '\n\n' : token, area.selectionStart, area.selectionEnd, 'end'); area.focus(); area.dispatchEvent(new Event('input', { bubbles: true })); }
			};
		}
		if (!root.hidden) this.preview();
	}
	async content() { if (document.querySelector('#snippet-type').value === 'rich_text') { const result = await RichTextRuntime.render({ markdown: this.client.richView?.content() || this.area.value, variables: this.variables }, {}, true); this.variables = result.variables; return { variables: result.variables }; } return (await TemplateRuntime.render({ text: this.area.value, variables: this.variables }, {}, true)).template; }
	schedule() { clearTimeout(this.timer); this.timer = setTimeout(() => this.preview(), 150); }
	async preview() {
		clearTimeout(this.timer);
		if (!this.area?.isConnected || document.querySelector('#snippet-type').value === 'code') return;
		const sequence = ++this.sequence;
		try {
			const rich = document.querySelector('#snippet-type').value === 'rich_text';
			const source = rich ? this.client.richView?.content() || this.area.value : this.area.value;
			if (!rich && this.original?.type === 'plain_text' && source === this.original.text) {
				this.variables = {}; this.names = '';
				document.querySelector('#variable-definitions').replaceChildren();
				document.querySelector('#template-preview').hidden = true;
				document.querySelector('#template-preview').textContent = '';
				document.querySelector('#template-error').textContent = '';
				return;
			}
			if (!source) { document.querySelector('#template-preview').hidden = true; document.querySelector('#template-preview').textContent = ''; document.querySelector('#template-error').textContent = ''; return; }
			const result = rich ? await RichTextRuntime.render({ markdown: source, variables: this.variables }, {}, true) : await TemplateRuntime.render({ text: source, variables: this.variables }, {}, true);
			if (sequence !== this.sequence || !this.area.isConnected) return;
			this.variables = rich ? result.variables : result.template.variables;
			const names = JSON.stringify(Object.keys(this.variables));
			if (names !== this.names) {
				this.names = names; const container = document.querySelector('#variable-definitions'); container.replaceChildren();
				for (const [name, definition] of Object.entries(this.variables)) {
					const row = document.querySelector('#variable-definition').content.firstElementChild.cloneNode(true); row.dataset.variable = name; row.querySelector('legend').textContent = '{{' + name + '}}';
					const builtin = ['date', 'time', 'timestamp'].includes(name);
					row.querySelectorAll('[data-input-options]').forEach(node => node.hidden = builtin); row.querySelector('[data-time-options]').hidden = !builtin;
					for (const field of row.querySelectorAll('[data-vfield]')) { if (field.type === 'checkbox') field.checked = definition[field.dataset.vfield]; else field.value = definition[field.dataset.vfield]; field.disabled = !!this.client.codeReadonly; const label = field.previousElementSibling; field.id = 'variable-' + name + '-' + field.dataset.vfield; if (label?.tagName === 'LABEL') label.htmlFor = field.id; }
					container.append(row);
				}
			}
			document.querySelector('#template-preview').hidden = !result.cursor && !TemplateRuntime.keyNames(result);
			document.querySelector('#template-preview').textContent = TemplateRuntime.preview(result); document.querySelector('#template-error').textContent = '';
		} catch (error) { if (sequence === this.sequence && document.querySelector('#template-error')) { document.querySelector('#template-preview').hidden = true; document.querySelector('#template-error').textContent = error.message; } }
	}
}
export class TemplateFill {
	constructor(client) {
		this.client = client; this.sequence = 0;
		this.modal = document.querySelector('#template-fill');
		if (!this.modal) return;
		this.modal.addEventListener('input', () => { clearTimeout(this.timer); this.timer = setTimeout(() => this.preview(), 150); });
		const form = document.querySelector('#template-fill-form');
		const reset = () => { clearTimeout(this.timer); this.sequence++; this.active = null; };
		this.modal.addEventListener('hide.bs.modal', reset);
		this.modal.addEventListener('hidden.bs.modal', () => {
			reset();
			document.querySelector('#template-fill-fields').replaceChildren();
			document.querySelector('#template-fill-preview').textContent = '';
			if (this.restoreEditor) { this.restoreEditor = false; bootstrap.Modal.getOrCreateInstance(document.querySelector('#form-modal')).show(); }
		});
		form.onsubmit = async event => {
			event.preventDefault();
			const active = this.active;
			if (!active || active.copying) return;
			active.copying = true;
			if (event.submitter) event.submitter.disabled = true;
			try { await this.copy(active, this.values(), true); }
			catch (error) { if (active === this.active) document.querySelector('#template-fill-error').textContent = error.message; }
			finally {
				active.copying = false;
				if (event.submitter && active === this.active) event.submitter.disabled = false;
			}
		};
	}
	async copy(active, values, hide) {
		const { rich, content, revalidate, onCopied } = active;
		const current = () => {
			if (this.active !== active) return false;
			if (active.available && !active.available()) throw new Error('Snippet changed; reopen it before copying.');
			return true;
		};
		const now = new Date();
		if (revalidate) await revalidate();
		if (!current()) return;
		const result = rich ? await this.client.copyRich(content, values, current) : await TemplateRuntime.render(content, values, false, now);
		if (!current()) return;
		if (!rich) await navigator.clipboard.writeText(result.text);
		if (!current()) return;
		onCopied?.(result.text, result.characters);
		if (hide) bootstrap.Modal.getInstance(this.modal).hide();
		this.client.toast(result.cursor ? 'Copied text. Cursor positioning was omitted.' : TemplateRuntime.keyNames(result) ? 'Copied content. ' + TemplateRuntime.keyNames(result) + ' key actions were omitted.' : 'Copied');
	}
	values() { return Object.fromEntries([...document.querySelectorAll('[data-answer]:not([hidden])')].map(field => [field.dataset.answer, field.value])); }
	async preview() { if (!this.active) return; const { rich, content } = this.active; const sequence = ++this.sequence; try { const result = rich ? await RichTextRuntime.render(content, this.values(), true) : await TemplateRuntime.render(content, this.values(), true); if (sequence !== this.sequence) return; document.querySelector('#template-fill-preview').textContent = TemplateRuntime.preview(result); document.querySelector('#template-fill-error').textContent = ''; } catch (error) { if (sequence === this.sequence) document.querySelector('#template-fill-error').textContent = error.message; } }
	async open(content, revalidate = null, onCopied = null, available = null) {
		clearTimeout(this.timer);
		this.sequence++;
		const rich = content.type === 'rich_text';
		const source = rich ? { ...content, markdown: content.markdown || '' } : { text: content.text, variables: content.variables || {} };
		const active = this.active = { rich, content: source, revalidate, onCopied, available };
		const result = rich ? await RichTextRuntime.render(source, {}, true) : await TemplateRuntime.render(source, {}, true);
		if (active !== this.active) return;
		if (!result.fields.length) return this.copy(active, {}, false);
		if (!rich) active.content = result.template;
		document.querySelector('#template-fill-form [type="submit"]').disabled = false;
		document.querySelector('#template-fill-error').textContent = '';
		const container = document.querySelector('#template-fill-fields'); container.replaceChildren();
		for (const name of result.fields) {
			const field = (rich ? result.variables : result.template.variables)[name]; const row = document.querySelector('#template-fill-field').content.firstElementChild.cloneNode(true); const control = row.querySelector(field.multiline ? 'textarea' : 'input'); row.querySelector('input').hidden = field.multiline; row.querySelector('textarea').hidden = !field.multiline; control.dataset.answer = name; control.id = 'answer-' + name; control.value = field.default; control.required = field.required; row.querySelector('label').textContent = field.label + (field.required ? ' *' : ''); row.querySelector('label').htmlFor = control.id; container.append(row);
		}
		document.querySelector('#template-fill-actions').textContent = result.cursor ? 'Copy includes text only. Cursor positioning is omitted.' : TemplateRuntime.keyNames(result) ? 'Copy omits ' + TemplateRuntime.keyNames(result) + ' key actions.' : '';
		const editor = document.querySelector('#form-modal'); this.restoreEditor = editor.classList.contains('show');
		if (this.restoreEditor) await new Promise(resolve => { editor.addEventListener('hidden.bs.modal', resolve, { once: true }); bootstrap.Modal.getInstance(editor).hide(); });
		if (this.active !== active) return;
		bootstrap.Modal.getOrCreateInstance(this.modal).show(); await this.preview();
	}
}

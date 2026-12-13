// This adapter supplies browser-local time and answers to the shared Rust renderer.
export class TemplateRuntime {
	static module;
	static storageType(type, text, variables, original) {
		if (type !== 'plain_text') return type;
		if (original && original.text === text && ['plain_text', 'template'].includes(original.type)) return original.type;
		// Escaped braces also need the renderer. It consumes escapes and decides which markers are actions.
		return text.includes('{{') || Object.keys(variables || {}).length ? 'template' : 'plain_text';
	}
	static render(template, values = {}, preview = false, now = new Date()) {
		return TemplateRuntime.call('template_render', { template, values, preview, now_ms: now.getTime(), offset_minutes: -now.getTimezoneOffset() });
	}
	static async call(name, value) {
		TemplateRuntime.module ||= WebAssembly.instantiateStreaming(fetch('/assets/generated/template.wasm'), {}).then(result => result.instance.exports).catch(error => { TemplateRuntime.module = undefined; throw error; });
		const wasm = await TemplateRuntime.module;
		const input = new TextEncoder().encode(JSON.stringify(value));
		const pointer = wasm.template_alloc(input.length);
		new Uint8Array(wasm.memory.buffer, pointer, input.length).set(input);
		let output;
		try {
			const packed = wasm[name](pointer, input.length);
			const address = Number(packed >> 32n); const length = Number(packed & 0xffffffffn);
			try { output = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, address, length))); } finally { wasm.template_free(address, length); }
		} finally { wasm.template_free(pointer, input.length); }
		if (output.error) throw new Error(output.error);
		return output;
	}
	static keyNames(result) { return [result.enter_actions && 'Enter', result.tab_actions && 'Tab'].filter(Boolean).join(' and '); }
	static preview(result) { if (result.cursor) return result.text.slice(0, result.cursor.utf16) + '▏ [Cursor position]' + result.text.slice(result.cursor.utf16); return result.steps?.map(step => step.kind === 'enter' ? '⏎ [Enter key]' : step.kind === 'tab' ? '⇥ [Tab key]' : step.text).join('') ?? result.text; }
}

import { TemplateRuntime } from './template-runtime.js';

export class RichTextRuntime {
	static render(content, values = {}, preview = false, now = new Date(), assets = {}) {
		return TemplateRuntime.call('rich_text_render', { markdown: content.markdown || '', variables: content.variables || {}, values, assets, preview, now_ms: now.getTime(), offset_minutes: -now.getTimezoneOffset() });
	}
}

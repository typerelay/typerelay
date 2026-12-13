import { Parser } from 'htmlparser2';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export class ImageSources {
	constructor(markdown, parsed) {
		const parts = [];
		this.sources = new Map();
		for (const part of parsed) {
			const previous = parts.at(-1);
			if (previous && part.block != null && previous.block === part.block) {
				previous.end = part.end;
				previous.html += part.html;
				previous.pieces.push(part);
			} else parts.push({ ...part, pieces: [part] });
		}
		this.input = encoder.encode(markdown);
		this.parts = parts;
		for (const part of parts) {
			part.images = [];
			const parser = new Parser({ onopentag: (name, attributes) => {
				const source = attributes.src;
				if (name !== 'img' || !source) return;
				let url; try { url = new URL(source.trim().startsWith('//') ? 'https:' + source.trim() : source); } catch {}
				const remote = ['http:', 'https:'].includes(url?.protocol) ? url.href : null;
				if (!remote && !/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(source.trim())) return;
				part.images.push({ start: part.label !== undefined ? part.start : this.sourcePosition(part, parser.startIndex), end: part.label !== undefined ? part.end : this.sourcePosition(part, parser.endIndex) + 1, attributes, source }); this.sources.set(source, remote);
			} }, { decodeEntities: true });
			parser.end(part.html);
		}
	}
	// The parser strips Markdown container prefixes. Match each line against the original bytes.
	sourcePosition(part, index) {
		for (const piece of part.pieces) {
			if (index >= piece.html.length) { index -= piece.html.length; continue; }
			const before = piece.html.slice(0, index).split('\n');
			const line = before.length - 1;
			const logical = piece.html.split('\n')[line].replace(/\r$/, '');
			const raw = decoder.decode(this.input.subarray(piece.start, piece.end)).split('\n');
			const physical = raw[line].replace(/\r$/, '');
			if (!physical.endsWith(logical)) throw new Error('Invalid image source position');
			const prefix = raw.slice(0, line).map(value => value + '\n').join('');
			const column = physical.length - logical.length + before.at(-1).length;
			return piece.start + encoder.encode(prefix + physical.slice(0, column)).length;
		}
		throw new Error('Invalid image source position');
	}
	rewrite(cached) {
		const edits = [];
		for (const part of this.parts) {
			if (!part.images.length) continue;
			if (part.label !== undefined) { const image = part.images[0]; const title = image.attributes.title; const value = `![${part.label}](${cached.get(image.source)}${part.title ? ' ' + part.title : title ? ' "' + title.replaceAll('&', '&amp;').replaceAll('\n', '&#10;').replaceAll('\r', '&#13;').replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"' : ''})`; edits.push({ start: part.start, end: part.end, value }); }
			else for (const image of part.images) { const attributes = { ...image.attributes, src: cached.get(image.source) }; const value = '<img' + Object.entries(attributes).map(([key, value]) => ` ${key}="${value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')}"`).join('') + '>'; edits.push({ start: image.start, end: image.end, value }); }
		}
		const output = []; let position = 0;
		for (const edit of edits.sort((a, b) => a.start - b.start)) { output.push(decoder.decode(this.input.subarray(position, edit.start)), edit.value); position = edit.end; }
		output.push(decoder.decode(this.input.subarray(position)));
		return output.join('');
	}
}

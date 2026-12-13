import { Assets } from './assets.js';
import { AccountAccess } from './account_access.js';
import { parse as parseCsv } from 'csv-parse/sync';
import { parseDocument } from 'htmlparser2';
import { DOMParser } from '@xmldom/xmldom';
import { Abbreviation } from '../public/abbreviation.js';
import { randomUUID } from 'node:crypto';
import { mongoose, Library, Snippet, SnippetAsset, Operation, Conflict, Account, Change, Member, Group, PersonalAbbreviation } from '../model/index.js';
import { Fault, Support, Yaml } from './support.js';
import { Billing } from './billing.js';
import { RichText } from './rich_text.js';
import { ApiRateLimit } from '../rate_limit.js';

export class Libraries {
	static async personalState(ctx, session = null, visible = null) {
		const overrides = await Libraries.personalMap(ctx, session);
		if (!overrides.size) return [];
		if (!visible) {
			const libraries = await Support.transactionRead(Library.find({ account: ctx.account, state: { $ne: 'purged' } }).session(session).lean(), session);
			visible = libraries.filter(library => Support.access(ctx, library).read);
		}
		const snippets = await Support.transactionRead(Snippet.find({ account: ctx.account, id: { $in: [...overrides.keys()] }, library: { $in: visible.map(row => row._id) }, state: { $ne: 'purged' } }).select('id').session(session).lean(), session);
		const allowed = new Set(snippets.map(row => row.id));
		return [...overrides.values()].filter(row => allowed.has(row.snippet));
	}
	static async personalMap(ctx, session = null) {
		const overrides = await Support.transactionRead(PersonalAbbreviation.find({ account: ctx.account, user: ctx.user }).select('snippet trigger revision conflicts -_id').session(session).lean(), session);
		return new Map(overrides.map(row => [row.snippet, row]));
	}
	static async personalize(ctx, libraries, session = null, personal = null) {
		const selected = libraries.flatMap(library => library.snippets);
		if (!selected.length) return libraries;
		personal ??= await Libraries.personalMap(ctx, session);
		for (const library of libraries) for (const snippet of library.snippets) {
			const override = library.shared ? personal.get(snippet.id) : null;
			snippet.personal = override || { snippet: snippet.id, trigger: null, revision: 0, conflicts: [] };
			snippet.effective_trigger = override?.trigger ?? snippet.trigger;
			snippet.abbreviation_collision = false;
		}
		const triggers = new Set(selected.map(snippet => snippet.effective_trigger).filter(Boolean));
		if (!triggers.size) return libraries;
		const counts = await Libraries.triggerCounts(ctx, session, triggers, personal);
		for (const snippet of selected) snippet.abbreviation_collision = triggers.has(snippet.effective_trigger) && counts.get(snippet.effective_trigger) > 1;
		return libraries;
	}
	static async triggerCounts(ctx, session, triggers, personal, exclude = null) {
		const visible = (await Support.transactionRead(Library.find({ account: ctx.account, state: 'active' }).session(session).lean(), session)).filter(library => Support.access(ctx, library).read);
		const shared = new Set(visible.filter(library => library.shared).map(library => String(library._id)));
		const ids = [...personal.values()].filter(row => triggers.has(row.trigger)).map(row => row.snippet);
		const filter = { library: { $in: visible.map(library => library._id) }, state: 'active', $or: [{ trigger: { $in: [...triggers] } }, { id: { $in: ids } }] };
		const counts = new Map();
		for (const row of await Support.transactionRead(Snippet.find(filter).select('id library trigger').session(session).lean(), session)) {
			if (row.id === exclude) continue;
			const effective = (shared.has(String(row.library)) ? personal.get(row.id)?.trigger : null) ?? row.trigger;
			counts.set(effective, (counts.get(effective) || 0) + 1);
		}
		return counts;
	}
	static async personal(ctx, id, body, session) {
		const snippet = await Snippet.findOne({ account: ctx.account, id, state: 'active' }).session(session).read('primary').lean();
		Support.assert(snippet, 'Snippet not found', 404);
		const library = await Libraries.raw(ctx, String(snippet.library), session);
		Support.assert(library.state === 'active', 'Library not found', 404);
		Support.assert(library.shared && Support.access(ctx, library).edit, 'Shared-library editing permission required', 403);
		Support.assert(body.trigger === null || typeof body.trigger === 'string', 'Invalid abbreviation');
		Support.assert(Number.isSafeInteger(body.base_revision) && body.base_revision >= 0, 'Invalid personal revision');
		const trigger = Abbreviation.normalize(body.trigger) || null;
		Support.assert(trigger === null || /^[a-z0-9-]{1,63}$/.test(trigger), 'Use 1–63 lowercase letters, numbers or hyphens');
		const filter = { account: ctx.account, user: ctx.user, snippet: id };
		const current = await PersonalAbbreviation.findOne(filter).session(session).read('primary').lean() || { ...filter, trigger: null, revision: 0, conflicts: [] };
		if (body.conflict) Support.assert(current.conflicts.some(conflict => conflict.id === body.conflict), 'Personal conflict no longer exists', 409);
		if (body.base_revision !== current.revision) {
			await PersonalAbbreviation.updateOne(filter, { $setOnInsert: { trigger: current.trigger }, $inc: { revision: 1 }, $push: { conflicts: { id: body.operation_id, trigger, base_revision: body.base_revision } } }, { upsert: true, session });
		} else {
			const effective = trigger ?? snippet.trigger;
			if (effective) {
				const overrides = await Support.transactionRead(PersonalAbbreviation.find({ account: ctx.account, user: ctx.user }).select('snippet trigger -_id').session(session).lean(), session);
				const counts = await Libraries.triggerCounts(ctx, session, new Set([effective]), new Map(overrides.map(row => [row.snippet, row])), id);
				Support.assert(!counts.has(effective), 'Duplicate personal abbreviation; choose another abbreviation', 409);
			}
			await PersonalAbbreviation.updateOne(filter, { $set: { trigger, revision: current.revision + 1, conflicts: current.conflicts.filter(conflict => conflict.id !== body.conflict) } }, { upsert: true, session });
		}
		await Support.change(ctx.account, library._id, 'personal_abbreviation', session);
		return { personal_abbreviations: await Libraries.personalState(ctx, session), personal_snippet: id, personal_library: String(library._id) };
	}
	static retention = 30 * 86400000;
	static receiptRetention = 30 * 86400000;
	// Legacy receipts have no expiry; they stay valid until the migration stamps them.
	static live() { return { expires: { $not: { $lte: new Date() } } }; }
	static trashFields(actor, now = new Date()) { return { state: 'trashed', trashed_at: now, expires_at: new Date(+now + Libraries.retention), trashed_by: actor }; }
	static content(value) {
		const content = value?.content || (value?.type === 'rich_text' ? { version: 2, type: 'rich_text', markdown: value?.replace, variables: value?.variables || {} } : { version: 1, type: value?.type || 'plain_text', language: value?.language || 'plain_text', text: value?.replace, variables: value?.variables });
		if (content.version === 2 && content.type === 'rich_text') return RichText.content(content);
		Support.assert(content.version === 1 && ['plain_text', 'code', 'template'].includes(content.type) && typeof content.text === 'string', 'Unsupported snippet content');
		Support.assert(content.type !== 'code' || (typeof content.language === 'string' && content.language.length > 0 && content.language.length <= 100 && !/[\x00-\x1f\x7f]/.test(content.language)), 'Invalid language');
		return { version: 1, type: content.type, text: content.text.replaceAll('\r\n', '\n'), ...(content.type === 'code' ? { language: content.language } : {}), ...(content.type === 'template' ? { variables: content.variables || {} } : {}) };
	}
	static value(entry, previous = null) {
		Support.assert(previous?.type !== 'template' || entry?.content?.type !== 'template' || Object.hasOwn(entry.content, 'variables'), 'Template variables are required when editing a template; update or reload your client.');
		Support.assert(entry?.title == null || (typeof entry.title === 'string' && Buffer.byteLength(entry.title) <= 500 && !/[\x00-\x1f\x7f]/.test(entry.title)), 'Invalid title');
		Support.assert(entry?.trigger == null || typeof entry.trigger === 'string', 'Invalid abbreviation');
		return { trigger: Abbreviation.normalize(entry?.trigger) || null, title: entry?.title || '', content: Libraries.content(entry) };
	}
	static preparedEntry = Symbol('prepared entry');
	static preparedYaml = Symbol('prepared YAML');
	static async prepared(ctx,entry,session=null,budget=undefined){if(entry?.[Libraries.preparedEntry])return entry[Libraries.preparedEntry];if(entry?.content?.type==='rich_text')return{...entry,content:await RichText.prepare(ctx,entry.content,session,budget)};if(entry?.type==='rich_text')return{...entry,content:await RichText.prepare(ctx,{version:2,type:'rich_text',markdown:entry.replace,variables:entry.variables||{}},session,budget)};return entry;}
	static yaml(entry) { const value = Libraries.value(entry); return { trigger: value.trigger, title: value.title, replace: value.content.type === 'rich_text' ? value.content.markdown : value.content.text, type: value.content.type, language: value.content.language || 'plain_text', variables: value.content.variables || {} }; }
	// Bundles carry their images; YAML exports cannot.
	static exportEntry(entry,bundle=false){const value=Libraries.value(entry);if(value.content.type==='rich_text'){Support.assert(bundle===true||!value.content.assets.length,'Export rich text with images as a TypeRelay bundle',409);return{trigger:value.trigger,title:value.title,replace:value.content.markdown,type:'rich_text',variables:value.content.variables};}return Libraries.yaml(value);}
	static richInput(snippet) { return { ...snippet.content, assets: Object.fromEntries((snippet.content.assets || []).map(id => [id, `/snippet-assets/${snippet.account}/${id}`])) }; }
	static richPreview(snippet) {
		try { return RichText.render(Libraries.richInput(snippet)).html; }
		catch (error) {
			// Older clients could save Enter actions inside code blocks. Keep the source available for repair.
			if (error.message.startsWith('Rich-text Enter actions must be')) return null;
			throw error;
		}
	}
	static entry(snippet, html) { if (snippet.content?.type === 'rich_text') return { ...snippet, replace: snippet.content.markdown, rich_html: html === undefined ? Libraries.richPreview(snippet) : html }; return { ...snippet, replace: snippet.content?.text }; }
	// Rendered rich HTML is cached by input hash; time-dependent snippets are rendered every time and a cache failure falls back to rendering.
	static async richHtml(snippets) {
		// The key includes the renderer build so a changed WASM never serves old HTML.
		RichText.load();
		const items = snippets.map(snippet => snippet.content?.type === 'rich_text' && !/{{\s*(date|time|timestamp)/.test(snippet.content.markdown || '') ? { snippet, key: 'rich_html:' + RichText.version + ':' + Support.hash(JSON.stringify(Libraries.richInput(snippet))) } : null);
		const keys = items.filter(Boolean).map(item => item.key);
		let hits = new Map();
		if (keys.length) try { const values = await ApiRateLimit.getCache().getMany(keys); keys.forEach((key, index) => hits.set(key, values[index])); } catch {}
		const misses = new Map();
		const html = items.map(item => { if (!item) return undefined; const hit = hits.get(item.key); if (typeof hit === 'string') return hit; const value = Libraries.richPreview(item.snippet); if (value !== null) misses.set(item.key, value); return value; });
		if (misses.size) try { await ApiRateLimit.getCache().setMany([...misses].map(([key, value]) => ({ key, value })), { ttlMs: 7 * 86400000 }); } catch {}
		return html;
	}
	static audience(library) {
		if (!library.shared) return 'personal';
		return Support.hash(JSON.stringify([library.creator, library.editable, library.members.map(String).sort(), library.groups.map(String).sort(), library.audience_version || 0]));
	}
	static checkAudience(library, body) {
		Support.assert(body.destination_audience === undefined || body.destination_audience === Libraries.audience(library), 'Library sharing changed. Review who can access this library before saving again.', 409);
	}
	static view(ctx, library) { const { audience_version, engine_bytes, ...data } = library; return { ...data, audience: Libraries.audience(library), _id: String(library._id), deleted: library.state !== 'active', permissions: Support.access(ctx, library) }; }
	static async hydrate(library, session, records = null) {
		const entries = records || await Support.transactionRead(Snippet.find({ library: library._id, state: { $ne: 'purged' } }).sort({ position: 1, id: 1 }).session(session || null).lean(), session);
		const html = await Libraries.richHtml(entries);
		const rendered = entries.map((entry, index) => Libraries.entry(entry, html[index]));
		// Copies keep personalize() from writing personal fields onto records.
		return { ...library, snippets: rendered.filter(entry => entry.state === 'active').sort((a, b) => (new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))).map(entry => ({ ...entry })), records: rendered };
	}
	static async raw(ctx, id, session) {
		const library = await Support.transactionRead(Library.findOne({ _id: Support.id(id), account: ctx.account }).session(session || null).lean(), session);
		Support.assert(library && Support.access(ctx, library).read, 'Library not found', 404);
		return library;
	}
	static async get(ctx, id, session, includeTrash = false) {
		const library = await Libraries.raw(ctx, id, session);
		Support.assert(includeTrash || library.state === 'active', 'Library not found', 404);
		return (await Libraries.personalize(ctx, [await Libraries.hydrate(library, session)], session))[0];
	}
	static async editable(ctx, session = null) {
		const libraries = await Support.transactionRead(Library.find({ account: ctx.account, state: 'active' }).select('name shared account creator state editable members groups revision audience_version').session(session).lean(), session);
		return libraries.filter(item => Support.access(ctx, item).edit);
	}
	static async list(ctx, session) {
		const libraries = await Support.transactionRead(Library.find({ account: ctx.account, state: 'active' }).session(session || null).lean(), session);
		const visible = libraries.filter(library => Support.access(ctx, library).read);
		const records = await Support.transactionRead(Snippet.find({ library: { $in: visible.map(library => library._id) }, state: { $ne: 'purged' } }).sort({ position: 1, id: 1 }).session(session || null).lean(), session);
		const grouped = Map.groupBy(records, record => String(record.library));
		return Libraries.personalize(ctx, await Promise.all(visible.map(async library => Libraries.view(ctx, await Libraries.hydrate(library, session, grouped.get(String(library._id)) || [])))), session);
	}
	static async search(ctx, query, limit) {
		const libraries = await Library.find({ account: ctx.account, state: 'active' }).select('account creator name shared editable members groups state').lean();
		const visible = libraries.filter(library => Support.access(ctx, library).read);
		const results = [];
		let personal;
		const matches = value => (value || '').toLowerCase().includes(query);
		const batchSize = 32;
		for (let offset = 0; offset < visible.length; offset += batchSize) {
			const batch = visible.slice(offset, offset + batchSize);
			// Match the library view's newest-first order with position and ID as tie breakers.
			const records = await Snippet.find({ account: ctx.account, library: { $in: batch.map(library => library._id) }, state: 'active' }).select('library id title trigger content.type content.markdown content.text -_id').sort({ updatedAt: -1, position: 1, id: 1 }).lean();
			const grouped = Map.groupBy(records, snippet => String(snippet.library));
			for (const library of batch) {
				const id = String(library._id);
				if (matches(library.name)) results.push({ library: id, title: library.name, name: 'Library' });
				if (results.length === limit) return results;
				if (library.shared) personal ??= await Libraries.personalMap(ctx);
				for (const snippet of grouped.get(id) || []) {
					const trigger = (library.shared ? personal.get(snippet.id)?.trigger : null) ?? snippet.trigger;
					const content = snippet.content;
					const replace = (content?.type === 'rich_text' ? content.markdown : content?.text) || '';
					if (matches(trigger) || matches(snippet.title) || matches(replace)) results.push({ library: id, snippet: snippet.id, title: snippet.title || trigger || 'Untitled snippet', name: library.name, preview: replace.slice(0, 240) });
					if (results.length === limit) return results;
				}
			}
		}
		return results;
	}
	static async validate(entries, ctx = null, session = null) {
		const values = entries.map(Libraries.value);
		const { matches } = await Yaml.validate(values.map(Libraries.yaml));
		if (ctx) await Libraries.validateAssets(values, ctx, session);
		return matches;
	}
	static librarySize(matches) {
		const size = Buffer.byteLength(JSON.stringify(matches));
		Support.assert(size <= 1048576, 'Library exceeds the engine limit', 409);
		return size;
	}
	// Validates entries independently in one helper process; returns each entry's error or null.
	static async failures(entries) {
		const failures = entries.map(() => null); const pending = [];
		for (const [index, entry] of entries.entries()) { if (entry == null) continue; try { pending.push([index, Libraries.yaml(entry)]); } catch (error) { failures[index] = error; } }
		const results = await Yaml.each(pending.map(([, match]) => match));
		for (const [position, [index]] of pending.entries()) {
			if (results[position].error) failures[index] = new Fault(422, results[position].error);
		}
		return failures;
	}
	static async validateAssets(values, ctx, session = null) {
		const ids = [...new Set(values.flatMap(value => value.content.type === 'rich_text' ? value.content.assets : []))];
		if (!ids.length) return;
		Support.assert((await Assets.visible(ctx, ids, session)).length === ids.length, 'Rich text references an inaccessible image asset', 422);
		const assets = await Support.transactionRead(SnippetAsset.find({ account: ctx.account, id: { $in: ids } }).select('id size').session(session || null).lean(), session);
		Support.assert(assets.length === ids.length, 'Rich text references a missing image asset', 422);
		const sizes = new Map(assets.map(asset => [asset.id, asset.size]));
		for (const value of values.filter(value => value.content.type === 'rich_text')) {
			Support.assert(value.content.assets.reduce((total, id) => total + sizes.get(id), 0) <= 8 * 1048576, 'Rich-text images exceed 8 MiB', 422);
		}
		await SnippetAsset.updateMany({ account: ctx.account, id: { $in: ids } }, { $set: { last_referenced_at: new Date() }, $pull: { staged_by: ctx.user } }, { session: session || null });
	}
	static importFormats = {
		typerelay: { name: 'TypeRelay bundle', accept: '.typerelay.zip,.zip', instructions: 'Choose a TypeRelay bundle containing snippets.yml and its deduplicated image assets.', beta: false },
		yaml: { name: 'TypeRelay YAML', accept: '.yml,.yaml', instructions: 'Choose a TypeRelay YAML export.', beta: false },
		snippetslab: { name: 'SnippetsLab', accept: '.json', instructions: 'In SnippetsLab, use Library → Export → JSON.', beta: false },
		raycast: { name: 'Raycast', accept: '.json', instructions: 'Choose a Raycast snippets JSON export. Placeholders are preserved literally and marked Needs review without an abbreviation.', beta: false },
		keyboardmaestro: { name: 'Keyboard Maestro', accept: '.kmmacros', instructions: 'Choose a Keyboard Maestro XML export. Single typing/pasting actions support text, formatting and images. Other macros are skipped; dynamic or restricted macros require review.', beta: false },
		textexpander: { name: 'TextExpander', accept: '.csv', instructions: 'On TextExpander.com, open Import/Export → Export and download a group as CSV. Native .textexpander files are not supported.', beta: true },
		textblaze: { name: 'Text Blaze', accept: '.json', instructions: 'Open the Text Blaze dashboard’s Import/Export page and export folders as JSON.', beta: true },
		typeit4me: { name: 'TypeIt4Me', accept: '.typeit4me', instructions: 'Choose a .typeit4me snippet set from Finder. Beta supports recognized XML set and XML property-list layouts; binary files are not supported.', beta: true },
	};
	static htmlText(html) {
		Support.assert(typeof html === 'string', 'Invalid HTML content');
		const document = parseDocument(html);
		const render = (node, depth = 0) => {
			Support.assert(depth < 100, 'HTML nesting is too deep');
			if (node.type === 'text') return node.data;
			if (['script', 'style', 'iframe', 'object', 'img', 'head'].includes(node.name)) return '';
			if (node.name === 'br') return '\n';
			const text = (node.children || []).map(child => render(child, depth + 1)).join('');
			return text + (['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3'].includes(node.name) && !text.endsWith('\n') ? '\n' : '');
		};
		return render(document);
	}
	static xmlSet(source, format = 'typeit4me') {
		const name = Libraries.importFormats[format].name;
		Support.assert(typeof source === 'string' && !source.startsWith('bplist'), 'Choose a ' + name + ' XML export; binary property lists are not supported');
		// Recognize the standard plist declaration without resolving its external DTD.
		source = source.replace(/<!DOCTYPE plist PUBLIC "-\/\/Apple(?: Computer)?\/\/DTD PLIST 1\.0\/\/EN" "https?:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd"\s*>/g, '');
		Support.assert(!/<!DOCTYPE|<!ENTITY/i.test(source), 'XML declarations with DTDs/entities are not supported');
		let invalid = false; let document;
		try { document = new DOMParser({ onError: () => { invalid = true; } }).parseFromString(source, 'application/xml'); } catch { invalid = true; }
		Support.assert(!invalid && document?.documentElement, 'Malformed ' + name + ' XML');
		const children = node => Array.from(node.childNodes || []).filter(child => child.nodeType === 1);
		const decode = (node, depth = 0) => {
			Support.assert(depth < 30, 'XML nesting is too deep');
			if (node.tagName === 'dict') {
				const items = children(node); const result = Object.create(null);
				Support.assert(items.length % 2 === 0, 'Malformed property-list dictionary');
				for (let index = 0; index < items.length; index += 2) { Support.assert(items[index].tagName === 'key' && !Object.hasOwn(result, items[index].textContent), 'Invalid or duplicate property-list key'); result[items[index].textContent] = decode(items[index + 1], depth + 1); }
				return result;
			}
			if (node.tagName === 'array') return children(node).map(child => decode(child, depth + 1));
			if (node.tagName === 'string') return node.textContent;
			if (node.tagName === 'data' && format === 'keyboardmaestro') return { base64: node.textContent };
			if (node.tagName === 'true' || node.tagName === 'false') return node.tagName === 'true';
			return null;
		};
		const root = document.documentElement;
		if (root.tagName === 'plist') { const nodes = children(root); Support.assert(nodes.length === 1, 'Invalid property list'); return decode(nodes[0]); }
		Support.assert(format !== 'keyboardmaestro', 'Choose a Keyboard Maestro XML property list');
		Support.assert(['typeit4me', 'snippets', 'clippings'].includes(root.tagName.toLowerCase()), 'Unrecognized TypeIt4Me XML layout');
		const records = children(root);
		Support.assert(records.every(node => ['snippet', 'clipping'].includes(node.tagName.toLowerCase())), 'Unrecognized TypeIt4Me record layout');
		return { name: root.getAttribute('name'), snippets: records.map(node => Object.fromEntries(children(node).map(field => [field.tagName, field.textContent]))) };
	}
	static keyboardMaestro(source) {
		Support.assert(Array.isArray(source), 'Expected a Keyboard Maestro group array');
		const groups = new Map(); const macros = new Set(); const warnings = [];
		const restricted = item => item.IsActive === false || item.IsEnabled === false || item.Enabled === false || item.Disabled === true || (item.Activate !== undefined && item.Activate !== 'Normal') || (item.Targeting && Object.keys(item.Targeting).length > 0 && item.Targeting.Targeting !== 'All') || (item.TargetingType !== undefined && item.TargetingType !== 'Front') || (item.TargetApplication && Object.keys(item.TargetApplication).length > 0);
		for (const row of source) {
			Support.assert(row && typeof row.UID === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(row.UID) && typeof row.Name === 'string' && Array.isArray(row.Macros), 'Invalid Keyboard Maestro group');
			if (!groups.has(row.UID)) groups.set(row.UID, { id: row.UID, name: row.Name, snippets: [], review: false });
			Support.assert(groups.size <= 256, 'Import exceeds 256 libraries');
			const group = groups.get(row.UID);
			group.review ||= restricted(row);
			for (const macro of row.Macros) {
				Support.assert(macro && typeof macro.UID === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(macro.UID) && !macros.has(macro.UID) && Array.isArray(macro.Actions) && (macro.Name === undefined || typeof macro.Name === 'string') && (macro.Triggers === undefined || Array.isArray(macro.Triggers)), 'Invalid or duplicate Keyboard Maestro macro');
				macros.add(macro.UID);
				Support.assert(macros.size <= 1000, 'Import exceeds 1000 macros');
				const title = macro.Name || 'Untitled macro'; const action = macro.Actions[0];
				const reason = macro.Actions.length !== 1 ? 'expected exactly one action' : action?.MacroActionType !== 'InsertText' ? 'not a text insertion action' : !['ByTyping', 'ByPasting'].includes(action.Action) ? 'not a typing or pasting action' : null;
				if (reason) { warnings.push('Skipped ' + group.name + ' / ' + title + ': ' + reason + '.'); continue; }
				const triggers = macro.Triggers || []; const trigger = triggers[0]; const notes = [];
				const ordinary = triggers.length === 1 && trigger?.MacroTriggerType === 'TypedString' && typeof trigger.TypedString === 'string' && trigger.SimulateDeletes === true && Object.keys(trigger).every(key => ['MacroTriggerType', 'TypedString', 'SimulateDeletes'].includes(key));
				if (triggers.length && !ordinary) notes.push('Multiple or unsupported triggers/settings were not imported. No abbreviation is assigned.');
				group.snippets.push({ id: macro.UID, title, text: action.Text, styled: action.Action === 'ByPasting' ? action.StyledText : undefined, trigger: ordinary ? trigger.TypedString : null, review: restricted(macro) || restricted(action), warnings: notes });
			}
		}
		return { groups: [...groups.values()], warnings };
	}
	static async previewImport(format, body) {
		Support.assert(Object.hasOwn(Libraries.importFormats, format), 'Unknown import format');
		Support.assert(body && Buffer.byteLength(JSON.stringify(body.source) || '') <= 8 * 1048576, 'Import exceeds 8 MiB');
		if (format === 'snippetslab') {
			let source = body.source;
			if (typeof source === 'string') { try { source = JSON.parse(source); } catch { Support.assert(false, 'Invalid SnippetsLab JSON'); } }
			const preview = await Libraries.snippetsLab(source);
			Support.assert(preview.entries.length > 0, 'No snippets found in this export');
			return preview;
		}
		const filename = typeof body.filename === 'string' ? body.filename : Libraries.importFormats[format].name;
		const name = filename.split(/[\\/]/).pop().replace(/\.[^.]+$/, '').slice(0, 85) || 'Imported snippets';
		let groups; let warnings = [];
		if (format === 'yaml') {
			const parsed = await Yaml.run(body.source);
			groups = [{ name, snippets: parsed.matches }];
		} else if (format === 'keyboardmaestro') {
			({ groups, warnings } = Libraries.keyboardMaestro(Libraries.xmlSet(body.source, format)));
		} else if (format === 'textexpander') {
			Support.assert(typeof body.source === 'string', 'Choose a CSV export');
			let records;
			try { records = parseCsv(body.source, { bom: true, columns: headers => { Support.assert(new Set(headers).size === headers.length, 'Duplicate CSV headers'); return headers; }, skip_empty_lines: true, max_record_size: 1048576, to: 1001 }); } catch { Support.assert(false, 'Malformed CSV: check quoting and column counts'); }
			Support.assert(records.length > 0 && Object.hasOwn(records[0], 'abbreviation') && Object.hasOwn(records[0], 'snippet'), 'CSV requires abbreviation and snippet headers; label is optional');
			groups = [{ name, snippets: records.map(record => ({ trigger: record.abbreviation, title: record.label || '', text: record.snippet })) }];
		} else {
			let source;
			try { source = format === 'typeit4me' ? Libraries.xmlSet(body.source) : (typeof body.source === 'string' ? JSON.parse(body.source) : body.source); } catch (error) { Support.assert(false, error.status ? error.message : 'Invalid ' + Libraries.importFormats[format].name + ' export'); }
			Support.assert(source && typeof source === 'object', 'Unrecognized export structure');
			if (format === 'raycast') {
				Support.assert(Array.isArray(source), 'Choose a Raycast snippets JSON array');
				Support.assert(source.length <= 1000, 'Import exceeds 1000 snippets');
				Support.assert(source.every(record => record && typeof record.name === 'string' && typeof record.text === 'string' && (!Object.hasOwn(record, 'keyword') || typeof record.keyword === 'string')), 'Invalid Raycast record: expected name, text and optional keyword strings');
				source = { name, snippets: source.map(record => ({ title: record.name, text: record.text, trigger: record.keyword })) };
			}
			if (Array.isArray(source) && source.length && source.every(record => record && typeof record === 'object' && ['text', 'body', 'snippet', 'replace', 'plainText', 'content', 'clip'].some(key => typeof record[key] === 'string'))) source = { name, snippets: source };
			const rows = Array.isArray(source) ? source : source.folders || source.sets;
			if (rows) {
				Support.assert(Array.isArray(rows), 'Invalid folder/set collection');
				groups = []; const queue = rows.map(row => ({ row, path: [], depth: 0 }));
				while (queue.length) {
					const { row, path, depth } = queue.shift();
					Support.assert(row && typeof row === 'object' && depth < 20 && groups.length < 256, 'Invalid or excessive folder hierarchy');
					if (Array.isArray(row.snippets || row.clippings)) {
						const next = [...path, row.name || row.title || name];
						groups.push({ name: next.join(' › '), snippets: row.snippets || row.clippings });
						Support.assert(!row.children || Array.isArray(row.children), 'Invalid child folders');
						queue.push(...(row.children || []).map(child => ({ row: child, path: next, depth: depth + 1 })));
					} else { Support.assert(false, 'Unrecognized folder/set layout: expected a snippets or clippings array'); }
				}
			} else {
				Support.assert(Array.isArray(source.snippets || source.clippings), 'Unrecognized export layout: expected folders, sets, snippets or clippings');
				groups = [{ name: source.name || source.title || name, snippets: source.snippets || source.clippings }];
			}
		}
		const entries = [];
		Support.assert(groups.length <= 256, 'Import exceeds 256 libraries');
		for (const [groupIndex, group] of groups.entries()) {
			Support.assert(typeof group.name === 'string', 'Invalid library name');
			for (const [index, record] of group.snippets.entries()) {
				Support.assert(entries.length < 1000 && record && typeof record === 'object', 'Invalid record or more than 1000 snippets');
				const original = record.trigger ?? record.shortcut ?? record.abbreviation ?? record.abbr ?? null;
				const entry = { key: groupIndex + ':' + index, folder: String(groupIndex), name: group.name.replaceAll('/', '∕').replaceAll('\\', '∖').slice(0, 85), title: record.title ?? record.name ?? record.label ?? '', original_trigger: original, trigger: Abbreviation.normalize(original) || null, warnings: [] };
				let text = record.text ?? record.body ?? record.snippet ?? record.replace ?? record.plainText ?? record.content ?? record.clip;
				if (format === 'keyboardmaestro') {
					entry.key = group.id + ':' + record.id; entry.folder = group.id; entry.warnings.push(...record.warnings);
					if (record.styled !== undefined) {
						try { const styled = await RichText.styled(record.styled); entry.warnings.push(...styled.warnings); entry.styled = styled.html; text = Libraries.htmlText(styled.html); } catch (error) { entry.error = 'Styled text could not be imported: ' + error.message; }
					}
				}
				if (record.html && format === 'textblaze') { entry.styled = record.html; text = Libraries.htmlText(entry.styled); }
				else if (!['yaml', 'raycast', 'keyboardmaestro'].includes(format) && typeof text === 'string' && /^\{\\rtf/i.test(text)) { entry.styled = RichText.rtf(text); text = Libraries.htmlText(entry.styled); }
				if (typeof text !== 'string') { entry.error ||= 'No readable text found; images/binary content cannot be imported.'; text = ''; }
				const commandText = format === 'keyboardmaestro' ? text + '\n' + (record.text || '') : text;
				const dynamic = format !== 'yaml' && (/\{(?:[a-z][a-z0-9_-]*(?=[:;}])|=)/i.test(commandText) || /%[A-Za-z]|%\{|[⊢⊣]|\{\{|\$\|\$/.test(commandText) || /script|macro/i.test(String(record.type || record.kind || '')) || (format === 'raycast' && /\{(?:argument|clipboard|cursor)\b[^}]*\}/i.test(commandText)));
				entry.review = dynamic || (format === 'keyboardmaestro' && (record.review || group.review));
				if (entry.review) { entry.title = (entry.title || original || 'Imported snippet') + ' (Needs review)'; entry.trigger = null; entry.warnings.push(dynamic ? 'Unsupported commands preserved literally. No abbreviation is assigned.' : 'Disabled or restricted macro; activation/targeting rules are not imported. No abbreviation is assigned.'); }
				if (entry.styled && !dynamic && !entry.error) { try { entry.content = RichText.content({ version: 2, type: 'rich_text', markdown: entry.styled, variables: {} }); if (format !== 'keyboardmaestro') entry.warnings.push('Imported rich text. Images are cached when the import is committed.'); } catch (error) { entry.error = error.message; } }
				if (entry.styled && dynamic) { if (format === 'keyboardmaestro' && typeof record.text === 'string' && record.text && !text.includes(record.text)) text += '\nPlain-text source:\n' + record.text; entry.warnings.push('Styled content is preserved as literal text for review; formatting and images are omitted.'); }
				delete entry.styled;
				entry.content ||= format === 'yaml' ? Libraries.content(record) : { version: 1, type: dynamic ? 'code' : 'plain_text', text: text.replaceAll('\r\n', '\n'), ...(dynamic ? { language: 'plain_text' } : {}) };
				if (entry.trigger && (typeof entry.trigger !== 'string' || !/^[a-z0-9-]{1,63}$/.test(entry.trigger))) entry.trigger_error = 'Correct or clear this abbreviation before importing.';
				entries.push(entry);
			}
		}
		for (const [index, failure] of (await Libraries.failures(entries.map(entry => ({ ...entry, trigger: null })))).entries()) if (failure) entries[index].error ||= failure.message;
		Support.assert(entries.length > 0 || (format === 'keyboardmaestro' && warnings.length > 0), 'No snippets found; this export layout may not be supported');
		return { entries, warnings };
	}
	static async snippetsLab(source) {
		Support.assert(source && typeof source === 'object' && source.contents && Array.isArray(source.contents.snippets), 'Choose a SnippetsLab JSON library export');
		Support.assert(Buffer.byteLength(JSON.stringify(source)) <= 8 * 1048576, 'Import exceeds 8 MiB');
		Support.assert(!source.contents.folders || Array.isArray(source.contents.folders), 'Invalid folder list');
		const folders = new Map();
		const queue = (source.contents.folders || []).map(folder => ({ folder, path: [], depth: 0 }));
		while (queue.length) {
			const { folder, path, depth } = queue.shift();
			Support.assert(depth < 20 && folders.size < 256 && typeof folder?.uuid === 'string' && folder.uuid && !folders.has(folder.uuid), 'Invalid or excessive folder hierarchy');
			const next = [...path, typeof folder.title === 'string' && folder.title ? folder.title : 'Untitled'];
			folders.set(folder.uuid, next.join(' › ').replaceAll('/', '∕').replaceAll('\\', '∖').slice(0, 100));
			Support.assert(!folder.children || Array.isArray(folder.children), 'Invalid folder children');
			queue.push(...(folder.children || []).map(child => ({ folder: child, path: next, depth: depth + 1 })));
		}
		const entries = [];
		const warnings = new Set();
		if (source.contents.tags?.length) warnings.add('Tags are not imported.');
		if (source.contents.smartGroups?.length) warnings.add('Smart groups are not imported.');
		if (source.contents.shortcuts?.length) warnings.add('Shortcuts are not imported.');
		for (const [index, snippet] of source.contents.snippets.entries()) {
			Support.assert(Array.isArray(snippet?.fragments) && snippet.fragments.length, 'Snippet ' + (index + 1) + ' has no fragments');
			if (snippet.pinned) warnings.add('Pinned status is not imported.');
			if (snippet.tags?.length) warnings.add('Tags are not imported.');
			for (const [fragmentIndex, fragment] of snippet.fragments.entries()) {
				Support.assert(entries.length < 1000, 'Import at most 1000 fragments at a time');
				Support.assert(fragment && typeof fragment === 'object', 'Invalid snippet fragment');
				if (fragment.note || fragment.noteAttributes?.length) warnings.add('Fragment notes and note formatting are not imported.');
				const title = [snippet.title || 'Untitled', snippet.fragments.length > 1 ? fragment.title || 'Fragment ' + (fragmentIndex + 1) : null].filter(Boolean).join(' — ');
				if (snippet.folder && !folders.has(snippet.folder)) warnings.add('Missing folder references are placed in SnippetsLab.');
				const entry = { key: index + ':' + fragmentIndex, folder: folders.has(snippet.folder) ? snippet.folder : '', name: folders.get(snippet.folder) || 'SnippetsLab', title, trigger: null, content: { version: 1, type: 'code', text: fragment.content, language: fragment.language || 'plain_text' } };
				entries.push(entry);
			}
		}
		for (const [index, failure] of (await Libraries.failures(entries)).entries()) if (failure) entries[index].error = failure.message;
		return { entries, warnings: [...warnings] };
	}
	static importPreview = Symbol('prepared import');
	static conflictValue = Symbol('prepared conflict');
	static importSelection(preview, body) {
		Support.assert(Array.isArray(body.selected) && body.selected.length > 0 && new Set(body.selected.map(item => item?.key)).size === body.selected.length, 'Select valid fragments first');
		const selected = new Map(body.selected.map(item => [item?.key, item]));
		const valid = new Set(preview.entries.filter(entry => !entry.error).map(entry => entry.key));
		Support.assert(body.selected.every(item => item && valid.has(item.key)), 'Selected fragment is invalid');
		for (const entry of preview.entries.filter(entry => selected.has(entry.key) && !entry.review)) { const trigger = Abbreviation.normalize(selected.get(entry.key).trigger === undefined ? entry.trigger : selected.get(entry.key).trigger); if (trigger) Support.assert(/^[a-z0-9-]{1,63}$/.test(trigger), 'Invalid abbreviation'); }
		return selected;
	}
	static async commitImport(ctx, format, body, session) {
		const preview = body[Libraries.importPreview] || await Libraries.previewImport(format, body);
		const selectedByKey = Libraries.importSelection(preview, body);
		const groups = new Map();
		const active = await Libraries.list(ctx, session);
		const occupied = new Set(active.flatMap(library => library.snippets.flatMap(snippet => [snippet.trigger, snippet.effective_trigger])).filter(Boolean));
		const reserved = new Set(preview.entries.filter(entry => selectedByKey.has(entry.key) && !entry.review).map(entry => Abbreviation.normalize(selectedByKey.get(entry.key).trigger === undefined ? entry.trigger : selectedByKey.get(entry.key).trigger)).filter(Boolean));
		const renamed = [];
		for (const entry of preview.entries.filter(entry => selectedByKey.has(entry.key))) {
			const selected = selectedByKey.get(entry.key);
			const original = entry.review ? null : Abbreviation.normalize(selected.trigger === undefined ? entry.trigger : selected.trigger) || null;
			let trigger = original; let suffix = 2;
			if (trigger && occupied.has(trigger)) { do { const ending = '-' + suffix++; trigger = original.slice(0, 63 - ending.length) + ending; } while (occupied.has(trigger) || reserved.has(trigger)); }
			if (trigger) occupied.add(trigger);
			if (trigger !== original) renamed.push({ key: entry.key, title: entry.title, original, trigger });
			if (!groups.has(entry.folder)) groups.set(entry.folder, { name: entry.name, snippets: [] });
			groups.get(entry.folder).snippets.push({ ...Libraries.value(entry), trigger });
		}
		const libraries = [];
		Support.assert(active.length + groups.size <= 256, 'Active libraries exceed the engine limit', 409);
		const used = new Set((await Library.find({ account: ctx.account, creator: ctx.user }).session(session).read('primary').select('name').lean()).map(item => item.name));
		for (const group of groups.values()) {
			const base = group.name.slice(0, 85); let name = base; let suffix = 2;
			while (used.has(name)) name = base + ' (' + suffix++ + ')';
			used.add(name);
			libraries.push(await Libraries.create(ctx, { name, snippets: group.snippets }, session, true));
		}
		await Libraries.validateVisible(ctx, session, libraries.flatMap(library => library.snippets.map(entry => entry.id)));
		return { libraries, import_summary: { imported: body.selected.length, skipped: preview.warnings || [], renamed } };
	}
	static checkSources(body) {
		Support.assert(body.yaml === undefined || body.snippets === undefined, 'Supply either yaml or snippets');
	}
	static async create(ctx, body, session, importing = false) {
		Libraries.checkSources(body);
		const sourceEntries = body[Libraries.preparedYaml] || (body.yaml !== undefined ? (await Yaml.run(body.yaml)).matches : (body.snippets || []));
		const entries=[];for(const entry of sourceEntries)entries.push(await Libraries.prepared(ctx,entry,session));
		const engine_bytes = Libraries.librarySize(await Libraries.validate(entries, ctx, session));
		await Billing.assertResourceIncrease(ctx, 'libraries', 1, session);
		await Billing.assertResourceIncrease(ctx, 'snippets', entries.length, session);
		const bindings = body.library_asset_sources;
		if (bindings !== undefined) {
			Support.assert(bindings && typeof bindings === 'object' && !Array.isArray(bindings), 'Invalid library image sources', 422);
			const referenced = new Set(entries.flatMap(entry => Libraries.value(entry).content.assets || []));
			for (const [id, sources] of Object.entries(bindings)) {
				Support.assert(referenced.has(id), 'Library image sources must refer to an image in this library', 422);
				Assets.sources(sources);
			}
		}
		const [library] = await Library.create([{ account: ctx.account, creator: ctx.user, engine_bytes, name: Support.text(body.name), shared: false, editable: false, members: [], groups: [], revision: 1, state: 'active' }], { session });
		for (const entry of entries) if (entry.id !== undefined) Support.assert(typeof entry.id === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(entry.id), 'Invalid snippet ID');
		const createdAt = new Date();
		if (entries.length) await Snippet.insertMany(entries.map((entry, position) => ({ account: ctx.account, library: library._id, id: entry.id || randomUUID(), ...Libraries.value(entry), position, revision: 1, state: 'active', createdAt, updatedAt: createdAt })), { session });
		for (const [id, sources] of Object.entries(bindings || {})) if (sources.length) {
			await Assets.addSources(ctx, id, sources, session);
			await Assets.addSources(ctx, id, sources, session, library._id);
		}
		if (!importing) await Libraries.checkReaders(ctx, session, library);
		await Support.change(ctx.account, library._id, 'library', session);
		return Libraries.view(ctx, await Libraries.hydrate(library.toObject(), session));
	}
	static operation(ctx, operation) { return Operation.findOne({ account: ctx.account, user: ctx.user, operation, ...Libraries.live() }).lean(); }
	static async receipt(ctx, stored, session) {
		const result = { ...stored };
		if (stored.group) {
			result.group = await Support.transactionRead(Group.findOne({ _id: stored.group._id, account: ctx.account }).session(session || null).lean(), session);
			if (!result.group) return { deleted: stored.group._id };
		}
		if (stored.personal_snippet) result.personal_abbreviations = await Libraries.personalState(ctx, session);
		if (stored.library_ids) {
			const libraries = (await Support.transactionRead(Library.find({ _id: { $in: stored.library_ids }, account: ctx.account }).session(session || null).lean(), session)).filter(library => Support.access(ctx, library).read);
			const records = await Support.transactionRead(Snippet.find({ library: { $in: libraries.map(library => library._id) }, state: { $ne: 'purged' } }).sort({ position: 1, id: 1 }).session(session || null).lean(), session);
			const grouped = Map.groupBy(records, record => String(record.library));
			result.libraries = await Promise.all(stored.library_ids.flatMap(id => { const library = libraries.find(library => Support.equal(library._id, id)); return library ? [Libraries.hydrate(library, session, grouped.get(String(library._id)) || []).then(value => Libraries.view(ctx, value))] : []; }));
		}
		if (stored.library_id) {
			const raw = await Support.transactionRead(Library.findOne({ _id: stored.library_id, account: ctx.account }).session(session).lean(), session);
			if (raw?.state === 'purged') result.purged = [stored.library_id];
			else result.library = Libraries.view(ctx, await Libraries.get(ctx, stored.library_id, session, true));
		}
		return result;
	}
	// Fetch remote and embedded images before the transaction locks the account.
	static async stage(ctx, input, budget = Assets.budget()) {
		if (!input || typeof input !== 'object') return;
		Libraries.checkSources(input);
		const prepare = async value => { if (value?.content?.type === 'rich_text' || value?.type === 'rich_text') { delete value[Libraries.preparedEntry]; value[Libraries.preparedEntry] = await Libraries.prepared(ctx, value, null, budget); } };
		if (input.yaml !== undefined) input[Libraries.preparedYaml] = (await Yaml.run(input.yaml)).matches;
		for (const entry of input[Libraries.preparedYaml] || (Array.isArray(input.snippets) ? input.snippets : [])) await prepare(entry);
		for (const row of [...(Array.isArray(input.changes) ? input.changes : []), ...(Array.isArray(input.items) ? input.items : []), input]) if (row?.value) await prepare(row.value);
	}
	static assertTabCompatibility(ctx, result) {
		if (ctx.tabActions !== false) return;
		const hasTab = record => {
			const content = record?.content;
			const source = content?.type === 'template' ? content.text : content?.type === 'rich_text' ? content.markdown : '';
			return source?.includes('{{key:tab}}') && source.matchAll(/(\\\\|\\\{\{)|\{\{key:tab\}\}/g).some(match => !match[1]);
		};
		const libraries = [result.library, ...(result.libraries || [])];
		// Only active records in active libraries enter the desktop's expansion snapshot.
		const hasTabLibrary = libraries.some(library => library?.state === 'active' && (library.records || library.snippets || []).some(record => record.state === 'active' && hasTab(record)));
		Support.assert(!hasTabLibrary, 'Update TypeRelay to a version that supports Tab keypress snippets (desktop 1.4.2 or later), then sync again.', 412);
	}

	static mutateV2(req, action, options = {}) {
		const v2 = { method: req.method, route: req.route.path, params: req.params };
		return Libraries.mutate(req.ctx, req.body.operation_id, req.body, action, { ...options, input: req.body, v2 });
	}
	// Older v2 receipts hashed only the payload. Check the target and operation recorded in the result as well.
	static legacyReceipt({ route, params }, body, prior) {
		const result = prior.result;
		const payload = route === '/api/v2/snippets/:id/personal-abbreviation' ? { ...body, snippet: params.id } : body;
		if (result.api_scope || prior.fingerprint !== Support.hash(JSON.stringify(payload))) return false;
		switch (route) {
			case '/api/v2/libraries': return body.base_revision === undefined && !!result.library_id && !result.conflicts && !result.resolved && !result.affected;
			case '/api/v2/libraries/:id': return Number.isInteger(body.base_revision) && !body.target && !!result.library_id && Support.equal(result.library_id, params.id) && !result.conflicts && !result.resolved && !!result.affected === (body.deleted === true);
			case '/api/v2/libraries/:id/snippets': return Support.equal(result.library_id, params.id) && !!result.conflicts && !result.resolved;
			case '/api/v2/snippets/:id/personal-abbreviation': return result.personal_snippet === params.id;
			case '/api/v2/conflicts/:id': return result.resolved === params.id;
			case '/api/v2/team/members/:id': return result.member === params.id;
			case '/api/v2/team/groups/:id': return result.deleted === params.id;
			// A legacy group upsert or import lacks the route or format needed to prove a match.
			case '/api/v2/team/accept': return !!result.account;
			case '/api/v2/snippets/batch': return !!result.moved;
			case '/api/v2/trash/action': return !!body.target && !!body.action && !body.deleted && result.affected?.[0]?.id === body.target.id && !!(result.library_id || result.purged);
			case '/api/v2/trash/empty': return !!result.affected && !result.library_id && !result.purged;
			default: return false;
		}
	}
	static async mutate(ctx, operation, body, action, options = {}) {
		Support.assert(typeof operation === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(operation), 'Stable operation ID required');
		const fingerprint = Support.hash(JSON.stringify(options.v2 ? { ...options.v2, body } : body));
		const replay = await Operation.findOne({ account: ctx.account, user: ctx.user, operation, ...Libraries.live() }).select('fingerprint').lean();
		if (replay && !options.v2) Support.assert(replay.fingerprint === fingerprint, 'Operation ID already used with different content', 409);
		if (!replay) {
			const input = options.input ?? body?.body ?? body;
			const budget = Assets.budget();
			const format = !options.v2 && body?.operation === 'commit_import' ? body.params.format : options.format;
			if (format) {
				const preview = await Libraries.previewImport(format, input);
				const selected = Libraries.importSelection(preview, input);
				for (const [index, entry] of preview.entries.entries()) if (selected.has(entry.key) && !entry.error) preview.entries[index] = await Libraries.prepared(ctx, entry, null, budget);
				input[Libraries.importPreview] = preview;
			}
			const conflictId = !options.v2 && body?.operation === 'resolve_conflict' ? body.params.id : options.conflict;
			if (conflictId && input.choice === 'local') {
				const conflict = await Conflict.findOne({ _id: Support.id(conflictId), account: ctx.account, resolved: false }).lean();
				if (conflict) { await Libraries.get(ctx, String(conflict.library), null, true); input[Libraries.conflictValue] = await Libraries.prepared(ctx, conflict.local); }
			}
			if (options.prepare) await options.prepare(ctx, budget); else await Libraries.stage(ctx, input, budget);
		}
		let result;
		const requested = ctx;
		await mongoose.connection.transaction(async session => {
			await Account.updateOne({ _id: ctx.account }, { $inc: { sequence: 1 } }, { session });
			ctx = await Support.context(ctx.user, ctx.account, session);
			if (options.authorize) await options.authorize(ctx, session);
			let prior = await Operation.findOne({ account: ctx.account, user: ctx.user, operation }).session(session).read('primary').lean();
			// An expired receipt can outlive its TTL by a minute; the same ID then starts a new operation.
			if (prior?.expires <= new Date()) { await Operation.deleteOne({ _id: prior._id }, { session }); prior = null; }
			if (prior) {
				if (prior.fingerprint !== fingerprint) {
					Support.assert(options.v2 && Libraries.legacyReceipt(options.v2, body, prior), 'Operation ID already used with different content', 409);
					await Operation.updateOne({ _id: prior._id }, { $set: { fingerprint } }, { session });
				}
				result = await Libraries.receipt(ctx, prior.result, session);
				Libraries.assertTabCompatibility(requested, result);
				return;
			}
			result = await action(ctx, session);
			Libraries.assertTabCompatibility(requested, result);
			const stored = { ...result };
			// Receipts otherwise return the latest state, which can include another editor's changes.
			if (options.v2?.route === '/api/v2/libraries/:id/snippets' && body.changes.length === 1 && !result.conflicts.length) stored.saved_revision = result.library.snippets.find(row => row.id === body.changes[0].id)?.revision;
			if (options.v2?.route === '/api/v2/libraries/:id') stored.saved_revision = result.library?.revision;
			if (result.personal_snippet) {
				const row = result.personal_abbreviations.find(row => row.snippet === result.personal_snippet);
				if (row && !row.conflicts?.some(item => item.id === operation)) stored.saved_revision = row.revision;
			}
			if (result.library) { stored.library_id = result.library._id; delete stored.library; }
			if (stored.libraries) { stored.library_ids = stored.libraries.map(library => library._id); delete stored.libraries; }
			delete stored.html;
			if (stored.affected) stored.affected = stored.affected.map(({ id, type, library, revision }) => ({ id, type, library, revision }));
			await Operation.create([{ account: ctx.account, user: ctx.user, operation, fingerprint, result: stored, expires: new Date(Date.now() + Libraries.receiptRetention) }], { session });
		});
		return result;
	}
	static async settings(ctx, id, body, session) {
		const library = await Libraries.get(ctx, id, session);
		Support.assert(Support.access(ctx, library).manage, 'Only creator and account admins manage this library', 403);
		Support.assert(library.revision === body.base_revision, 'Library changed; refresh before saving', 409);
		if (body.deleted === true) return Libraries.trashAction(ctx, { type: 'library', id, library: id, revision: library.revision }, 'trash', session);
		Support.assert(typeof body.shared === 'boolean' && typeof body.editable === 'boolean', 'Sharing and editing must be booleans');
		Support.assert(Array.isArray(body.members) && Array.isArray(body.groups) && body.members.length <= 1000 && body.groups.length <= 1000, 'Invalid grants');
		if (body.shared || body.members.length || body.groups.length) Billing.assertTeam(ctx, 'sharing');
		const members = [...new Set(body.members.map(Support.id))];
		const groups = [...new Set(body.groups.map(Support.id))];
		Support.assert(await Member.countDocuments({ account: ctx.account, user: { $in: members } }).session(session).read('primary') === members.length, 'Member belongs to another account');
		Support.assert(await Group.countDocuments({ account: ctx.account, _id: { $in: groups } }).session(session).read('primary') === groups.length, 'Group belongs to another account');
		await Library.updateOne({ _id: library._id }, { $set: { name: Support.text(body.name), shared: body.shared, editable: body.editable, members, groups }, $inc: { revision: 1 } }, { session });
		if (body.shared) await Libraries.checkReaders(ctx, session, { ...library, shared: true, editable: body.editable, members, groups }, { previous: library });
		await Support.change(ctx.account, library._id, 'permissions', session);
		// An administrator who unshares another creator's library loses access in this transaction.
		if (!body.shared && !Support.equal(library.creator, ctx.user)) return { access_removed: { id, revision: library.revision + 1 } };
		return { library: Libraries.view(ctx, await Libraries.get(ctx, id, session)) };
	}
	static same(a, b) { return a === b || (!!a && !!b && JSON.stringify(Libraries.value(a)) === JSON.stringify(Libraries.value(b))); }
	static async upload(ctx, id, body, session) {
		const library = await Libraries.get(ctx, id, session, true);
		Support.assert(Support.access(ctx, library).edit, 'Library is read-only', 403);
		Libraries.checkAudience(library, body);
		Support.assert(Number.isInteger(body.base_revision) && body.base_revision >= 1 && body.base_revision <= library.revision, 'Invalid base revision', 409);
		Support.assert(Array.isArray(body.changes) && body.changes.length <= 10000, 'Invalid changes');
		const conflicts = [];
		const seen = new Set();
		const values = []; for (const change of body.changes) values.push(change?.value === null ? null : await Libraries.prepared(ctx, change?.value, session));
		const failures = await Libraries.failures(values);
		const servers = new Map((await Snippet.find({ account: ctx.account, id: { $in: body.changes.map(change => change.id) } }).session(session).read('primary').lean()).map(record => [record.id, record]));
		const baseAssets = [...new Set(body.changes.flatMap(change => { const ids = change.base?.content?.assets || []; Support.assert(Array.isArray(ids), 'Invalid conflict base assets', 422); return ids; }))];
		Support.assert(!baseAssets.length || (await Assets.visible(ctx, baseAssets, session)).length === baseAssets.length, 'Conflict base references an inaccessible image asset', 422);
		await Libraries.validateAssets(values.filter((value, index) => value && !failures[index]).map(value => Libraries.value(value)), ctx, session);
		let snippetIncrease = 0;
		const writes = []; const conflictRows = []; const lastPosition = library.records.reduce((maximum, entry) => Math.max(maximum, entry.position ?? -1), -1);
		for (const [index, change] of body.changes.entries()) {
			Support.assert(typeof change.id === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(change.id) && !seen.has(change.id), 'Invalid or repeated snippet ID');
			seen.add(change.id);
			const server = servers.get(change.id);
			Support.assert(!server || Support.equal(server.library, library._id), 'Snippet moved to another library; review your changes', 409);
			Support.assert(server?.state !== 'purged', 'Snippet was permanently purged; it cannot be restored', 410);
			const local = change.value === null ? null : Libraries.value(values[index], server?.content);
			if (local && failures[index]) throw failures[index];
			if (server?.state === 'active' && library.state === 'active' && Libraries.same(server, local)) continue;
			if (server?.state === 'trashed' && local === null) continue;
			if (library.state !== 'active' || server?.state === 'trashed' || (server?.revision ?? null) !== (change.base_revision ?? null)) {
				conflictRows.push({ account: ctx.account, library: library._id, user: ctx.user, snippet: change.id, local, base: change.base || null, server: server ? Libraries.entry(server) : null });
				continue;
			}
			if (!server && !local) continue;
			if (!server) snippetIncrease++;
			else if (!local) snippetIncrease--;
			if (local) {
				writes.push({ updateOne: { filter: { library: library._id, id: change.id }, update: { $set: { account: ctx.account, ...local, state: 'active', revision: (server?.revision || 0) + 1 }, ...(!server ? { $setOnInsert: { position: lastPosition + seen.size } } : {}) }, upsert: !server } });
			} else {
				const now = new Date();
				writes.push({ updateOne: { filter: { _id: server._id }, update: { $set: Libraries.trashFields(ctx.user, now), $inc: { revision: 1 } } } });
			}
		}
		if (conflictRows.length) conflicts.push(...(await Conflict.insertMany(conflictRows, { session })).map(conflict => String(conflict._id)));
		if (writes.length) {
			await Billing.assertResourceIncrease(ctx, 'snippets', snippetIncrease, session);
			await Snippet.bulkWrite(writes, { session });
		}
		const engine_bytes = Libraries.librarySize(await Libraries.validate(await Snippet.find({ library: library._id, state: 'active' }).session(session).read('primary').lean(), ctx, session));
		await Library.updateOne({ _id: library._id }, { $set: { engine_bytes }, $inc: { revision: 1 } }, { session });
		if (writes.length && library.state === 'active') {
			// Missing sizes are common after Trash. Let users reduce an already oversized snapshot.
			const previous = library.engine_bytes ?? Buffer.byteLength(JSON.stringify(await Libraries.validate(library.snippets)));
			if (engine_bytes > previous) await Libraries.checkReaders(ctx, session, library);
		}
		await Support.change(ctx.account, library._id, 'snippets', session);
		return { library: Libraries.view(ctx, await Libraries.get(ctx, id, session, true)), conflicts, conflict_snippets: conflictRows.map(row => row.snippet) };
	}
	static async batch(ctx, body, session) {
		Support.assert(['move', 'trash'].includes(body.action) && Array.isArray(body.items) && body.items.length > 0 && body.items.length <= 10000, 'Invalid bulk action');
		const source = await Libraries.get(ctx, body.source_library, session);
		Support.assert(Support.access(ctx, source).edit, 'Source library is read-only', 403);
		const destination = body.action === 'move' ? await Libraries.get(ctx, body.destination_library, session) : source;
		Support.assert(Support.access(ctx, destination).edit, 'Destination library is read-only', 403);
		if (body.action === 'move') Libraries.checkAudience(destination, body);
		Support.assert(body.action !== 'move' || !Support.equal(source._id, destination._id), 'Choose another library');
		const ids = body.items.map(item => item.id);
		Support.assert(new Set(ids).size === ids.length, 'Repeated snippet selection');
		const wanted = new Set(ids); const requested = new Map(body.items.map(item => [item.id, item]));
		const selected = source.snippets.filter(entry => wanted.has(entry.id));
		Support.assert(selected.length === ids.length, 'Selection changed; select the snippets again', 409);
		for (const record of selected) {
			const item = requested.get(record.id);
			Support.assert(item.base_revision === record.revision, 'A selected snippet changed; review the selection', 409);
			Support.assert(item.value === undefined || (body.action === 'move' && selected.length === 1), 'Edits are supported only for a single-snippet move');
		}
		if (body.action === 'trash') {
			await Snippet.updateMany({ account: ctx.account, library: source._id, id: { $in: ids }, state: 'active' }, { $set: Libraries.trashFields(ctx.user), $inc: { revision: 1 } }, { session });
			await Library.updateOne({ _id: source._id }, { $unset: { engine_bytes: 1 }, $inc: { revision: 1 } }, { session });
			await Support.change(ctx.account, source._id, 'trash', session);
		} else {
			const conflicts = { account: ctx.account, library: source._id, snippet: { $in: ids }, resolved: false };
			const hasConflicts = await Conflict.exists(conflicts).session(session).read('primary');
			if (hasConflicts) {
				for (const actor of await Libraries.directory(ctx.account, session)) {
					Support.assert(!Support.access(actor, destination).edit || Support.access(actor, source).edit, 'Resolve the selected snippets’ conflicts before moving them to a library with more editors', 409);
				}
			}
			const last = await Snippet.findOne({ library: destination._id }).sort({ position: -1 }).session(session).read('primary').lean();
			let position = (last?.position ?? -1) + 1;
			const writes = [];
			for (const record of selected) {
				const item = requested.get(record.id);
				const change = item.value === undefined ? {} : Libraries.value(await Libraries.prepared(ctx,item.value,session), record.content);
				if (item.value !== undefined) await Libraries.validate([change], ctx, session);
				writes.push({ updateOne: { filter: { _id: record._id }, update: { $set: { library: destination._id, position: position++, ...change }, $inc: { revision: 1 } }, timestamps: item.value !== undefined } });
			}
			await Snippet.bulkWrite(writes, { session });
			if (hasConflicts) await Conflict.updateMany(conflicts, { $set: { library: destination._id, moved: true } }, { session });
			const entries = await Snippet.find({ library: destination._id, state: 'active' }).session(session).read('primary').lean();
			const engine_bytes = Libraries.librarySize(await Libraries.validate(entries, ctx, session));
			for (const library of [source, destination]) {
				const size = library === destination ? { $set: { engine_bytes } } : { $unset: { engine_bytes: 1 } };
				await Library.updateOne({ _id: library._id }, { ...size, $inc: { revision: 1 } }, { session });
				const sequence = await Support.change(ctx.account, library._id, 'move', session);
				if (Support.equal(library._id, source._id)) await Change.updateOne({ account: ctx.account, sequence }, { $set: { departures: ids } }, { session });
			}
			await Libraries.checkReaders(ctx, session, destination);
		}
		const changed = body.action === 'move' ? [source, destination] : [source];
		return { libraries: await Promise.all(changed.map(async library => Libraries.view(ctx, await Libraries.get(ctx, String(library._id), session)))), moved: body.action === 'move' ? ids : [], trashed: body.action === 'trash' ? ids : [] };
	}
	static async trash(ctx, session, libraries = null) {
		const rows = [];
		const now = new Date();
		libraries ??= await Support.transactionRead(Library.find({ account: ctx.account, state: { $ne: 'purged' } }).session(session || null).lean(), session);
		const editable = libraries.filter(library => library.state === 'active' && Support.access(ctx, library).edit);
		const entries = new Map();
		for (const entry of await Support.transactionRead(Snippet.find({ account: ctx.account, library: { $in: editable.map(library => library._id) }, state: 'trashed', expires_at: { $gt: now } }).select('library id title trigger revision expires_at -_id').session(session || null).lean(), session)) { const key = String(entry.library); if (!entries.has(key)) entries.set(key, []); entries.get(key).push(entry); }
		for (const library of libraries) {
			const access = Support.access(ctx, library);
			if (!access.read) continue;
			if (library.state === 'trashed' && library.expires_at > now && access.manage) rows.push({ type: 'library', id: String(library._id), library: String(library._id), name: library.name, revision: library.revision, expires_at: library.expires_at, can_restore: true, can_purge: true });
			if (library.state !== 'active' || !access.edit) continue;
			for (const entry of entries.get(String(library._id)) || []) rows.push({ type: 'snippet', id: entry.id, library: String(library._id), name: entry.title || entry.trigger || 'Untitled snippet', library_name: library.name, revision: entry.revision, expires_at: entry.expires_at, can_restore: true, can_purge: access.manage });
		}
		return rows;
	}
	// Called in the account write transaction, after the content or grants have changed.
	static async checkReaders(ctx, session, library, grant = null) {
		const account = ctx.account;
		const rows = await Library.find({ account, state: grant ? { $ne: 'purged' } : 'active' }).select('account creator shared editable members groups state engine_bytes').session(session).read('primary').lean();
		if (!grant && rows.length <= 8) return; // Each library already fits in 1 MiB.
		const actors = !library || library.shared ? await Libraries.directory(account, session, grant?.users) : [ctx];
		// Index grants once for the whole directory. Keep stored rows unchanged.
		const index = row => row.shared ? { ...row, members: new Set(row.members.map(String)), groups: new Set(row.groups.map(String)) } : row;
		const indexed = rows.map(index);
		const previous = grant?.previous && index(grant.previous);
		const expanded = new Set();
		const measured = new Map(); const snapshots = [];
		const affected = library ? [index(library)] : indexed.filter(row => row.shared);
		for (const actor of actors) {
			let check = false;
			const before = grant?.role ? { ...actor, role: grant.role } : grant?.group ? { ...actor, groups: actor.groups.filter(id => id !== grant.group) } : actor;
			for (const row of affected) {
				const next = Support.access(actor, row);
				if (!next.read) continue;
				if (!grant) { check = true; break; }
				const prior = Support.access(before, previous || row);
				if (next.edit && !prior.edit) expanded.add(String(row._id));
				if (!prior.read && row.state === 'active') check = true;
			}
			if (!check) continue;
			const visible = indexed.filter(row => row.state === 'active' && Support.access(actor, row).read);
			Support.assert(visible.length <= 256, 'Active libraries exceed the engine limit', 409);
			if (visible.length <= 8) continue;
			snapshots.push(visible);
			for (const row of visible) measured.set(String(row._id), row);
		}
		if (expanded.size) {
			const conflict = await Conflict.exists({ account, library: { $in: [...expanded] }, resolved: false }).session(session).read('primary');
			Support.assert(!conflict, 'Resolve conflicts before giving more people edit access to this library', 409);
		}
		if (!measured.size) return;
		// Legacy and reduced libraries lack a cached size. Measure each once, even for a group grant.
		const missing = [...measured.values()].filter(row => row.engine_bytes == null);
		for (let i = 0; i < missing.length; i += 8) {
			const batch = missing.slice(i, i + 8);
			const entries = await Snippet.find({ library: { $in: batch.map(row => row._id) }, state: 'active' }).select('library trigger title content').session(session).read('primary').lean();
			const grouped = Map.groupBy(entries, entry => String(entry.library));
			const values = batch.map(row => ({ matches: (grouped.get(String(row._id)) || []).map(Libraries.yaml) }));
			const results = await Yaml.execute(values, true);
			for (const [index, result] of results.entries()) {
				Support.assert(!result.error, result.error, 422);
				batch[index].engine_bytes = Libraries.librarySize(result.matches);
			}
		}
		if (missing.length) await Library.bulkWrite(missing.map(row => ({ updateOne: { filter: { _id: row._id }, update: { $set: { engine_bytes: row.engine_bytes } } } })), { session });
		for (const visible of snapshots) {
			const total = visible.reduce((sum, row) => sum + row.engine_bytes, 0);
			Support.assert(total <= 8 * 1048576, 'Active snippets exceed the engine limit', 409);
		}
	}
	static async validateVisible(ctx, session, restoredIds = null) {
		const libraries = await Libraries.list(ctx, session);
		Support.assert(libraries.length <= 256, 'Active libraries exceed the engine limit', 409);
		const entries = libraries.flatMap(library => library.snippets);
		let matches;
		if (restoredIds) {
			const restored = new Set(restoredIds);
			const occupied = new Set(entries.filter(entry => !restored.has(entry.id) && entry.trigger).map(entry => entry.trigger));
			Support.assert(!entries.some(entry => restored.has(entry.id) && entry.trigger && occupied.has(entry.trigger)), 'Duplicate trigger', 422);
			matches = await Libraries.validate(entries.map(entry => restored.has(entry.id) ? entry : { ...entry, trigger: null }), ctx, session);
			for (const [index, entry] of entries.entries()) matches[index].trigger = Abbreviation.normalize(entry.trigger) || '';
		} else matches = await Libraries.validate(entries, ctx, session);
		let offset = 0; let total = 0;
		for (const library of libraries) { total += Libraries.librarySize(matches.slice(offset, offset + library.snippets.length)); offset += library.snippets.length; }
		Support.assert(total <= 8 * 1048576, 'Active snippets exceed the engine limit', 409);
	}
	static async directory(account, session, users) {
		const members = await Member.find({ account, ...(users && { user: { $in: users } }) }).select('user role').session(session).read('primary').lean();
		const actors = new Map(members.map(member => [String(member.user), { account: String(account), user: String(member.user), role: member.role, groups: [] }]));
		const groups = await Group.find({ account, ...(users && { users: { $in: users } }) }).select('users').session(session).read('primary').lean();
		for (const group of groups) for (const user of group.users) actors.get(String(user))?.groups.push(String(group._id));
		return [...actors.values()];
	}
	// entry: one snippet, several snippets of this library, or null for the whole library. One change per call keeps tombstones retryable.
	static async purge(library, entry, session, directory = null) {
		const entries = entry ? [].concat(entry) : null;
		const purge_sequence = await Support.change(library.account, library._id, 'purge', session);
		const ids = entries ? entries.map(row => row.id) : (await Snippet.find({ library: library._id }).select('id').session(session).read('primary').lean()).map(row => row.id);
		const filter = entries ? { library: library._id, id: { $in: ids } } : { library: library._id };
		await PersonalAbbreviation.deleteMany({ account: library.account, snippet: { $in: ids } }).session(session);
		await Snippet.updateMany(filter, { $set: { state: 'purged', purge_sequence }, $inc: { revision: 1 }, $unset: { title: 1, trigger: 1, content: 1, position: 1, trashed_by: 1, trashed_at: 1, expires_at: 1 } }, { session });
		await Conflict.deleteMany({ account: library.account, library: library._id, ...(entries ? { snippet: { $in: ids } } : {}) }, { session });
		if (!entries) {
			const actors = directory || await Libraries.directory(library.account, session);
			const readers = actors.filter(actor => Support.access(actor, library).read).map(actor => actor.user);
			await Library.updateOne({ _id: library._id }, { $set: { state: 'purged', purge_sequence, purge_readers: readers }, $unset: { name: 1, members: 1, groups: 1, shared: 1, editable: 1, creator: 1, trashed_at: 1, trashed_by: 1, expires_at: 1 } }, { session });
		}
		await Library.updateOne({ _id: library._id }, { $inc: { revision: 1 } }, { session });
	}
	static trashTarget(target) {
		Support.assert(['library', 'snippet'].includes(target?.type), 'Invalid Trash action');
		Support.assert(target.type !== 'library' || target.id === target.library, 'Library Trash target IDs must match');
		return target.library;
	}
	static async trashAction(ctx, target, action, session, replacement = undefined) {
		Support.assert(['trash', 'restore', 'purge'].includes(action), 'Invalid Trash action');
		const id = Libraries.trashTarget(target);
		// Purging needs neither the personalized account-wide view nor the snippets.
		const library = action === 'purge' ? await Libraries.raw(ctx, id, session) : await Libraries.get(ctx, id, session, true);
		const access = Support.access(ctx, library);
		Support.assert((target.type === 'library' || action === 'purge') ? access.manage : access.edit, 'Not permitted to change this Trash item', 403);
		const record = target.type === 'library' ? library : await Snippet.findOne({ library: library._id, id: target.id }).session(session).read('primary').lean();
		Support.assert(record && record.state !== 'purged', 'Item permanently removed', 410);
		Support.assert(record.revision === target.revision, 'Item changed; review Trash again', 409);
		Support.assert(action === 'trash' ? record.state === 'active' : record.state === 'trashed', 'Item is no longer in the expected state', 409);
		let chosen = {};
		if (action === 'restore') {
			Support.assert(record.expires_at > new Date(), 'Trash retention expired', 410);
			Support.assert(target.type === 'library' || library.state === 'active', 'Restore the library first', 409);
			await Billing.assertResourceIncrease(ctx, target.type === 'library' ? 'libraries' : 'snippets', 1, session);
			if (target.type === 'library') await Billing.assertResourceIncrease(ctx, 'snippets', library.snippets.length, session);
			if (replacement !== undefined) {
				chosen = Libraries.value(await Libraries.prepared(ctx, replacement, session), record.content);
				await Libraries.validate([chosen], ctx, session);
			}
		}
		if (action === 'purge') await Libraries.purge(library, target.type === 'snippet' ? record : null, session);
		else {
			const model = target.type === 'library' ? Library : Snippet;
			const now = new Date();
			await model.updateOne({ _id: record._id }, { $set: { ...chosen, state: action === 'trash' ? 'trashed' : 'active', ...(action === 'trash' ? { trashed_at: now, expires_at: new Date(+now + Libraries.retention), trashed_by: ctx.user } : {}) }, ...(action === 'restore' ? { $unset: { trashed_at: 1, expires_at: 1, trashed_by: 1 } } : {}), $inc: { revision: 1 } }, { session });
			if (target.type === 'snippet') await Library.updateOne({ _id: library._id }, { $unset: { engine_bytes: 1 }, $inc: { revision: 1 } }, { session });
			if (action === 'restore') await Libraries.validateVisible(ctx, session, target.type === 'library' ? library.snippets.map(entry => entry.id) : [record.id]);
			if (action === 'restore' && library.shared) await Libraries.checkReaders(ctx, session, library);
			await Support.change(ctx.account, library._id, action, session);
		}
		const current = await Library.findById(library._id).session(session).read('primary').lean();
		return { ...(current.state === 'purged' ? { purged: [String(library._id)] } : { library: Libraries.view(ctx, await Libraries.hydrate(current, session)) }), affected: [target] };
	}
	// Validates the whole selection against one snapshot, then purges once per library instead of once per target.
	static async empty(ctx, targets, session) {
		Support.assert(Array.isArray(targets) && targets.length <= 10000, 'Invalid Trash selection');
		const libraryIds = [...new Set(targets.map(target => Support.id(Libraries.trashTarget(target))))];
		const libraries = new Map((await Library.find({ _id: { $in: libraryIds }, account: ctx.account }).session(session).read('primary').lean()).map(library => [String(library._id), library]));
		const records = new Map((await Snippet.find({ account: ctx.account, library: { $in: libraryIds }, id: { $in: targets.filter(target => target.type === 'snippet').map(target => String(target.id)) } }).session(session).read('primary').lean()).map(row => [row.library + ':' + row.id, row]));
		const batches = new Map(); const seen = new Set();
		for (const target of targets) {
			const library = libraries.get(target.library);
			Support.assert(library && Support.access(ctx, library).read, 'Library not found', 404);
			Support.assert(Support.access(ctx, library).manage, 'Not permitted to change this Trash item', 403);
			const record = target.type === 'library' ? library : records.get(target.library + ':' + target.id);
			Support.assert(record && record.state !== 'purged', 'Item permanently removed', 410);
			Support.assert(record.revision === target.revision, 'Item changed; review Trash again', 409);
			Support.assert(record.state === 'trashed' && !seen.has(String(record._id)), 'Item is no longer in the expected state', 409);
			seen.add(String(record._id));
			if (!batches.has(target.library)) batches.set(target.library, { library, whole: false, snippets: [] });
			if (target.type === 'library') batches.get(target.library).whole = true; else batches.get(target.library).snippets.push(record);
		}
		for (const batch of batches.values()) Support.assert(!batch.whole || !batch.snippets.length, 'Item changed; review Trash again', 409);
		const directory = [...batches.values()].some(batch => batch.whole) ? await Libraries.directory(ctx.account, session) : null;
		for (const batch of batches.values()) await Libraries.purge(batch.library, batch.whole ? null : batch.snippets, session, directory);
		return { affected: targets };
	}
	static assetReferences(values) {
		const referenced = new Set(); const collect = value => { if (!value || typeof value !== 'object') return; if (value.type === 'rich_text' && Array.isArray(value.assets)) for (const id of value.assets) referenced.add(id); for (const item of Object.values(value)) collect(item); };
		collect(values); return [...referenced];
	}
	static async cleanupAssets(account, session, filter) {
		const snippets = await Snippet.find({ account, state: { $ne: 'purged' } }).select('content.type content.assets -_id').session(session).read('primary').lean();
		const conflicts = await Conflict.find({ account, resolved: false }).select('local.type local.assets local.content.type local.content.assets base.type base.assets base.content.type base.content.assets server.type server.assets server.content.type server.content.assets -_id').session(session).read('primary').lean();
		await SnippetAsset.deleteMany({ account, $and: [filter, { id: { $nin: Libraries.assetReferences([snippets, conflicts]) } }] }, { session });
	}
	// Chunks keep each transaction short; every chunk commits its own tombstones, so a retry resumes where it stopped.
	static purgeChunk = { libraries: 20, snippets: 200 };
	static async purgeExpired(account, summary) {
		for (const kind of ['libraries', 'snippets']) {
			const limit = Libraries.purgeChunk[kind]; let after = null;
			do {
				const step = await mongoose.connection.transaction(async session => {
					const locked = await Account.updateOne({ _id: account, ...AccountAccess.available }, { $inc: { sequence: 1 } }, { session });
					if (!locked.matchedCount) return { count: 0, last: null };
					const filter = { account, state: 'trashed', expires_at: { $lte: new Date() }, ...(after ? { _id: { $gt: after } } : {}) };
					const entries = await (kind === 'libraries' ? Library : Snippet).find(filter).sort({ _id: 1 }).limit(limit).session(session).read('primary').lean();
					let count = 0;
					if (kind === 'libraries') {
						const directory = entries.length ? await Libraries.directory(account, session) : null;
						for (const library of entries) { await Libraries.purge(library, null, session, directory); count++; }
					} else {
						const parents = new Map((await Library.find({ _id: { $in: entries.map(entry => entry.library) } }).session(session).read('primary').lean()).map(library => [String(library._id), library]));
						const groups = new Map();
						for (const entry of entries) { const key = String(entry.library); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(entry); }
						for (const [key, rows] of groups) if (parents.has(key) && parents.get(key).state !== 'purged') { await Libraries.purge(parents.get(key), rows, session); count += rows.length; }
					}
					return { count, last: entries.length === limit ? entries.at(-1)._id : null };
				});
				summary[kind] += step.count; after = step.last;
			} while (after);
		}
	}
	// Only accounts with unreferenced stale images need the full reference scan, and a failure must not undo purging.
	static async sweepAssets(account, now) {
		const stale = { updatedAt: { $lte: new Date(+now - Libraries.retention) } };
		const old = (await SnippetAsset.find({ account, ...stale }).select('id').lean()).map(row => row.id);
		if (!old.length) return;
		const used = new Set(await Snippet.distinct('content.assets', { account, state: { $ne: 'purged' }, 'content.assets': { $in: old } }));
		const unused = old.filter(id => !used.has(id));
		if (!unused.length) return;
		await mongoose.connection.transaction(async session => {
			const locked = await Account.updateOne({ _id: account, ...AccountAccess.available }, { $inc: { sequence: 1 } }, { session });
			if (locked.matchedCount) await Libraries.cleanupAssets(account, session, { ...stale, id: { $in: unused } });
		});
	}
	static async cleanup() {
		const summary = { libraries: 0, snippets: 0, failed: 0 };
		const now = new Date();
		const expired = { state: 'trashed', expires_at: { $lte: now } };
		const [libraries, snippets, assets] = await Promise.all([Library.distinct('account', expired), Snippet.distinct('account', expired), SnippetAsset.distinct('account', { updatedAt: { $lte: new Date(+now - Libraries.retention) } })]);
		const trashAccounts = new Set([...libraries, ...snippets].map(String));
		const imageAccounts = new Set(assets.map(String));
		const accounts = new Set([...trashAccounts, ...imageAccounts]);
		for (const account of await Account.find({ ...AccountAccess.available, _id: { $in: [...accounts] } }).select('_id').lean()) {
			let failed = false;
			for (const [name, candidates, task] of [['Trash', trashAccounts, () => Libraries.purgeExpired(account._id, summary)], ['Image', imageAccounts, () => Libraries.sweepAssets(account._id, now)]]) {
				if (!candidates.has(String(account._id))) continue;
				try { await task(); } catch (error) { console.error(name + ' cleanup failed for account ' + account._id + ': ' + error.message); failed = true; }
			}
			if (failed) summary.failed++;
		}
		return summary;
	}
	static async download(requested, since, personal = false, web = false) {
		Support.assert(Number.isSafeInteger(since) && since >= 0, 'Invalid cursor');
		let result;
		await mongoose.connection.transaction(async session => {
			const ctx = await Support.context(requested.user, requested.account, session);
			const account = await Account.findById(ctx.account).session(session).read('primary').lean();
			const resync = since > 0 && (account.sync_history_version !== 1 || since < Math.max(account.sync_floor || 0, account.sequence - Support.changeHistory) || since > account.sequence);
			const cursor = resync ? 0 : since;
			const changes = cursor === 0 ? [] : await Change.find({ account: ctx.account, sequence: { $gt: cursor, $lte: account.sequence } }).session(session).read('primary').lean();
			const all = await Library.find({ account: ctx.account, state: { $ne: 'purged' } }).session(session).read('primary').lean();
			const visible = all.filter(library => Support.access(ctx, library).read);
			const changed = new Set(changes.map(change => String(change.library)));
			const permissions = changes.some(change => change.kind === 'membership');
			const selected = visible.filter(library => cursor === 0 || permissions || changed.has(String(library._id)));
			const records = !selected.length ? [] : await Snippet.find({ library: { $in: selected.map(library => library._id) }, state: { $ne: 'purged' } }).sort({ position: 1, id: 1 }).session(session).read('primary').lean();
			const grouped = Map.groupBy(records, record => String(record.library));
			const libraries = await Promise.all(selected.map(async library => Libraries.view(ctx, await Libraries.hydrate(library, session, grouped.get(String(library._id)) || []))));
			const conflictQuery = Conflict.find({ account: ctx.account, resolved: false, library: { $in: visible.filter(library => Support.access(ctx, library).edit).map(library => library._id) } }).lean();
			if (web) conflictQuery.select('_id library');
			const conflicts = await Support.transactionRead(conflictQuery, session);
			result = { ...(personal ? { personal_abbreviations: await Libraries.personalState(ctx, session, visible), capabilities: { personal_abbreviations: 1 } } : {}), protocol: 6, resync, cursor: account.sequence, accessible: visible.map(library => String(library._id)), libraries, conflicts };
			if (web) return;
			const purges = cursor === 0 ? {} : { purge_sequence: { $gt: cursor, $lte: account.sequence } };
			// Every purge writes a change, so an incremental sync without changes has no tombstones to send.
			const quiet = cursor > 0 && !changes.length;
			const tombstones = quiet ? [] : await Snippet.find({ account: ctx.account, library: { $in: visible.map(row => row._id) }, state: 'purged', ...purges }).select('library id revision state').session(session).read('primary').lean();
			const purged = quiet ? [] : (await Library.find({ account: ctx.account, state: 'purged', purge_readers: ctx.user, ...purges }).select('_id').session(session).read('primary').lean()).map(row => String(row._id));
			const visibleIds = new Set(visible.map(library => String(library._id)));
			const candidates = changes.filter(change => visibleIds.has(String(change.library))).flatMap(change => (change.departures || []).map(id => ({ library: String(change.library), id })));
			const locations = new Map(candidates.length ? (await Snippet.find({ account: ctx.account, id: { $in: [...new Set(candidates.map(item => item.id))] } }).select('id library').session(session).read('primary').lean()).map(record => [record.id, String(record.library)]) : []);
			const departures = [...new Map(candidates.filter(item => locations.has(item.id) && locations.get(item.id) !== item.library).map(item => [item.library + ':' + item.id, item])).values()];
			const references = new Map();
			for (const record of records) for (const id of record.content?.assets || []) {
				if (!references.has(id)) references.set(id, new Set());
				references.get(id).add(String(record.library));
			}
			const assetIds = [...new Set([...references.keys(), ...conflicts.flatMap(conflict => [conflict.local, conflict.base, conflict.server].flatMap(value => value?.content?.type === 'rich_text' ? value.content.assets : []))])];
			const assets = assetIds.length ? (await SnippetAsset.find({ account: ctx.account, id: { $in: assetIds } }).select(Assets.metadataFields + ' ' + Assets.ownerField(ctx.user)).session(session).read('primary').lean()).map(asset => {
				const metadata = Assets.metadata(asset, Assets.ownedSources(ctx, asset));
				const bindings = [...(references.get(asset.id) || [])].map(id => [id, Assets.ownedSources(ctx, asset, id)]).filter(([, sources]) => sources.length);
				if (bindings.length) metadata.library_source_urls = Object.fromEntries(bindings);
				return metadata;
			}) : [];
			Object.assign(result, { departures, purged, assets, tombstones, trash: await Libraries.trash(ctx, session, all) });
		}, { readConcern: { level: 'snapshot' } });
		return result;
	}
	static async resolve(ctx, id, body, session) {
		const conflict = await Conflict.findOne({ _id: Support.id(id), account: ctx.account, resolved: false }).session(session).read('primary').lean();
		Support.assert(conflict, 'Conflict no longer exists', 404);
		const library = await Libraries.get(ctx, String(conflict.library), session, true);
		Support.assert(Support.access(ctx, library).edit, 'Library is read-only', 403);
		// Legacy v2 decisions carry only a revision. A move can reuse the same revision in another library.
		const moved = conflict.moved || (conflict.server?.library && !Support.equal(conflict.server.library, library._id));
		Support.assert((body.base_library === String(library._id) || (body.base_library === undefined && !moved)) && body.base_revision === library.revision, 'Library changed; review latest version', 409);
		Support.assert(['local', 'server', 'merged'].includes(body.choice), 'Choose a resolution');
		let result = { library: Libraries.view(ctx, library) };
		if (body.choice !== 'server') {
			Support.assert(library.state === 'active', 'Restore the library before resolving this edit', 409);
			const current = await Snippet.findOne({ library: library._id, id: conflict.snippet }).session(session).read('primary').lean();
			Support.assert(current?.state !== 'purged', 'Snippet permanently removed', 410);
			const value = body.choice === 'local' ? (body[Libraries.conflictValue] ?? conflict.local) : body.value;
			if (current?.state === 'trashed' && value) {
				const restored = await Libraries.trashAction(ctx, { type: 'snippet', id: current.id, library: String(library._id), revision: current.revision }, 'restore', session, value);
				const [updated] = await Libraries.personalize(ctx, [restored.library], session);
				result = { library: updated, conflicts: [] };
			} else result = await Libraries.upload(ctx, String(library._id), { base_revision: library.revision, changes: [{ id: conflict.snippet, base_revision: current?.revision ?? null, value }] }, session);
		}
		// Resolved conflicts keep no content: drop the row once the response no longer needs it.
		await Conflict.deleteOne({ _id: conflict._id }, { session });
		return { ...result, resolved: id };
	}
}

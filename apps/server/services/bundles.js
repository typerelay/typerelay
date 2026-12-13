import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import { strFromU8, strToU8, Unzip, unzipSync, zip } from 'fflate';
import { Libraries } from './libraries.js';
import { Assets } from './assets.js';
import { Support, Yaml } from './support.js';
import { SnippetAsset } from '../model/index.js';

export class Bundles {
	static async export(ctx, id) {
		const library = await Libraries.get(ctx, id);
		const manifest = await Yaml.export(library.snippets.map(snippet => Libraries.exportEntry(snippet, true)));
		const ids = [...new Set(library.snippets.flatMap(snippet => snippet.content?.assets || []))]; const assetMetadata = {}; const files = { 'snippets.yml': strToU8(manifest.yaml) };
		Support.assert(ids.length <= 998, 'Bundle has too many images; export smaller libraries', 413);
		let total = files['snippets.yml'].length;
		if (ids.length) {
			Support.assert((await Assets.visible(ctx, ids)).length === ids.length, 'Asset not found', 404);
			const cursor = SnippetAsset.find({ account: ctx.account, id: { $in: ids } }).select(Assets.metadataFields + ' data ' + Assets.sourceField(ctx.user, id)).lean().cursor({ batchSize: 16 });
			let found = 0;
			try { for await (const asset of cursor) { const data = Buffer.isBuffer(asset.data) ? asset.data : Buffer.from(asset.data?.buffer || asset.data || []); total += data.length; Support.assert(total <= 24 * 1048576, 'Expanded bundle is too large; export a smaller library', 413); files[`assets/${asset.id}`] = [data, { level: 0 }]; assetMetadata[asset.id] = Assets.metadata({ ...asset, size: data.length }, Assets.ownedSources(ctx, asset, id)); found++; } }
			finally { await cursor.close(); }
			Support.assert(found === ids.length, 'Asset not found', 404);
		}
		files['bundle.json'] = strToU8(JSON.stringify({ version: 1, name: library.name, assets: ids, asset_metadata: assetMetadata, source_scope: 'library' }));
		const bytes = Buffer.from(await promisify(zip)(files, { level: 6 }));
		Support.assert(bytes.length <= 16 * 1048576, 'Bundle exceeds 16 MiB; export a smaller library', 413);
		let expanded = 0;
		unzipSync(bytes, { filter: entry => { expanded += Math.max(entry.size, entry.originalSize); return false; } });
		Support.assert(expanded <= 24 * 1048576, 'Expanded bundle is too large; export a smaller library', 413);
		return { name: `${library.name.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-|-$/g, '') || 'snippets'}.typerelay.zip`, bytes };
	}
	static async import(ctx, operation, input, { apiScope, authorize } = {}) {
		Support.assert(Buffer.isBuffer(input) && input.length > 0 && input.length <= 16 * 1048576, 'Choose a TypeRelay bundle up to 16 MiB', 400);
		let bundle;
		return Libraries.mutate(ctx, operation, { bundle: Support.hash(input) }, async (actor, session) => {
			Support.assert(bundle, 'Operation receipt expired; retry the import', 409);
			for (const { asset, sources } of bundle.assets.values()) await Assets.save(actor, asset, sources, session);
			const library = await Libraries.create(actor, bundle, session);
			for (const { asset, proven } of bundle.assets.values()) if (proven.length) await Assets.addSources(actor, asset.id, proven, session, library._id);
			return { library, ...(apiScope && { api_scope: apiScope }) };
		}, { authorize, prepare: async (actor, budget) => {
			bundle = await Bundles.parse(input);
			let total = [...bundle.assets.values()].reduce((sum, { asset }) => sum + asset.size, 0);
			budget.put = async (_actor, bytes, source) => {
				const asset = await Assets.normalize(bytes);
				const previous = bundle.assets.get(asset.id);
				if (!previous) total += asset.size;
				Support.assert(total <= 24 * 1048576, 'Expanded bundle is too large', 413);
				const urls = source ? [source] : [];
				const sources = [...new Set([...(previous?.sources || []), ...urls])].slice(0, Assets.maxSources);
				const proven = [...new Set([...(previous?.proven || []), ...urls])].slice(0, Assets.maxSources);
				bundle.assets.set(asset.id, { asset, sources, proven });
				return asset;
			};
			await Libraries.stage(actor, bundle, budget);
			const references = new Set(bundle.snippets.flatMap(entry => Libraries.value(entry[Libraries.preparedEntry] || entry).content.assets || []));
			Support.assert([...references].every(id => bundle.assets.has(id)), 'Bundle is missing a referenced image', 422);
			for (const id of bundle.assets.keys()) if (!references.has(id)) bundle.assets.delete(id);
		} });
	}
	static async parse(input) {
		Support.assert(Buffer.isBuffer(input) && input.length > 0 && input.length <= 16 * 1048576, 'Choose a TypeRelay bundle up to 16 MiB', 400);
		let files;
		try {
			let total = 0; const entries = new Map();
			unzipSync(input, { filter: entry => { total += Math.max(entry.size, entry.originalSize); Support.assert(!entries.has(entry.name), 'Duplicate bundle entry', 422); entries.set(entry.name, entry); Support.assert(entries.size <= 1000 && Number.isSafeInteger(total) && total <= 24 * 1048576, 'Expanded bundle is too large', 413); return false; } });
			// Native inflation enforces actual output size, even when ZIP headers lie.
			class BoundedInflate {
				static compression = 8;
				constructor(name) { this.entry = entries.get(name); this.chunks = []; this.size = 0; }
				push(chunk, final) {
					this.size += chunk.length;
					Support.assert(this.size <= this.entry.size, 'Invalid compressed bundle size', 422);
					this.chunks.push(chunk);
					if (final) inflateRaw(Buffer.concat(this.chunks), { maxOutputLength: Math.max(1, this.entry.originalSize) }, (error, bytes) => this.ondata(error, bytes, true));
				}
			}
			files = await new Promise((resolve, reject) => {
				const result = Object.create(null); const seen = new Set(); let pending = 0; let parsed = false;
				const complete = () => { if (parsed && !pending) resolve(result); };
				const archive = new Unzip(file => {
					const entry = entries.get(file.name);
					Support.assert(entry && !seen.has(file.name) && entry.compression === file.compression, 'Invalid bundle entry', 422);
					seen.add(file.name); pending++;
					const chunks = []; let size = 0;
					file.ondata = (error, bytes, final) => {
						if (error) { reject(error); return; }
						size += bytes.length;
						if (size > entry.originalSize || (final && size !== entry.originalSize)) { reject(new Error('Invalid expanded bundle size')); return; }
						chunks.push(bytes);
						if (final) { result[file.name] = Buffer.concat(chunks); pending--; complete(); }
					};
					file.start();
				});
				archive.register(BoundedInflate);
				archive.push(input, true);
				Support.assert(seen.size === entries.size, 'Missing bundle entry', 422);
				parsed = true; complete();
			});
		} catch (error) { if (error.status) throw error; Support.assert(false, 'Invalid TypeRelay bundle', 422); }
		Support.assert(Object.keys(files).length <= 1000 && Object.values(files).reduce((total, value) => total + value.length, 0) <= 24 * 1048576, 'Expanded bundle is too large', 413);
		Support.assert(files['bundle.json'] && files['snippets.yml'], 'Bundle requires bundle.json and snippets.yml', 422);
		let metadata; try { metadata = JSON.parse(strFromU8(files['bundle.json'])); } catch { Support.assert(false, 'Invalid bundle metadata', 422); }
		Support.assert(metadata?.version === 1 && typeof metadata.name === 'string' && Array.isArray(metadata.assets) && metadata.assets.length <= 998 && new Set(metadata.assets).size === metadata.assets.length, 'Unsupported bundle metadata', 422);
		const parsed = await Yaml.run(strFromU8(files['snippets.yml']));
		const assets = new Map();
		for (const id of metadata.assets) {
			Support.assert(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && files[`assets/${id}`], 'Bundle image is missing', 422);
			let saved = metadata.asset_metadata?.[id];
			if (!saved && files[`metadata/${id}.json`]) { try { saved = JSON.parse(strFromU8(files[`metadata/${id}.json`])); } catch { Support.assert(false, 'Invalid image metadata', 422); } }
			const sources = (Array.isArray(saved?.source_urls) ? saved.source_urls : []).filter(source => typeof source === 'string' && source.length <= 2048 && /^https?:\/\//i.test(source) && URL.canParse(source)).slice(-Assets.maxSources);
			assets.set(id, { asset: await Assets.accepted(files[`assets/${id}`], id), sources, proven: metadata.source_scope === 'library' ? sources : [] });
		}
		return { name: metadata.name, snippets: parsed.matches, assets };
	}
}

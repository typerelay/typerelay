#!/usr/bin/env node
// Maintainer release entry point. Reuses the Helpmonks hardware signer; never publishes.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NativeTools } from '../apps/desktop/scripts/stage-native-tools.mjs';
import { LocalMacBuild } from '../apps/desktop/scripts/build-macos-local.mjs';
import { DesktopVersion } from './desktop-version.mjs';

export class SigningBridge {
	constructor(socketPath, roots, sign) { this.path = socketPath; this.roots = roots; this.sign = sign; this.queue = Promise.resolve(); this.signed = new Set(); this.connections = new Set(); }
	async validate(file) {
		if (!['.exe', '.dll'].includes(path.extname(file).toLowerCase())) throw new Error('Only Windows PE artifacts may be signed');
		const resolved = await fs.realpath(file);
		const roots = await Promise.all(this.roots.map(root => fs.realpath(root)));
		if (!roots.some(root => { const relative = path.relative(root, resolved); return relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative); })) throw new Error('Signing path is outside this build');
		const handle = await fs.open(resolved, 'r');
		try { const magic = Buffer.alloc(2); await handle.read(magic, 0, 2, 0); if (magic.toString() !== 'MZ') throw new Error('Not a Windows PE file'); } finally { await handle.close(); }
		return resolved;
	}
	async start() {
		this.server = net.createServer(socket => {
			this.connections.add(socket); socket.on('close', () => this.connections.delete(socket));
			let input = ''; let handled = false;
			socket.setTimeout(300000, () => socket.destroy());
			socket.on('error', () => {});
			socket.on('data', chunk => {
				if (handled) return;
				input += chunk.toString();
				if (input.length > 16384) { socket.destroy(); return; }
				if (!input.includes('\n')) return;
				handled = true;
				this.queue = this.queue.catch(() => {}).then(async () => {
					try { const request = JSON.parse(input.trim()); const file = await this.validate(request.file); await this.sign(file); this.signed.add(file); socket.end(JSON.stringify({ ok: true }) + '\n'); }
					catch(error) { console.error(`Windows signing bridge failed: ${error.message}`);socket.end(JSON.stringify({ error: 'Signing or verification failed; see the private release terminal' }) + '\n'); }
				});
			});
		});
		await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.path, resolve); });
		await fs.chmod(this.path, 0o600);
	}
	async close() { await this.queue.catch(() => {}); for (const socket of this.connections) socket.destroy(); if (this.server) await new Promise(resolve => this.server.close(resolve)); }
	static request(socketPath, file, base = process.cwd()) {
		file = path.resolve(base, file);
		return new Promise((resolve, reject) => {
			const socket = net.createConnection(socketPath); let output = '';
			socket.setTimeout(300000, () => socket.destroy(new Error('Signing request timed out')));
			socket.on('connect', () => socket.write(JSON.stringify({ file }) + '\n'));
			socket.on('data', chunk => { output += chunk; if (output.length > 4096) socket.destroy(new Error('Invalid signing response')); });
			socket.on('error', reject);
			socket.on('end', () => { try { const result = JSON.parse(output); if (!result.ok) throw new Error(result.error || 'Signing failed'); resolve(); } catch (error) { reject(error); } });
		});
	}
	static async requestTauri(socketPath, base, file) {
		const absolute=path.resolve(base,file);
		if (path.extname(absolute)) return SigningBridge.request(socketPath,absolute);
		const stat=await fs.lstat(absolute);const resolved=await fs.realpath(absolute);const temporary=await fs.realpath('/tmp');
		if (!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size<2||stat.size>64*1024*1024||path.dirname(resolved)!==temporary||!/^makensis[A-Za-z0-9]+$/.test(path.basename(resolved))||(process.getuid&&stat.uid!==process.getuid())) throw new Error('Invalid NSIS uninstaller signing path');
		const staged=path.join(path.dirname(socketPath),`nsis-uninstaller-${process.pid}-${Date.now()}.exe`);
		try {
			await fs.copyFile(resolved,staged);await fs.chmod(staged,0o600);await SigningBridge.request(socketPath,staged);
			const bytes=await fs.readFile(staged);const handle=await fs.open(absolute,'r+');
			try {const current=await handle.stat();if(current.dev!==stat.dev||current.ino!==stat.ino||current.nlink!==1)throw new Error('NSIS uninstaller changed during signing');await handle.truncate(0);await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
		} finally {await fs.rm(staged,{force:true});}
	}
}

export class PanelRelease {
	static root = fileURLToPath(new URL('../', import.meta.url));
	static script = fileURLToPath(import.meta.url);
	static options(args, platform = process.platform, architecture = process.arch) {
		const mode = args.shift(); if (!['windows', 'macos', 'linux'].includes(mode)) throw new Error('Usage: node scripts/release-panel.mjs windows|macos|linux [--dry-run] [--target TARGET] [--report FILE] [--appimage] [--resume ABSOLUTE_RUN_DIRECTORY]');
		const targetExplicit = args.includes('--target'); let target = mode === 'windows' ? 'x86_64-pc-windows-msvc' : mode === 'linux' ? 'x86_64-unknown-linux-gnu' : architecture === 'x64' && platform === 'darwin' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin'; let dry = false; let report; let resume; let appimageOnly = false;
		while (args.length) { const arg = args.shift(); if (arg === '--dry-run') dry = true; else if (arg === '--appimage') appimageOnly = true; else if (arg === '--target') target = args.shift(); else if (arg === '--report') report = args.shift(); else if (arg === '--resume') { resume = args.shift(); if (!resume) throw new Error('--resume requires an absolute run directory'); } else throw new Error('Unsupported option ' + arg + '; publication is handled by the shared release tool'); }
		if (appimageOnly && mode !== 'linux') throw new Error('--appimage is only supported for Linux');
		const supported = mode === 'windows' ? ['x86_64-pc-windows-msvc'] : mode === 'linux' ? ['x86_64-unknown-linux-gnu'] : ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'universal-apple-darwin'];
		if (!supported.includes(target)) throw new Error('Unsupported target');
		const expectedPlatform = mode === 'macos' ? 'darwin' : 'linux';
		if (!dry && platform !== expectedPlatform) throw new Error(mode === 'windows' ? 'Run Windows signing on Omarchy' : mode === 'linux' ? 'Run Linux packaging in the configured Linux release machine' : 'Run macOS signing on the Mac');
		if (report && !path.isAbsolute(report)) throw new Error('--report must be an absolute path');
		if (resume && (mode !== 'macos' || !path.isAbsolute(resume))) throw new Error('--resume requires macos and an absolute run directory');
		return { mode, target, dry, report: report && path.normalize(report), appimageOnly, resume, targetExplicit };
	}
	static buildEnvironment(environment) {
		const result = { ...environment };
		for (const key of Object.keys(result)) if (key === 'WINDOWS_SIGNING_PIN' || key.startsWith('BUNNY_STORAGE_PASSWORD') || key.startsWith('APPLE_') || ['APPIMAGE', 'APPDIR', 'TARGET_APPIMAGE'].includes(key)) delete result[key]; // a parent AppImage's TARGET_APPIMAGE makes linuxdeploy run that AppImage instead
		if (result.TAURI_SIGNING_PRIVATE_KEY) delete result.TAURI_SIGNING_PRIVATE_KEY_PATH;
		return result;
	}
	static appleEnvironment(environment) {
		const result = PanelRelease.buildEnvironment(environment);
		for (const key of ['APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_API_ISSUER', 'APPLE_API_KEY', 'APPLE_API_KEY_PATH', 'APPLE_SIGNING_IDENTITY']) if (environment[key]) result[key] = environment[key];
		result.APPLE_PASSWORD = environment.APPLE_PASSWORD || environment.APPLE_APP_SPECIFIC_PASSWORD;
		// electron-builder names the key path APPLE_API_KEY; Tauri uses APPLE_API_KEY_PATH.
		if (!result.APPLE_API_KEY_PATH && environment.APPLE_API_KEY_ID && environment.APPLE_API_KEY) { result.APPLE_API_KEY_PATH = environment.APPLE_API_KEY; result.APPLE_API_KEY = environment.APPLE_API_KEY_ID; }
		if (!(result.APPLE_ID && result.APPLE_PASSWORD && result.APPLE_TEAM_ID) && !(result.APPLE_API_ISSUER && result.APPLE_API_KEY && result.APPLE_API_KEY_PATH)) throw new Error('Apple notarization credentials are missing');
		return result;
	}
	static async run(command, args, { cwd = PanelRelease.root, environment = process.env, capture = false, timeoutMs = 0 } = {}) {
		return new Promise((resolve, reject) => {
			const child = spawn(command, args, { cwd, env: environment, detached: timeoutMs > 0 && process.platform !== 'win32', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' }); let output = ''; let timedOut = false;
			const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {} }, timeoutMs) : undefined;
			if (capture) { child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', () => {}); }
			child.on('error', error => { clearTimeout(timer); reject(error); }); child.on('close', code => { clearTimeout(timer); if (timedOut) reject(new Error(command + ' timed out after ' + timeoutMs / 1000 + ' seconds')); else if (code === 0) resolve(output.trim()); else reject(new Error(command + ' failed with exit code ' + code)); });
		});
	}
	static notaryArguments(environment) {
		const apple = PanelRelease.appleEnvironment(environment);
		return apple.APPLE_ID && apple.APPLE_PASSWORD && apple.APPLE_TEAM_ID ? ['--apple-id', apple.APPLE_ID, '--password', apple.APPLE_PASSWORD, '--team-id', apple.APPLE_TEAM_ID] : ['--key', apple.APPLE_API_KEY_PATH, '--key-id', apple.APPLE_API_KEY, '--issuer', apple.APPLE_API_ISSUER];
	}
	static async lockRun(directory) {
		const file = path.join(directory, 'release.lock');
		try { const handle = await fs.open(file, 'wx', 0o600); await handle.writeFile(String(process.pid)); await handle.close(); return file; }
		catch (error) { if (error.code !== 'EEXIST') throw error; }
		// Serialize stale-lock recovery so simultaneous resumes cannot remove a newly acquired lock.
		const recovery = file + '.recovery';
		try { await fs.mkdir(recovery); } catch (error) { if (error.code === 'EEXIST') throw new Error('Another release is recovering this run lock: ' + file); throw error; }
		try {
			const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
			if (stat) {
				if (!stat.isFile()) throw new Error('Unexpected release lock file: ' + file);
				const owner = Number(await fs.readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return NaN; }));
				if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Release lock has no valid owner; inspect ' + file);
				try { process.kill(owner, 0); throw new Error('Release run is active in process ' + owner); } catch (error) { if (error.code !== 'ESRCH') throw error; }
				await fs.unlink(file);
			}
			const handle = await fs.open(file, 'wx', 0o600); await handle.writeFile(String(process.pid)); await handle.close(); return file;
		} finally { await fs.rmdir(recovery); }
	}
	static async validateReportPath(report) {
		// The report may be in a new directory below an existing symlink.
		let parent = path.dirname(report);
		while (true) {
			try {
				const resolved = await fs.realpath(parent);
				const root = await fs.realpath(PanelRelease.root);
				const destination = path.join(resolved, path.relative(parent, report));
				for (const candidate of [path.relative(path.resolve(PanelRelease.root), report), path.relative(root, destination)]) {
					if (/^(?:apps\/desktop\/src-tauri\/)?target\/(?:.*\/)?(?:deps|build|incremental|\.fingerprint|examples)(?:\/|$)/i.test(candidate)) throw new Error('Choose a --report path outside Cargo compiler caches');
				}
				return;
			} catch (error) {
				if (error.code !== 'ENOENT' || parent === path.dirname(parent)) throw error;
				parent = path.dirname(parent);
			}
		}
	}
	static async pruneCompletedRuns(root) {
		const directories = async directory => (await fs.readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => path.join(directory, entry.name));
		const releaseRoot = path.join(await fs.realpath(root), 'target/desktop-releases');
		if (await fs.realpath(releaseRoot) !== releaseRoot) return;
		const candidates = [];
		for (const platform of ['linux', 'macos', 'windows']) {
			const directory = path.join(releaseRoot, platform);
			if (!await fs.lstat(directory).then(stat => stat.isDirectory(), error => { if (error.code === 'ENOENT') return false; throw error; })) continue;
			for (const run of await directories(directory)) {
				if (/^[0-9a-f]{12}-[a-zA-Z0-9]{6}$/.test(path.basename(run))) candidates.push([run, platform]);
			}
		}
		for (const [run, platform] of candidates) {
			let lock;
			try {
				const receipt = path.join(run, 'release-verification.json');
				if (!(await fs.lstat(receipt)).isFile() || await fs.realpath(receipt) !== receipt) continue;
				lock = await PanelRelease.lockRun(run);
				const report = JSON.parse(await fs.readFile(receipt, 'utf8'));
				if (report.product !== 'TypeRelay' || report.platform !== platform || report.verified !== true || !report.commit?.startsWith(path.basename(run).slice(0, 12))) continue;
				if (!path.isAbsolute(report.directory) || await fs.realpath(report.directory) !== run) continue;
				if (platform === 'macos') {
					const notarization = path.join(run, 'notarization.json');
					if (!(await fs.lstat(notarization)).isFile() || await fs.realpath(notarization) !== notarization) continue;
					const state = JSON.parse(await fs.readFile(notarization, 'utf8'));
					if (state.completed !== true || state.status !== 'Accepted' || !['commit', 'version', 'target'].every(key => state[key] === report[key])) continue;
				}
				const parents = [run, ...(await directories(run)).filter(directory => /^[\w]+(?:-[\w]+){2,}$/.test(path.basename(directory)))];
				const caches = [];
				for (const parent of parents) {
					const release = path.join(parent, 'release');
					for (const name of ['.fingerprint', 'build', 'deps', 'examples', 'incremental']) {
						const cache = path.join(release, name);
						const stat = await fs.lstat(cache).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
						if (stat?.isDirectory() && await fs.realpath(cache) === cache) caches.push(cache);
					}
				}
				if (!caches.length || !Array.isArray(report.artifacts) || !report.artifacts.length) continue;
				const bundle = path.join(run, report.target, 'release/bundle') + path.sep;
				for (const artifact of report.artifacts) {
					const file = path.resolve(run, artifact.file);
					if (!bundle.startsWith(run + path.sep) || !file.startsWith(bundle) || await fs.realpath(file) !== file) throw new Error('Release artifact is outside the expected bundle');
					const stat = await fs.lstat(file);
					if (!stat.isFile() || stat.size !== artifact.size) throw new Error('Release artifact is missing or changed');
					const hash = createHash('sha256');
					for await (const chunk of createReadStream(file)) hash.update(chunk);
					if (hash.digest('hex') !== artifact.sha256) throw new Error('Release artifact hash changed');
				}
				for (const cache of caches) await fs.rm(cache, { recursive: true, force: true });
				console.log('Removed compiler intermediates from ' + run);
			} catch (error) {
				if (!['ENOENT', 'EEXIST'].includes(error.code)) console.warn('Kept release intermediates in ' + run + ': ' + error.message);
			} finally {
				if (lock) await fs.rm(lock, { force: true });
			}
		}
	}
	static async saveNotarization(directory, state) {
		const file = path.join(directory, 'notarization.json'); await fs.writeFile(file + '.tmp', JSON.stringify(state, null, 2) + '\n', { mode: 0o600 }); await fs.rename(file + '.tmp', file);
	}
	static async fingerprint(app) {
		const hash = createHash('sha256');
		const visit = async directory => { for (const name of (await fs.readdir(directory)).sort()) { const file = path.join(directory, name); const stat = await fs.lstat(file); hash.update(JSON.stringify([path.relative(app, file), stat.mode])); if (stat.isSymbolicLink()) hash.update(await fs.readlink(file)); else if (stat.isDirectory()) await visit(file); else if (stat.isFile()) hash.update(await fs.readFile(file)); else throw new Error('Unsupported app bundle entry'); } };
		await visit(app); return hash.digest('hex');
	}
	static async pendingRun(directory, provenance) {
		const candidates = [];
		for (const name of await fs.readdir(directory)) {
			const run = path.join(directory, name); const state = await fs.readFile(path.join(run, 'notarization.json'), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; });
			if (state && !state.completed && ['commit', 'version', 'target'].every(key => state[key] === provenance[key])) candidates.push(run);
		}
		if (candidates.length > 1) throw new Error('Multiple pending notarizations; select one with --resume ABSOLUTE_RUN_DIRECTORY');
		return candidates[0];
	}
	static async waitForNotarization(state, directory, environment, { timeoutMs = 600000, pollMs = 15000 } = {}) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const result = JSON.parse(await PanelRelease.run('xcrun', ['notarytool', 'info', state.id, ...PanelRelease.notaryArguments(environment), '--output-format', 'json'], { environment: PanelRelease.buildEnvironment(environment), capture: true, timeoutMs: Math.min(60000, Math.max(1, deadline - Date.now())) }));
			if (result.id !== state.id) throw new Error('Apple returned a different notarization submission');
			state.status = result.status; await PanelRelease.saveNotarization(directory, state); console.log('Apple notarization ' + state.id + ': ' + state.status);
			if (state.status === 'Accepted') return;
			if (state.status !== 'In Progress') throw new Error('Apple notarization ' + state.id + ' ended with ' + state.status + '; inspect its notarytool log before rebuilding');
			await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
		}
		throw new Error('Apple notarization remains pending after ' + timeoutMs / 60000 + ' minutes');
	}
	static async notarize(app, directory, provenance, environment) {
		const fingerprint = await PanelRelease.fingerprint(app);
		let state = await fs.readFile(path.join(directory, 'notarization.json'), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
		if (state && (!['commit', 'version', 'target'].every(key => state[key] === provenance[key]) || state.fingerprint !== fingerprint || state.app !== path.relative(directory, app))) throw new Error('Saved notarization source or app changed; refusing resume');
		try {
			if (!state) {
				await PanelRelease.run('codesign', ['--verify', '--deep', '--strict', app], { timeoutMs: 60000 });
				const archive = path.join(directory, 'notarization-upload.zip');
				await PanelRelease.run('ditto', ['-c', '-k', '--keepParent', app, archive], { timeoutMs: 120000 });
				state = { ...provenance, app: path.relative(directory, app), fingerprint, status: 'Submitting', created: new Date().toISOString() }; await PanelRelease.saveNotarization(directory, state);
				const submission = JSON.parse(await PanelRelease.run('xcrun', ['notarytool', 'submit', archive, '--no-wait', ...PanelRelease.notaryArguments(environment), '--output-format', 'json'], { environment: PanelRelease.buildEnvironment(environment), capture: true, timeoutMs: 120000 }));
				if (!submission.id) throw new Error('Apple submission returned no ID');
				state.id = submission.id; state.status = submission.status || 'In Progress'; await PanelRelease.saveNotarization(directory, state);
				console.log('Apple notarization submission: ' + state.id);
			}
			if (!state.id) throw new Error('Submission outcome unknown; inspect Apple notarytool history and recover its ID in notarization.json before resuming. No duplicate submission was sent');
			await PanelRelease.waitForNotarization(state, directory, environment);
			if (await PanelRelease.fingerprint(app) !== state.fingerprint) throw new Error('Submitted app changed while waiting for Apple; refusing packaging');
			// Staple a disposable copy: the submitted signed bundle remains immutable across interrupted packaging.
			const packaged = path.join(directory, 'notarized', 'TypeRelay.app'); await fs.rm(path.dirname(packaged), { recursive: true, force: true }); await fs.mkdir(path.dirname(packaged), { recursive: true });
			await PanelRelease.run('ditto', [app, packaged], { timeoutMs: 120000 });
			await PanelRelease.run('xcrun', ['stapler', 'staple', packaged], { timeoutMs: 120000 });
			return packaged;
		} catch (error) { throw new Error(error.message + '\nRecovery preserved at ' + directory + '. Rerun the same release command, or node scripts/release-panel.mjs macos --target ' + provenance.target + ' --resume ' + JSON.stringify(directory)); }
	}

	static async requireCommands(names) { for (const name of names) await PanelRelease.run('which', [name], { capture: true }); }
	static async repository(expectedCommit) {
		if (await PanelRelease.run('git', ['status', '--porcelain'], { capture: true })) throw new Error('Release requires a clean checkout');
		if (await PanelRelease.run('git', ['branch', '--show-current'], { capture: true }) !== 'develop') throw new Error('Release requires the develop branch; merge the reviewed feature first');
		if (!expectedCommit) await PanelRelease.run('git', ['pull', '--ff-only']);
		const commit = await PanelRelease.run('git', ['rev-parse', 'HEAD'], { capture: true });
		if (expectedCommit && commit !== expectedCommit) throw new Error('Source changed before the Linux build started');
		return commit;
	}
	static verifyLinuxAbi(file, versions) {
		const requirements = [...versions.matchAll(/\bName: (GLIBC_\S+)/g)].map(([, version]) => version);
		if (!requirements.length) throw new Error(`No glibc requirements found for ${file}`);
		const incompatible = requirements.find(version => {
			if (version === 'GLIBC_ABI_DT_RELR') return false;
			const numeric = /^GLIBC_2\.(\d+)(?:\.(\d+))?$/.exec(version);
			return !numeric || Number(numeric[1]) > 36 || (Number(numeric[1]) === 36 && Number(numeric[2] || 0) > 0);
		});
		if (incompatible) throw new Error(`${file} requires ${incompatible}. Debian 12 provides glibc 2.36.`);
	}
	static async files(directory, extension) {
		const entries = await fs.readdir(directory, { withFileTypes: true }); const files = [];
		for (const entry of entries) { const file = path.join(directory, entry.name); if (entry.isDirectory()) { if (entry.name.endsWith(extension)) files.push(file); else files.push(...await PanelRelease.files(file, extension)); } else if (entry.name.endsWith(extension)) files.push(file); }
		return files;
	}
	static legacyPanel(bytes) {
		const legacy = Buffer.from(bytes);
		for (const format of ['APP', 'DEB', 'RPM']) {
			const marker = Buffer.from(`__TAURI_BUNDLE_TYPE_VAR_${format}`);
			let offset = legacy.indexOf(marker);
			while (offset !== -1) { Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK').copy(legacy, offset); offset = legacy.indexOf(marker, offset + marker.length); }
		}
		return legacy;
	}
	static async main(args = process.argv.slice(2)) {
		if (args[0] === 'sign-file') { if (args.length !== 4) throw new Error('Invalid signing hook request'); return SigningBridge.requestTauri(args[1],args[2],args[3]); }
		const options = PanelRelease.options([...args]);
		if (options.report) await PanelRelease.validateReportPath(options.report);
		const linuxCommit = options.mode === 'linux' ? process.env.TYPERELAY_BOOKWORM_COMMIT : undefined;
		if (options.mode === 'linux' && !options.dry) {
			if (!linuxCommit) {
				if (!process.env.TAURI_SIGNING_PRIVATE_KEY) throw new Error('TAURI_SIGNING_PRIVATE_KEY is required');
				const commit = await PanelRelease.repository();
				const reportDirectory = options.report ? path.dirname(options.report) : path.join(PanelRelease.root, 'target');
				const environment = Object.fromEntries(['HOME', 'PATH', 'XDG_CACHE_HOME', 'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD'].map(name => [name, process.env[name]]));
				return PanelRelease.run('bash', [path.join(PanelRelease.root, 'scripts/release-linux-bookworm.sh'), PanelRelease.root, commit, reportDirectory, ...args], { environment });
			}
			if (await PanelRelease.run('getconf', ['GNU_LIBC_VERSION'], { capture: true }) !== 'glibc 2.36') throw new Error('Linux release requires the Debian 12 glibc 2.36 build environment');
		}
		if (options.resume && !options.targetExplicit) { options.target = JSON.parse(await fs.readFile(path.join(options.resume, 'notarization.json'), 'utf8')).target; if (!['aarch64-apple-darwin', 'x86_64-apple-darwin', 'universal-apple-darwin'].includes(options.target)) throw new Error('Saved notarization has an unsupported target'); }
		const working = path.join(PanelRelease.root, 'apps/desktop');
		let target = path.join(PanelRelease.root, 'target/desktop-releases', options.mode);
		const build = options.mode === 'windows' ? ['tauri', 'bundle', '--target', options.target, '--bundles', 'nsis', '--config', 'src-tauri/tauri.windows.conf.json'] : ['tauri', 'build', '--target', options.target, '--bundles', options.mode === 'linux' ? options.appimageOnly ? 'appimage' : 'appimage,deb,rpm' : 'app', '--', '--locked'];
		const compile = options.mode === 'windows' ? ['xwin', 'build', '--manifest-path', 'src-tauri/Cargo.toml', '--release', '--target', options.target, '--locked'] : null;
		if (options.dry) { console.log(JSON.stringify({ source: 'clean develop + git pull --ff-only', platform: options.mode, target: options.target, ...(options.mode === 'linux' ? { buildEnvironment: 'Local Debian 12 via Bubblewrap' } : {}), install: ['pnpm', 'install', '--frozen-lockfile'], nativeTools: NativeTools.plans(options.target).map(plan => [plan.command, ...plan.args]), compile: compile ? ['cargo', ...compile] : null, build: ['pnpm', ...build], signing: options.mode === 'windows' ? 'Shared Helpmonks YubiKey signer via private socket; hidden PIN and touch in local terminal' : options.mode === 'macos' ? 'Local Developer ID, Apple notarization and Tauri updater signature' : 'Tauri updater signature for the verified engine, TUI and panel bundle', output: target, publish: false }, null, 2)); return; }
		if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 or newer is required');
		await PanelRelease.requireCommands(['git', 'pnpm', 'cargo', 'rustup', 'tar', 'file', ...(options.mode === 'windows' ? ['cargo-xwin', 'clang', 'lld-link', 'llvm-rc', 'makensis', 'wine'] : options.mode === 'macos' ? ['security', 'codesign', 'spctl', 'xcrun', 'lipo', 'ditto', 'hdiutil'] : options.appimageOnly ? [] : ['rpm'])]);
		if (!process.env.TAURI_SIGNING_PRIVATE_KEY) throw new Error('TAURI_SIGNING_PRIVATE_KEY is required');
		if (options.resume && (await PanelRelease.run('git', ['status', '--porcelain'], { capture: true }) || await PanelRelease.run('git', ['branch', '--show-current'], { capture: true }) !== 'develop')) throw new Error('Resume requires a clean develop checkout');
		const commit = options.resume ? await PanelRelease.run('git', ['rev-parse', 'HEAD'], { capture: true }) : await PanelRelease.repository(linuxCommit);
		const config = await DesktopVersion.config();
		const targets = options.target === 'universal-apple-darwin' ? ['aarch64-apple-darwin', 'x86_64-apple-darwin'] : [options.target];
		const installed = await PanelRelease.run('rustup', ['target', 'list', '--installed'], { capture: true });
		if (targets.some(value => !installed.split('\n').includes(value))) throw new Error('Install Rust targets first: rustup target add ' + targets.join(' '));
		await fs.mkdir(target, { recursive: true });
		const provenance = { commit, version: config.version, target: options.target };
		const resume = options.mode === 'macos' ? options.resume || await PanelRelease.pendingRun(target, provenance) : undefined;
		target = resume || await fs.mkdtemp(path.join(target, commit.slice(0, 12) + '-')); // Fresh artifacts; a failed run cannot inherit a previous verification report.
		if (resume) {
			const saved = JSON.parse(await fs.readFile(path.join(target, 'notarization.json'), 'utf8'));
			if (!['commit', 'version', 'target'].every(key => saved[key] === provenance[key])) throw new Error('Saved notarization requires its original clean develop commit, version and target; refusing stale resume');
			console.log('Resuming Apple notarization from ' + target);
		}
		const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'typerelay-release-')); await fs.chmod(temporary, 0o700);
		const baseEnvironment = { ...PanelRelease.buildEnvironment(process.env), CARGO_TARGET_DIR: target, TMPDIR: temporary };
		const linuxSigningEnvironment = options.mode === 'linux' ? { ...baseEnvironment } : undefined;
		if (linuxSigningEnvironment) { delete baseEnvironment.TAURI_SIGNING_PRIVATE_KEY; delete baseEnvironment.TAURI_SIGNING_PRIVATE_KEY_PASSWORD; }
		const environment = options.mode === 'windows' ? NativeTools.environment(baseEnvironment) : baseEnvironment;
		let nativeTools=[]; let signer; let signingEnvironment; let bridge; let lock; let ownsSigningEnvironment = false;
		try {
			lock = await PanelRelease.lockRun(target);
			await fs.rm(path.join(target, 'release-verification.json'), { force: true }); if (options.report) await fs.rm(options.report, { force: true });
			if (resume) { const saved = JSON.parse(await fs.readFile(path.join(target, 'notarization.json'), 'utf8')); saved.completed = false; await PanelRelease.saveNotarization(target, saved); }
			if (!resume) {
				await PanelRelease.run('pnpm', ['install', '--frozen-lockfile'], { cwd: working, environment });
				if (options.mode === 'windows') { await PanelRelease.run('pnpm', ['build'], { cwd: working, environment }); nativeTools=await NativeTools.stage(options.target, { environment }); }
				if (options.mode === 'macos') nativeTools=await NativeTools.stage(options.target, { environment });
				if (options.mode === 'linux') nativeTools=await NativeTools.stage(options.target, { environment });
				let overlay;
				if (options.mode === 'windows') {
					const tools = path.resolve(process.env.TYPERELAY_RELEASE_TOOLS || path.join(os.homedir(), 'repos/helpmonks-install-script/scripts/desktop-release'));
					signer = await import(pathToFileURL(path.join(tools, 'lib/windows-signing.mjs')).href);
					const hook = createRequire(import.meta.url)(path.join(tools, 'sign-windows-pkcs11.cjs'));
					if (process.env.WINDOWS_SIGNING_PREPARED === '1') signingEnvironment = process.env;
					else { signingEnvironment = await signer.prepareWindowsSigningEnvironment(process.env); ownsSigningEnvironment = true; await signer.runWindowsSigningProbe(signingEnvironment, path.join(tools, 'sign-windows-pkcs11.cjs')); }
					bridge = new SigningBridge(path.join(temporary, 'sign.sock'), [await fs.realpath(target), await fs.realpath(temporary), await fs.realpath(path.dirname(nativeTools[0]))], async file => {
						await hook.signWithEnvironment({ hash: 'sha256', name: 'TypeRelay', site: 'https://typerelay.com', path: file }, signingEnvironment);
						await PanelRelease.run('osslsigncode', ['verify', '-CAfile', signingEnvironment.WINDOWS_SIGNING_CA_FILE, '-ignore-cdp', '-ignore-crl', '-in', file], { environment, capture: true });
						});
						await bridge.start();
					overlay = { bundle: { createUpdaterArtifacts: true, windows: { signCommand: { cmd: process.execPath, args: [PanelRelease.script, 'sign-file', bridge.path, path.join(working, 'src-tauri'), '%1'] } } } };
				} else if (options.mode === 'macos') {
					const apple = PanelRelease.appleEnvironment(process.env);
					environment.CI = 'true';
					if (apple.APPLE_API_KEY_PATH) await fs.access(apple.APPLE_API_KEY_PATH);
					const identities = await PanelRelease.run('security', ['find-identity', '-v', '-p', 'codesigning'], { capture: true });
					const available = [...identities.matchAll(/"(Developer ID Application:[^"]+)"/g)].map(match => match[1]).filter(value => !apple.APPLE_TEAM_ID || value.endsWith('(' + apple.APPLE_TEAM_ID + ')'));
					const identity = available.includes(apple.APPLE_SIGNING_IDENTITY) ? apple.APPLE_SIGNING_IDENTITY : available.length === 1 ? available[0] : null;
					if (!identity || !available.includes(identity)) throw new Error('Set APPLE_SIGNING_IDENTITY to one matching Developer ID Application identity');
					overlay = { bundle: { createUpdaterArtifacts: false, macOS: { signingIdentity: identity, hardenedRuntime: true } } };
				} else {
					overlay = { bundle: { createUpdaterArtifacts: false } };
				}
				const overlayPath = path.join(temporary, 'tauri-signing.json'); await fs.writeFile(overlayPath, JSON.stringify(overlay), { mode: 0o600 });
				if (options.mode === 'windows') { build.push('--config', overlayPath); await PanelRelease.run('cargo', compile, { cwd: working, environment }); } else build.splice(build.indexOf('--'), 0, '--config', overlayPath);
				await PanelRelease.run('pnpm', build, { cwd: working, environment });
			}
			const release = path.join(target, options.target, 'release'); let artifacts; let updater; let packageUpdaters;
			if (options.mode === 'windows') {
				const panel=path.join(release,'typerelay-panel.exe');const installers=await PanelRelease.files(path.join(release,'bundle/nsis'),'.exe');const executables=[panel,...nativeTools,...installers];
				if (executables.length < 4) throw new Error('Missing Windows native tools or installer');
				for(const file of executables)if(!bridge.signed.has(await fs.realpath(file)))throw new Error('Tauri did not sign every release artifact');
				if(![...bridge.signed].some(file=>path.basename(file).startsWith('nsis-uninstaller-')))throw new Error('Tauri did not sign the NSIS uninstaller');
				for(const file of [...nativeTools,...installers])await PanelRelease.run('osslsigncode',['verify','-CAfile',signingEnvironment.WINDOWS_SIGNING_CA_FILE,'-ignore-cdp','-ignore-crl','-in',file],{capture:true,environment});
				const signatures = await PanelRelease.files(path.join(release, 'bundle/nsis'), '.sig');
				if (installers.length !== 1 || signatures.length !== 1) throw new Error('Expected one Windows NSIS installer and updater signature');
				artifacts = [...installers, ...signatures]; updater = { target: 'windows-x86_64', file: installers[0], signature: signatures[0] };
			} else if (options.mode === 'macos') {
				const apps = await PanelRelease.files(path.join(release, 'bundle/macos'), '.app'); if (apps.length !== 1) throw new Error('Expected one macOS app');
				apps[0] = await PanelRelease.notarize(apps[0], target, provenance, process.env);
				const ai = path.join(apps[0], 'Contents/MacOS/typerelay-ai'); if(await PanelRelease.run(ai, ['--version'], {capture:true}) !== 'typerelay-ai '+config.version) throw new Error('Bundled AI worker version does not match'); const tui = path.join(apps[0], 'Contents/MacOS/typerelay-tui'); const version = await PanelRelease.run(tui, ['--version'], { capture: true }); if (version !== `typerelay-tui ${config.version}`) throw new Error('Bundled macOS TUI version does not match');
				await PanelRelease.run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', apps[0]]);
				await PanelRelease.run('spctl', ['--assess', '--type', 'execute', '--verbose=2', apps[0]], { timeoutMs: 60000 });
				await PanelRelease.run('xcrun', ['stapler', 'validate', apps[0]], { timeoutMs: 60000 });
				for (const file of [path.join(apps[0], 'Contents/MacOS/typerelay-panel'), tui, ai]) for (const target of targets) await PanelRelease.run('lipo', [file, '-verify_arch', target.startsWith('aarch64') ? 'arm64' : 'x86_64']);
				const macArchitecture = options.target.startsWith('aarch64') ? 'aarch64' : options.target.startsWith('x86_64') ? 'x64' : 'universal'; const archive = path.join(release, 'bundle/macos', `TypeRelay_${config.version}_${macArchitecture}.app.tar.gz`); const signature = `${archive}.sig`; const dmg = path.join(release, 'bundle/dmg', `TypeRelay_${config.version}_${macArchitecture}.dmg`);
				await LocalMacBuild.packageDmg(apps[0], dmg, (command, args) => PanelRelease.run(command, args, { environment, timeoutMs: 120000 }));
				await PanelRelease.run('tar', ['-czf', archive, '-C', path.dirname(apps[0]), path.basename(apps[0])], { environment, timeoutMs: 120000 });
				await PanelRelease.run('pnpm', ['tauri', 'signer', 'sign', archive, '--app-version', config.version], { cwd: working, environment, capture: true, timeoutMs: 60000 });
				artifacts = [dmg, archive, signature]; updater = { target: options.target.startsWith('aarch64') ? 'darwin-aarch64' : 'darwin-x86_64', file: archive, signature };
			} else {
				const engine = path.join(release, 'typerelay'); const tui = path.join(release, 'typerelay-tui'); const panel = path.join(release, 'typerelay-panel'); const ai = path.join(release, 'typerelay-ai');
				for (const file of [engine, tui, panel, ai]) PanelRelease.verifyLinuxAbi(file, await PanelRelease.run('readelf', ['--wide', '--version-info', file], { capture: true, environment }));
				for (const [name, file] of [['typerelay', engine], ['typerelay-tui', tui], ['typerelay-panel', panel], ['typerelay-ai', ai]]) { const version = await PanelRelease.run(file, ['--version'], { capture: true, environment }); if (version !== `${name} ${config.version}`) throw new Error(`${name} version does not match ${config.version}`); const type = await PanelRelease.run('file', ['--brief', file], { capture: true, environment }); if (!/ELF 64-bit.*x86-64/i.test(type)) throw new Error(`${name} is not an x86-64 ELF binary`); }
				let archive;
				if (!options.appimageOnly) {
					// Only the compatibility archive retains the standalone installer; native packages exclude it.
					await PanelRelease.run('cargo', ['build', '--release', '--locked', '--target', options.target, '--features', 'legacy-install', '--bin', 'typerelay'], { cwd: PanelRelease.root, environment });
					PanelRelease.verifyLinuxAbi(engine, await PanelRelease.run('readelf', ['--wide', '--version-info', engine], { capture: true, environment }));
					const bundle = path.join(release, 'bundle/legacy'); await fs.mkdir(bundle, { recursive: true }); for (const file of [engine, tui, panel, ai]) await fs.copyFile(file, path.join(bundle, path.basename(file)));
					// Tauri patches the release binary while bundling; legacy installs must keep their archive updater.
					const legacyPanel = path.join(bundle, 'typerelay-panel'); await fs.writeFile(legacyPanel, PanelRelease.legacyPanel(await fs.readFile(legacyPanel)));
					archive = path.join(release, 'bundle', `TypeRelay-Linux-legacy-${config.version}-x86_64.tar.gz`); await PanelRelease.run('tar', ['-czf', archive, '-C', bundle, 'typerelay', 'typerelay-tui', 'typerelay-panel', 'typerelay-ai']); await PanelRelease.run('pnpm', ['tauri', 'signer', 'sign', archive], { cwd: working, environment: linuxSigningEnvironment });
				}
				const packagesIn = async (format, extension) => {
					const directory = path.join(release, 'bundle', format);
					return (await fs.readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith(extension)).map(entry => path.join(directory, entry.name));
				};
				const appImages = await packagesIn('appimage', '.AppImage'); const debs = options.appimageOnly ? [] : await packagesIn('deb', '.deb'); const rpms = options.appimageOnly ? [] : await packagesIn('rpm', '.rpm');
				if (appImages.length !== 1 || (!options.appimageOnly && (debs.length !== 1 || rpms.length !== 1))) throw new Error(options.appimageOnly ? 'Expected one Linux AppImage' : 'Expected one Linux AppImage, DEB and RPM');
				if (!options.appimageOnly) {
					const rpmMetadata = await PanelRelease.run('rpm', ['-qp', '--queryformat', '%{VERSION} %{ARCH}', rpms[0]], { capture: true });
					if (rpmMetadata !== `${config.version} x86_64`) throw new Error('Linux RPM version or architecture does not match');
				}
				const type = await PanelRelease.run('file', ['--brief', appImages[0]], { capture: true }); if (!/ELF 64-bit.*x86-64/i.test(type)) throw new Error('AppImage is not x86-64');
				const packages = [...appImages, ...debs, ...rpms];
				packageUpdaters = await Promise.all(packages.map(async file => { await PanelRelease.run('pnpm', ['tauri', 'signer', 'sign', file], { cwd: working, environment: linuxSigningEnvironment }); return { target: 'linux-x86_64-' + ({ '.AppImage': 'appimage', '.deb': 'deb', '.rpm': 'rpm' }[path.extname(file)]), file: path.relative(target, file), signature: (await fs.readFile(`${file}.sig`, 'utf8')).trim() }; }));
				artifacts = [...packages, ...packages.map(file => `${file}.sig`), ...(archive ? [archive, `${archive}.sig`] : [])]; updater = options.appimageOnly ? { target: 'linux-x86_64-appimage', file: appImages[0], signature: `${appImages[0]}.sig` } : { target: 'linux-x86_64', file: archive, signature: `${archive}.sig` };
			}
			if (await PanelRelease.run('git', ['status', '--porcelain'], { capture: true }) || await PanelRelease.run('git', ['rev-parse', 'HEAD'], { capture: true }) !== commit) throw new Error('Build changed source or commit; do not distribute');
			const report = { product: 'TypeRelay', version: config.version, commit, platform: options.mode, target: options.target, verified: true, directory: target, ...(packageUpdaters ? { packageUpdaters } : {}), updater: { target: updater.target, file: path.relative(target, updater.file), signature: (await fs.readFile(updater.signature, 'utf8')).trim() }, artifacts: await Promise.all(artifacts.map(async file => ({ file: path.relative(target, file), size: (await fs.stat(file)).size, sha256: createHash('sha256').update(await fs.readFile(file)).digest('hex') }))) };
			await fs.writeFile(path.join(target, 'release-verification.json'), JSON.stringify(report, null, 2) + '\n');
			if (options.report) { await fs.mkdir(path.dirname(options.report), { recursive: true }); await fs.writeFile(options.report, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); }
			if (options.mode === 'macos') { const state = JSON.parse(await fs.readFile(path.join(target, 'notarization.json'), 'utf8')); state.completed = true; await PanelRelease.saveNotarization(target, state); }
			console.log('Signed and verified TypeRelay ' + config.version + '. Nothing published. Output: ' + target);
		} catch (error) {
			if (lock) { await fs.rm(path.join(target, 'release-verification.json'), { force: true }); if (options.report) await fs.rm(options.report, { force: true }); const saved = await fs.access(path.join(target, 'notarization.json')).then(() => true, () => false); if (saved) throw new Error(error.message + '\nResume: node scripts/release-panel.mjs macos --target ' + options.target + ' --resume ' + JSON.stringify(target)); }
			throw error;
		} finally { if (lock) await fs.rm(lock, { force: true }); if (bridge) await bridge.close(); if (ownsSigningEnvironment) await signer.cleanupWindowsSigningEnvironment(signingEnvironment); await fs.rm(temporary, { recursive: true, force: true }); }
		await PanelRelease.pruneCompletedRuns(PanelRelease.root).catch(error => console.warn('Release cleanup skipped: ' + error.message));
	}
}
if (process.argv[1]) { const entry = await fs.realpath(path.resolve(process.argv[1])).catch(() => path.resolve(process.argv[1])); if (import.meta.url === pathToFileURL(entry).href) PanelRelease.main().catch(error => { console.error(error.message); process.exitCode = 1; }); }

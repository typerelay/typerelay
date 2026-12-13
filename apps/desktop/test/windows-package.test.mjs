import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeTools } from '../scripts/stage-native-tools.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('Windows CLI and TUI use one native staging plan', () => {
	const native = NativeTools.plan('x86_64-pc-windows-msvc', { platform: 'win32', environment: {}, root });
	const cross = NativeTools.plan('x86_64-pc-windows-msvc', { platform: 'linux', environment: { CARGO_TARGET_DIR: '/tmp/typerelay-release' }, root });
	assert.equal(native.command, 'cargo');
	assert.equal(cross.command, 'cargo-xwin');
	assert.deepEqual(native.args.slice(-6), ['--bin', 'typerelay', '--bin', 'typerelay-tui', '--bin', 'typerelay-ai']);
	assert.deepEqual(native.files.map(file => path.basename(file.destination)), ['typerelay-x86_64-pc-windows-msvc.exe', 'typerelay-tui-x86_64-pc-windows-msvc.exe', 'typerelay-ai-x86_64-pc-windows-msvc.exe']);
	assert.ok(cross.files.every(file => file.source.startsWith(path.resolve(root, '/tmp/typerelay-release') + path.sep)));
	assert.equal(NativeTools.environment({})[NativeTools.rustflags], '-C target-feature=+crt-static');
	assert.equal(NativeTools.environment({}).LLAMA_STATIC_CRT, '1');
	assert.deepEqual(NativeTools.environment(NativeTools.environment({})), NativeTools.environment({}));
	assert.equal(NativeTools.environment({ [NativeTools.rustflags]: '-C opt-level=2' })[NativeTools.rustflags], '-C opt-level=2 -C target-feature=+crt-static');
	assert.throws(() => NativeTools.plan('aarch64-pc-windows-msvc'), /Unsupported/);
});

test('Windows panel leaves CRT selection to Rust when crt-static is enabled', async () => {
	const build = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/build.rs'), 'utf8');
	assert.match(build, /if std::env::var\("CARGO_CFG_TARGET_FEATURE"\)[^{]*feature == "crt-static"[^{]*\{[^}]*\.static_vc_runtime\(false\)/);
});

test('Windows bundle embeds both tools and owns its TUI shortcut', async () => {
	const config = JSON.parse(await fs.readFile(path.join(root, 'apps/desktop/src-tauri/tauri.windows.conf.json'), 'utf8'));
	const hooks = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/installer-hooks.nsh'), 'utf8');
	const platform = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/platform.rs'), 'utf8');
	const windows = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/platform_windows.rs'), 'utf8');
	assert.deepEqual(config.bundle.externalBin, ['binaries/typerelay', 'binaries/typerelay-tui', 'binaries/typerelay-ai']);
	assert.match(windows, /keys_down\(\)[\s\S]*0x20/);
	assert.match(windows, /released:Receiver<\(\)>/);
	assert.match(windows, /GetSystemMetrics\(SM_REMOTESESSION\)/);
	assert.match(windows, /SendInput\(input/);
	assert.match(windows, /dwExtraInfo:TYPERELAY_EVENT_MARKER/);
	assert.match(windows, /event\.dwExtraInfo!=TYPERELAY_EVENT_MARKER/);
	assert.doesNotMatch(windows, /LLKHF_INJECTED/);
	assert.match(windows, /GetKeyboardLayout/);
	assert.match(windows, /GetKeyboardState/);
	assert.match(windows, /ToUnicodeEx/);
	assert.match(windows, /SendMessageTimeoutW/);
	assert.match(windows, /with_file_name\("typerelay-tui\.exe"\)/);
	assert.match(windows, /url\.dll,FileProtocolHandler/);
	assert.match(hooks, /NSIS_HOOK_POSTINSTALL[\s\S]*CreateShortCut "\$SMPROGRAMS\\TypeRelay TUI\.lnk" "\$INSTDIR\\typerelay-tui\.exe"/);
	assert.match(hooks, /NSIS_HOOK_PREUNINSTALL[\s\S]*Delete "\$SMPROGRAMS\\TypeRelay TUI\.lnk"/);
});

test('Windows cancels ordinary Space expansions when another key arrives before erase', async () => {
	const source = path.join(root, 'apps/desktop/src-tauri/src');
	const [main, platform, windows] = await Promise.all(['main.rs', 'platform.rs', 'platform_windows.rs'].map(file => fs.readFile(path.join(source, file), 'utf8')));
	const expand = main.slice(main.indexOf('fn expand('), main.indexOf('fn insert_steps('));
	// For ";abc Space x", the hook cancels on x before the worker leaves the 75 ms delay.
	assert.match(windows, /if let Some\(pending\)=&self\.pending\{pending\.store\(true/);
	assert.match(expand, /from_millis\(75\)\);\s*#\[cfg\(target_os="windows"\)\]\s*if cancelled\.load\(Ordering::SeqCst\)/);
	assert.match(expand, /let current=\|_\|!cancelled\.load\(Ordering::SeqCst\)/);
	// An Edit field full at "A;abc" cannot accept Space. A fifth backspace would erase the leading A.
	assert.match(windows, /self\.suppress_delimiter = Some\(\(physical,release\)\);\s*return true/);
	assert.doesNotMatch(expand, /expansion\.erase\s*\+/);
	assert.match(expand, /insert_step\(&target,expansion\.erase,ClipboardStep::Payload\(ClipboardPayload::text\(expansion\.text\)\),\|\|current\(false\)\)/);
	const insert = windows.slice(windows.indexOf('pub fn insert('), windows.indexOf('pub fn fallback_allowed'));
	assert.equal(insert.match(/send\(&/g)?.length, 1);
	assert.doesNotMatch(insert, /sleep/);
	assert.match(insert, /input\.extend\(\[key\(VK_BACK[\s\S]*Stroke::Paste => input\.extend[\s\S]*current\(\),[^\n]+\n\s+send\(&input\)/);
	assert.match(platform, /target\.replace_text\(erase,&payload\.plain,&guarded\)/);
	assert.match(windows, /ensure!\(current\(\)&&self\.focused\(\)\?,"[^"]+"\);\s*if erase>0/);
});

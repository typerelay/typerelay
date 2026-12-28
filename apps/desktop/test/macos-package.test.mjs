import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeTools } from '../scripts/stage-native-tools.mjs';
import { LocalMacBuild } from '../scripts/build-macos-local.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('macOS bundle stages the TUI for native and universal targets', async () => {
	const native = NativeTools.plan('aarch64-apple-darwin', { platform: 'darwin', environment: {}, root }); const universal = NativeTools.plans('universal-apple-darwin', { platform: 'darwin', environment: {}, root });
	assert.equal(native.command, 'cargo');
	assert.deepEqual(native.args.slice(-4), ['--bin', 'typerelay-tui', '--bin', 'typerelay-ai']);
	assert.equal(path.basename(native.files[0].destination), 'typerelay-tui-aarch64-apple-darwin');
	assert.deepEqual(universal.map(plan => plan.args[plan.args.indexOf('--target') + 1]), ['aarch64-apple-darwin', 'x86_64-apple-darwin']);
	const config = JSON.parse(await fs.readFile(path.join(root, 'apps/desktop/src-tauri/tauri.macos.conf.json'), 'utf8'));
	assert.deepEqual(config.bundle.externalBin, ['binaries/typerelay-tui', 'binaries/typerelay-ai']);
	assert.equal(config.build.beforeBundleCommand, 'node scripts/stage-native-tools.mjs');
	assert.equal(config.app.windows[0].windowEffects.effects[0], 'popover');
	assert.equal(config.app.windows[0].decorations, true);
	assert.equal(config.app.windows[0].titleBarStyle, 'Overlay');
	const css = await fs.readFile(path.join(root, 'apps/desktop/ui/panel.css'), 'utf8');
	assert.match(css, /status-pill\{font-size:\.78rem;font-weight:650/);
	assert.match(css, /status-pill\[data-allowed=true\]\{display:inline-block;color:#145c2e/);
	assert.match(css, /\.shortcut-control\{[^}]*flex-direction:column/);
});

test('native staging protects the host profiles, cross targets, and Tauri build profile', () => {
	const target = 'universal-apple-darwin';
	const environment = { TAURI_ENV_TARGET_TRIPLE: target, TAURI_ENV_DEBUG: 'true' };
	assert.deepEqual(NativeTools.cacheProfiles(target, { root, environment }), [
		'target/release', 'target/aarch64-apple-darwin/release', 'target/x86_64-apple-darwin/release',
		'apps/desktop/src-tauri/target/debug', 'apps/desktop/src-tauri/target/aarch64-apple-darwin/debug', 'apps/desktop/src-tauri/target/x86_64-apple-darwin/debug',
	].map(directory => path.join(root, directory)));
	assert.deepEqual(NativeTools.cacheProfiles('x86_64-pc-windows-msvc', { root, environment: { CARGO_TARGET_DIR: 'target/windows-test' } }), [
		path.join(root, 'target/windows-test/release'), path.join(root, 'target/windows-test/x86_64-pc-windows-msvc/release'),
	]);
});

test('macOS startup checks both permissions and offers settings and TUI launchers', async () => {
	const main = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/main.rs'), 'utf8'); const shared = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/platform.rs'), 'utf8'); const platform = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/platform_macos.rs'), 'utf8'); const smoke = await fs.readFile(path.join(root, 'scripts/macos-typing-smoke.swift'), 'utf8'); const tray = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/tray.rs'), 'utf8');
	assert.match(main, /Runtime::permissions\(\)/);
	assert.doesNotMatch(main, /Runtime::permissions\(true\)/);
	assert.match(main, /--accessibility-status/);
	assert.match(main, /--input-monitoring-status/);
	assert.match(platform, /Enigo::new/);
	assert.match(platform, /IOHIDCheckAccess/);
	assert.doesNotMatch(platform, /IOHIDRequestAccess|CGRequestListenEventAccess/);
	assert.match(platform, /Privacy_Accessibility/);
	assert.match(platform, /Privacy_ListenEvent/);
	assert.match(main, /accessibility&&input_monitoring&&let Err\(error\)=Runtime::start_expansion/);
	assert.match(main, /Runtime::open\(app\.handle\(\),missing_permissions\)/);
	assert.match(main, /open_input_monitoring_settings/);
	assert.match(main, /snapshot\.is_empty\(\)/);
	assert.match(shared, /open_web_app[\s\S]*settings.sync_url[\s\S]*unwrap_or\(US_SERVER\)/);
	assert.match(platform, /open_url[\s\S]*\/usr\/bin\/open/);
	assert.match(platform, /with_file_name\("typerelay-tui"\)/);
	assert.match(platform, /CGEvent::new_keyboard_event/);
	assert.match(platform, /KeyCode::ANSI_V/);
	assert.match(platform, /KeyCode::COMMAND,true/);
	assert.match(platform, /KeyCode::COMMAND,false/);
	assert.match(platform, /post_to_pid\(target\.pid\)/);
	assert.match(platform, /impl ExpansionSession[^\n]*CGEventTap::with_enabled\([^\n]*CGEventTapOptions::Default[^\n]*CallbackResult::Drop/);
	assert.match(main, /deferred\.finish\(&target,has_tab\)/);
	assert.match(platform, /CGEventTapLocation::HID/);
	assert.match(platform, /CGEventType::KeyDown/);
	assert.match(platform, /event\.location\(\)\.x\+27469/);
	assert.match(platform, /expansion\.erase\+=1/);
	assert.match(platform, /release_modifiers/);
	assert.match(main, /--repair-input/);
	assert.doesNotMatch(shared, /enigo\.key/);
	assert.match(main, /TypeRelay insertion failed/);
	assert.match(smoke, /immediateFollow/);
	assert.match(smoke, /releaseTimeout/);
	assert.match(smoke, /Be right back\.x/);
	assert.doesNotMatch(tray, /Open TypeRelay TUI/);
});

test('local macOS build uses the configured Developer ID identity', async () => {
	assert.deepEqual(LocalMacBuild.target('arm64'), { triple: 'aarch64-apple-darwin', artifact: 'aarch64' });
	assert.deepEqual(LocalMacBuild.target('x64'), { triple: 'x86_64-apple-darwin', artifact: 'x64' });
	assert.throws(() => LocalMacBuild.target('unsupported'), /Apple Silicon or Intel/);
	const source = await fs.readFile(path.join(root, 'apps/desktop/scripts/build-macos-local.mjs'), 'utf8');
	assert.match(source, /Developer ID Application/);
	assert.match(source, /APPLE_SIGNING_IDENTITY/);
	assert.match(source, /'--options', 'runtime'/);
	const release = await fs.readFile(path.join(root, 'scripts/release-panel.mjs'), 'utf8');
	assert.match(release, /options\.mode === 'macos'\) nativeTools=await NativeTools\.stage\(options\.target/);
	assert.ok(release.indexOf("options.mode === 'macos') nativeTools=await NativeTools.stage") < release.indexOf("PanelRelease.run('pnpm', build"));
});

test('Omarchy empty-state actions open the web app and installed TUI', async () => {
	const platform = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/platform_linux.rs'), 'utf8');
	assert.match(platform, /Command::new\("xdg-open"\)/);
	assert.match(platform, /Command::new\("foot"\)/);
	const desktop = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/linux/typerelay-tui.desktop'), 'utf8');
	for (const launcher of [platform, desktop]) assert.match(launcher, /--app-id=TUI\.TypeRelay\b/);
	assert.match(platform, /with_file_name\("typerelay-tui"\)/);
});


test('macOS observer reads Carbon input-source properties on the main queue', async () => {
	const source = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/platform_macos.rs'), 'utf8');
	const context = source.slice(source.indexOf('fn native_context('), source.indexOf('fn native_window('));
	const callback = context.slice(context.indexOf('run_on_main_thread(move||{'), context.indexOf('}).ok()?;'));
	for (const symbol of ['TISCopyCurrentKeyboardInputSource()', 'TISGetInputSourceProperty(source,kTISPropertyInputSourceID)', 'TISGetInputSourceProperty(source,kTISPropertyInputSourceType)', 'CFRelease(source)']) {
		assert.ok(callback.includes(symbol), symbol + ' must stay on the main queue');
		assert.equal(context.split(symbol).length, 2, symbol + ' must not also run on the observer worker');
	}
	assert.match(context, /receiver\.recv\(\)/);
	assert.doesNotMatch(context, /recv_timeout/);
});

test('macOS tray uses the full product icon without template masking', async () => {
	const source = await fs.readFile(path.join(root, 'apps/desktop/src-tauri/src/tray.rs'), 'utf8');
	assert.match(source, /let icon: &\[u8\]=include_bytes!\("\.\.\/icons\/icon\.png"\)/);
	assert.match(source, /icon_as_template\(false\)/);
	assert.doesNotMatch(source, /tray-template/);
});

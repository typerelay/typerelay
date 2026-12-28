use anyhow::Result;
#[cfg(not(target_os="linux"))]
use anyhow::ensure;
#[cfg(not(target_os="linux"))]
use typerelay_client::clipboard_payload::ClipboardStep;
#[cfg(target_os = "linux")]
#[path = "platform_linux.rs"] mod native;
#[cfg(target_os = "macos")]
#[path = "platform_macos.rs"] mod native;
#[cfg(target_os = "windows")]
#[path = "platform_windows.rs"] mod native;
pub use native::Target;
// The arrow-key cursor fallback costs two synthetic key events per grapheme; longer snippets would freeze the target app, so positioning is skipped past this cap.
#[cfg(not(target_os="linux"))]
const CURSOR_FALLBACK_LIMIT: usize = 512;
#[cfg(not(target_os="linux"))]
fn cursor_fallback_capped(count: usize) -> bool { count > CURSOR_FALLBACK_LIMIT }
#[cfg(target_os="windows")]
pub use native::keys_down;
#[cfg(not(target_os="linux"))]
impl Target {
	pub fn for_panel(captured:Result<Self>,last:Option<Self>)->Result<Option<Self>> {match captured {Ok(target)=>Ok(Some(target)),Err(_) if native::fallback_allowed()=>Ok(last),Err(error)=>Err(error)}}
}
#[cfg(target_os="macos")]
pub use native::{NativeNotifications,DeferredInput};
#[cfg(any(target_os = "windows",target_os = "macos"))]
pub use native::{ExpansionRequest, ExpansionSession};

pub fn accessibility(prompt:bool)->bool { #[cfg(target_os="macos")] {native::accessibility(prompt)} #[cfg(not(target_os="macos"))] {let _=prompt;true} }
pub fn input_monitoring(prompt:bool)->bool { #[cfg(target_os="macos")] {native::input_monitoring(prompt)} #[cfg(not(target_os="macos"))] {let _=prompt;true} }
pub fn open_accessibility_settings()->Result<()> { #[cfg(target_os="macos")] {native::open_accessibility_settings()} #[cfg(not(target_os="macos"))] {anyhow::bail!("Accessibility settings are available on macOS")} }
pub fn open_input_monitoring_settings()->Result<()> { #[cfg(target_os="macos")] {native::open_input_monitoring_settings()} #[cfg(not(target_os="macos"))] {anyhow::bail!("Input Monitoring settings are available on macOS")} }
pub fn open_tui(target:Option<(&std::path::Path,&typerelay_client::panel::EditTarget)>)->Result<()> {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use std::ffi::OsStr;
    let Some((root,target))=target else { return native::open_tui(&[]); };
    let payload=URL_SAFE_NO_PAD.encode(serde_json::to_vec(target)?);
    native::open_tui(&[OsStr::new("--launcher-edit"),OsStr::new(&payload),OsStr::new("--config-dir"),root.as_os_str()])
}
pub fn open_web_app(url:Option<&str>)->Result<()> {
    use typerelay_client::settings::{SettingsStore, US_SERVER};
    if let Some(url)=url.filter(|url|*url!="#statistics") {
        anyhow::ensure!(["https://feedback.typerelay.com","https://docs.typerelay.com","https://typerelay.com","mailto:hi@typerelay.com","https://razuna.com","https://streamient.com","https://managani.com","https://helpmonks.com","https://mailtwine.com"].contains(&url),"Unsupported TypeRelay link");
        return native::open_url(url);
    }
    let root=typerelay_client::editor::Paths::config_dir()?;
    let saved=SettingsStore::open(root.join("settings.yml"))?.settings.sync_url;
    let identity=typerelay_client::database::Database::open(&root.join("snippets"))?.meta("statistics_identity")?.unwrap_or_default();
    let server=identity["server"].as_str().or((!saved.is_empty()).then_some(saved.as_str())).unwrap_or(US_SERVER);
    let destination=workspace_url(server,identity["account"].as_str(),url==Some("#statistics"))?;
    native::open_url(destination.as_str())
}
fn workspace_url(server:&str,account:Option<&str>,statistics:bool)->Result<tauri::Url>{
    let mut destination=tauri::Url::parse(server)?;
    anyhow::ensure!(destination.scheme()=="https" || (destination.scheme()=="http" && matches!(destination.host_str(),Some("localhost"|"127.0.0.1"))),"Invalid server URL");
    anyhow::ensure!(destination.username().is_empty() && destination.password().is_none(),"Invalid server URL");
    destination.set_path("/");
    destination.set_query(None);
    destination.set_fragment(None);
    if let Some(account)=account {
        destination.query_pairs_mut().append_pair("account",account);
        if statistics {destination.query_pairs_mut().append_pair("view","statistics");}
    }
    if statistics {destination.set_fragment(Some("statistics"));}
    Ok(destination)
}
#[cfg(target_os="macos")]
pub fn release_modifiers()->Result<()> {native::release_modifiers()}

pub fn copy(text: String) -> Result<()> {
	copy_payload(typerelay_client::clipboard_payload::ClipboardPayload::text(text))
}
pub fn copy_payload(payload:typerelay_client::clipboard_payload::ClipboardPayload)->Result<()> {
    #[cfg(target_os = "linux")]
	{ typerelay_client::clipboard::PasteJob::copy_payload(payload) }
    #[cfg(not(target_os = "linux"))]
	{ use clipboard_rs::{Clipboard,ClipboardContent};let context=clipboard_rs::ClipboardContext::new().map_err(|e|anyhow::anyhow!("{e}"))?;let mut contents=vec![ClipboardContent::Text(payload.plain)];if let Some(html)=payload.html{contents.push(ClipboardContent::Html(html));}if let Some(rtf)=payload.rtf{contents.push(ClipboardContent::Rtf(rtf));}context.set(contents).map_err(|e|anyhow::anyhow!("{e}")) }
}

#[cfg(not(target_os = "linux"))]
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Stroke { Paste, Enter, Tab }

#[cfg(not(target_os = "linux"))]
pub fn insert_step(target: &Target, erase: usize, step: ClipboardStep, current:impl Fn()->bool) -> Result<()> {
    use std::time::{Duration, Instant};
    let (stroke, payload) = match step {
        ClipboardStep::Payload(payload) => (Stroke::Paste, Some(payload)),
        ClipboardStep::Enter => (Stroke::Enter, None),
        ClipboardStep::Tab => (Stroke::Tab, None),
    };
    #[cfg(target_os="macos")]
    if payload.as_ref().is_some_and(|payload|payload.cursor.is_some()){ensure!(native::input_monitoring(false)&&Target::input_ready().load(std::sync::atomic::Ordering::SeqCst),"Cursor positioning requires active keyboard monitoring. Allow Input Monitoring and restart TypeRelay, or use Copy; nothing inserted");}
    let marked=payload.as_ref().is_some_and(|payload|payload.cursor.is_some());let epoch=Target::input_epoch().load(std::sync::atomic::Ordering::SeqCst);let guarded=||current()&&(!marked||Target::input_epoch().load(std::sync::atomic::Ordering::SeqCst)==epoch);
    let deadline = Instant::now() + Duration::from_secs(2);
    while native::keys_down() { ensure!(Instant::now() < deadline, "Release shortcut keys before inserting"); std::thread::sleep(Duration::from_millis(10)); }
    ensure!(guarded(), "Expansion cancelled; nothing inserted");
    ensure!(target.focused()?, "Original window lost focus; nothing inserted");
    #[cfg(target_os="windows")]
	if let Some(payload)=payload.as_ref()&&payload.cursor.is_none()&&payload.html.is_none()&&payload.rtf.is_none()&&target.replace_text(erase,&payload.plain,&guarded)?{return Ok(());}
	if payload.as_ref().is_some_and(|payload|payload.cursor.is_some()){ensure!(Target::input_ready().load(std::sync::atomic::Ordering::SeqCst),"Cursor positioning requires active keyboard monitoring. Restart TypeRelay or use Copy; nothing inserted");}
	let mut clipboard=None;let cursor=payload.as_ref().and_then(|payload|payload.cursor.clone().map(|cursor|(cursor,payload.plain.clone())));
	if let Some(payload)=payload {
        #[cfg(target_os="windows")]
        let preserve=!native::remote_session();
        #[cfg(target_os="macos")]
        let preserve=true;
		if !preserve{copy_payload(payload)?;}else{clipboard=Some(native::ClipboardLease::publish(payload)?);}
    }
    let direct=if marked{native::CursorTarget::capture(target)}else{None};
    let insertion: Result<()> = (|| {
        ensure!(guarded(), "Expansion cancelled; nothing inserted");
        ensure!(target.focused()?, "Original window lost focus; nothing inserted");
        if let Some(direct)=&direct{ensure!(direct.focused(target)?,"Original text field lost focus; nothing inserted");}
        native::insert(target,erase,stroke,&guarded)?;
        // Let a keypress change the focused control before the next step.
        std::thread::sleep(Duration::from_millis(if stroke==Stroke::Paste {350} else {100}));
        Ok(())
    })();
    if let Some(clipboard)=&mut clipboard { clipboard.restore()?; }
    insertion?;
    if let Some((cursor,text))=cursor { ensure!(guarded(), "Text inserted; cursor positioning interrupted. Nothing retried"); ensure!(target.focused()?, "Text inserted; original window lost focus. Cursor positioning cancelled; nothing retried"); let placed=match direct.as_ref(){Some(direct)=>direct.position(target,&text,&cursor,&guarded)?,None=>false};if !placed{ensure!(!cursor_fallback_capped(cursor.backward_graphemes),"Text inserted; cursor not positioned: the arrow-key fallback skips more than {CURSOR_FALLBACK_LIMIT} graphemes. Nothing retried");target.position_cursor(cursor.backward_graphemes,||guarded()&&direct.as_ref().is_none_or(|direct|direct.focused(target).unwrap_or(false)))?;} }
    Ok(())
}

pub fn start_observation(state:std::sync::Arc<crate::observation::Observation>) {native::ObservationAdapter::start(state);}

#[cfg(test)]
mod tests {
	use super::*;
	#[test]
	fn statistics_destination_survives_account_login() {
		let server = "https://app.typerelay.com/old?query#fragment";
		let account = Some("0123456789abcdef01234567");
		assert_eq!(workspace_url(server, account, true).unwrap().as_str(), "https://app.typerelay.com/?account=0123456789abcdef01234567&view=statistics#statistics");
		assert_eq!(workspace_url(server, account, false).unwrap().as_str(), "https://app.typerelay.com/?account=0123456789abcdef01234567");
		assert_eq!(workspace_url(server, None, true).unwrap().as_str(), "https://app.typerelay.com/#statistics");
	}
	#[cfg(not(target_os="linux"))]
	#[test]
	fn cursor_fallback_skips_positioning_beyond_512_graphemes() {
		assert!(!cursor_fallback_capped(0));
		assert!(!cursor_fallback_capped(512));
		assert!(cursor_fallback_capped(513));
		assert!(cursor_fallback_capped(30000));
	}
}

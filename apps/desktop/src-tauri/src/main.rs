#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod platform;
mod observation;
mod browser_bridge;
mod tray;
mod update;
use anyhow::{Context, Result, ensure};
use serde_json::{json,Value};
use std::{sync::{Mutex,atomic::{AtomicBool,AtomicU64,Ordering}},path::PathBuf};
use tauri::{Manager,Emitter};
use typerelay_client::{clipboard_payload::ClipboardStep,panel::{Panel,PanelSettings,Hit,LauncherLists,LauncherMember},editor::Paths,database::Database,sync::Sync};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::DialogExt;
#[cfg(not(target_os="linux"))]
use typerelay_client::clipboard_payload::ClipboardPayload;
#[cfg(not(target_os="linux"))]
use tauri_plugin_global_shortcut::GlobalShortcutExt;

#[derive(Default)]
struct Runtime { generation:AtomicU64, prompt_transition:Mutex<()>, root:PathBuf, #[cfg(any(target_os="windows",target_os="macos"))] usage:Option<std::sync::mpsc::SyncSender<(Hit,&'static str,usize)>>, target:Mutex<Option<platform::Target>>, last:Mutex<Option<platform::Target>>, erase:Mutex<usize>, confirm_enter:Mutex<bool>, #[cfg(target_os="macos")] deferred:Mutex<Option<platform::DeferredInput>>, #[cfg(target_os="windows")] cancelled:Mutex<Option<std::sync::Arc<AtomicBool>>>, busy:AtomicBool, syncing:AtomicBool, sync_stamp:Mutex<Option<std::time::SystemTime>>, authenticating:AtomicBool, cancel_auth:AtomicBool, auth_error:Mutex<String>, prompting:AtomicBool, prompt_hit:Mutex<Option<Hit>>, settings:AtomicBool, suggestions:AtomicBool, status:Mutex<String>, capture_status:Mutex<String>, #[cfg(any(target_os="windows",target_os="macos"))] expansion_started:AtomicBool, #[cfg(target_os="linux")] registration:Mutex<Option<typerelay_client::desktop::Registration>>, #[cfg(target_os="linux")] engine:Mutex<Option<std::process::Child>>, #[cfg(target_os="linux")] closing:AtomicBool, #[cfg(target_os="linux")] linux_setup:AtomicBool, #[cfg(target_os="linux")] keyboard_change:Mutex<()> }
impl Runtime {
    fn active_generation(&self,generation:u64)->Result<()> {ensure!(self.generation.load(Ordering::SeqCst)==generation,"Panel was dismissed");Ok(())}
	#[cfg(target_os="linux")]
	fn setup_linux(app: tauri::AppHandle, restart: bool) -> bool {
		use tauri::utils::config::BundleType;
		let bundle=tauri::utils::platform::bundle_type();
		if !matches!(bundle, Some(BundleType::AppImage|BundleType::Deb|BundleType::Rpm)) { return false; }
		let supports_expansion=std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some()||app.try_state::<std::sync::Arc<observation::Observation>>().is_some_and(|state|state.native());
		if !app.state::<Runtime>().begin_linux_setup(restart) { return false; }
		std::thread::spawn(move || {
			use typerelay_client::installation::Installer;
			let package=matches!(bundle,Some(BundleType::Deb|BundleType::Rpm));
			let appimage=std::env::var_os("APPIMAGE").map(PathBuf::from);
			let registration=(||->Result<()> {
				if !package { Installer::register_appimage(appimage.as_deref().context("AppImage location is unavailable")?, include_bytes!("../icons/128x128.png"))?; }
				Ok(())
			})();
			let result=(||->Result<()> {
				if registration.is_err() || !supports_expansion { return Ok(()); }
				let engine=std::env::current_exe()?.with_file_name("typerelay");
				ensure!(engine.is_file(),"The Linux package is missing the expansion engine");
				let keyboard=Installer::keyboard_mode()?;
				if !Installer::has_access(&keyboard)? || !Installer::persistent_access(&keyboard) || appimage.is_some() && !Installer::appimage_commands(std::path::Path::new("/"),false)? {
					let message=if appimage.is_some(){"Allow Typerelay to retain access to physical keyboards after reboot and install the typerelay and typerelay-tui terminal commands? Linux will ask for administrator authentication."}else{"Allow Typerelay to read physical keyboards and insert text? Keyboard access will persist after reboot. Linux will ask for administrator authentication."};
					let accepted=app.dialog().message(message).title("Keyboard access").buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("Allow".into(),"Later".into())).blocking_show();
					ensure!(accepted,"Keyboard access postponed. Restart Typerelay to allow expansion.");
					let mut permission=std::process::Command::new("pkexec");
					if let Some(launcher)=&appimage {permission.arg(launcher).args(["--input-access",&keyboard]);}else{permission.arg(&engine).args(["input-access","--device-name",&keyboard]);}
					ensure!(permission.status()?.success(),"Keyboard access was not granted");
					ensure!(Installer::has_access(&keyboard)?,"Keyboard access is still unavailable");
				}
				Installer::prepare_package_service(package)?;
				if !package {
					let mut child=std::process::Command::new(&engine).args(["run","--device-name","auto"]).arg("--dir").arg(app.state::<Runtime>().root.join("snippets")).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped()).spawn()?;
					let errors=child.stderr.take().context("Engine diagnostics are unavailable")?;let pid=child.id();
					let state=app.state::<Runtime>();let mut running=state.engine.lock().unwrap();
					if state.closing.load(Ordering::SeqCst){unsafe{libc::kill(child.id() as i32,libc::SIGINT);}let _=child.wait();return Ok(());}
					*running=Some(child);drop(running);
					let handle=app.clone();std::thread::spawn(move||{use std::io::BufRead;let mut lines=std::collections::VecDeque::new();for line in std::io::BufReader::new(errors).lines().map_while(Result::ok){if lines.len()==32{lines.pop_front();}lines.push_back(line);}let message=lines.into_iter().collect::<Vec<_>>().join("\n");let state=handle.state::<Runtime>();if !state.closing.load(Ordering::SeqCst)&&state.engine.lock().unwrap().as_ref().is_some_and(|child|child.id()==pid)&&!message.trim().is_empty(){*state.status.lock().unwrap()=message.clone();let _=handle.emit("panel-error",message);}});
				}
				Ok(())
			})();
			let migration=registration.and_then(|()| {
				let migration=Installer::migrate_terminal_commands(package, &app.package_info().version.to_string());
				if let Err(error)=&migration { app.dialog().message(format!("{error:#}")).title("TypeRelay terminal commands").kind(tauri_plugin_dialog::MessageDialogKind::Warning).show(|_|{}); }
				migration
			});
			let cleanup = if result.is_ok() && migration.is_ok() { typerelay_client::storage_backups::prune().context("Could not clean up older TypeRelay rollback backups") } else { Ok(()) };
			let message=[result, migration, cleanup].into_iter().filter_map(Result::err).map(|error|format!("{error:#}")).collect::<Vec<_>>().join("\n");
			*app.state::<Runtime>().status.lock().unwrap()=message.clone();
			if !message.is_empty() { let _=app.emit("panel-error",message); }
			app.state::<Runtime>().linux_setup.store(false,Ordering::SeqCst);
		});
		true
	}
	#[cfg(target_os="linux")]
	fn begin_linux_setup(&self, restart: bool) -> bool {
		if self.linux_setup.swap(true,Ordering::SeqCst) { return false; }
		if restart { self.stop_engine(); }
		self.closing.store(false,Ordering::SeqCst);
		true
	}
	#[cfg(target_os="linux")]
	fn stop_engine(&self) {
		self.closing.store(true,Ordering::SeqCst);
		if let Some(mut child)=self.engine.lock().unwrap().take() {if child.try_wait().ok().flatten().is_none(){unsafe{libc::kill(child.id() as i32,libc::SIGINT);}let deadline=std::time::Instant::now()+std::time::Duration::from_secs(5);while child.try_wait().ok().flatten().is_none()&&std::time::Instant::now()<deadline{std::thread::sleep(std::time::Duration::from_millis(50));}if child.try_wait().ok().flatten().is_none(){let _=child.kill();}let _=child.wait();}}
	}
	fn update_capture(&self,captured:Result<Option<platform::Target>>) {
		let (target,message)=match captured {
			Ok(target)=>(target,String::new()),
			Err(error)=>{
				eprintln!("Typerelay panel target capture failed: {error:#}");
				let message=error.to_string();
				#[cfg(target_os="macos")]
				let message={let (accessibility,input_monitoring)=Self::permissions();Self::permission_message(accessibility,input_monitoring).unwrap_or(&message).to_owned()};
				(None,message)
			},
		};
		*self.target.lock().unwrap()=target;
		*self.capture_status.lock().unwrap()=message;
	}
    #[cfg(target_os="linux")]
    fn input_notice(healthy: bool, transition: &mut Option<(bool, std::time::Instant)>, notified: &mut bool, now: std::time::Instant) -> bool {
        let (previous, since) = transition.get_or_insert((healthy, now));
        if *previous != healthy { *previous = healthy; *since = now; }
        if now.duration_since(*since) < std::time::Duration::from_secs(6) { return false; }
        if healthy { *notified = false; return false; }
        if *notified { return false; }
        *notified = true;
        true
    }
    fn input_health() -> Value {
        #[cfg(target_os="linux")]
        { typerelay_client::panel_ipc::PanelIpc::input_health() }
        #[cfg(not(target_os="linux"))]
        { Value::Null }
    }
	fn status_message(&self)->String {let status=self.status.lock().unwrap();let capture=self.capture_status.lock().unwrap();[status.as_str(),capture.as_str()].into_iter().filter(|message|!message.is_empty()).collect::<Vec<_>>().join("\n")}
	fn insertion_target(&self)->std::result::Result<platform::Target,String> {self.target.lock().unwrap().clone().ok_or_else(||"Focus an application, reopen search, then insert—or use Copy.".into())}

	fn callback_argument(args:&[String])->Option<&str>{args.iter().find(|arg|arg.starts_with("typerelay://oauth/callback?code=")).map(String::as_str)}
	fn receive_callback(args:&[String])->bool{let Some(url)=Self::callback_argument(args)else{return false;};Paths::config_dir().and_then(|root|Sync::receive_callback(&root,url).map(|_|())).is_ok()}
	#[cfg(target_os="macos")]
	fn permission_message(accessibility:bool,input_monitoring:bool)->Option<&'static str> {match(accessibility,input_monitoring){(false,false)=>Some("TypeRelay needs Input Monitoring, then Accessibility. Open Settings to allow both."),(false,true)=>Some("TypeRelay needs Accessibility. Open Settings to allow it."),(true,false)=>Some("TypeRelay needs Input Monitoring. Open Settings to allow it."),(true,true)=>None}}
	#[cfg(target_os="macos")]
	fn permissions()->(bool,bool) {let input_monitoring=platform::input_monitoring(false);let accessibility=platform::accessibility(false);(accessibility,input_monitoring)}
	#[cfg(target_os="macos")]
	fn update_permission_status(&self,accessibility:bool,input_monitoring:bool) {let message=Self::permission_message(accessibility,input_monitoring);let mut status=self.status.lock().unwrap();if let Some(message)=message{*status=message.into();}else if status.starts_with("TypeRelay needs Accessibility")||status.starts_with("TypeRelay needs Input Monitoring"){status.clear();}}
	#[cfg(any(target_os="windows",target_os="macos"))]
	fn start_expansion(app:&tauri::AppHandle)->Result<()> {let state=app.state::<Runtime>();if state.expansion_started.swap(true,Ordering::SeqCst){return Ok(());}let result=(||{let requests=platform::ExpansionSession::start(state.root.join("snippets"),state.root.join("settings.yml"))?;let handle=app.clone();std::thread::spawn(move||for request in requests{if let Err(error)=Runtime::expand(&handle,request){let message=format!("Expansion failed: {error:#}");Runtime::notice(&handle,&message,true);}});Ok(())})();if result.is_err(){state.expansion_started.store(false,Ordering::SeqCst);}result}
    fn capture_supported()->bool {cfg!(not(target_os="linux"))||std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some()}
    fn hide_on_focus_loss()->bool { cfg!(not(target_os="linux")) }
    fn notice(app:&tauri::AppHandle,message:&str,error:bool) {
        #[cfg(target_os="macos")]
        let result=platform::NativeNotifications::show(message,error);
        #[cfg(any(target_os="linux",target_os="windows"))]
        let result={let mut notice=notify_rust::Notification::new();notice.appname("TypeRelay").summary(if error{"TypeRelay — Error"}else{"TypeRelay"}).body(message);if error{notice.urgency(notify_rust::Urgency::Critical).timeout(notify_rust::Timeout::Never).action("dismiss","Dismiss");}#[cfg(target_os="windows")]notice.app_id(&app.config().identifier);notice.show().map(|_|()).map_err(anyhow::Error::from)};
        if let Err(failure)=result{eprintln!("TypeRelay notification unavailable: {failure:#}");app.dialog().message(format!("{message}\n\nNative notifications are unavailable: {failure:#}")).title("TypeRelay").kind(tauri_plugin_dialog::MessageDialogKind::Error).show(|_|{});}
    }
    // Sync atomically replaces this file after each cycle, even when another process owns the worker.
    fn sync_stamp(root:&std::path::Path)->Option<std::time::SystemTime>{
        std::fs::metadata(root.join("sync/status")).and_then(|file|file.modified()).ok()
    }
    fn sync_changed(&self)->bool{
        let mut previous=self.sync_stamp.lock().unwrap();
        let Some(current)=Self::sync_stamp(&self.root) else {return false;};
        previous.replace(current)!=Some(current)
    }
    fn sync_notice(app:&tauri::AppHandle,message:&str,running:bool) {
        if !running {app.state::<Runtime>().sync_changed();}
        let _=app.emit("sync-notice",json!({"running":running}));
        Self::notice(app,message,message.starts_with("Sync failed")||message.contains("need attention"));
    }
    fn quit(app:&tauri::AppHandle) {
        if app.state::<Runtime>().busy.load(Ordering::SeqCst) {let _=app.emit("panel-error","Insertion is finishing; try Quit again in a moment");return;}
        #[cfg(target_os="linux")]
        app.state::<Runtime>().stop_engine();
        app.exit(0);
    }
    fn open(app:&tauri::AppHandle,settings:bool){Self::open_panel(app,settings,false);}
    fn open_panel(app:&tauri::AppHandle,settings:bool,suggestions:bool) {
        let state=app.state::<Runtime>(); if state.busy.load(Ordering::SeqCst) {return;}
        let prompted=state.prompt_hit.lock().unwrap().is_some();
        if !prompted {*state.erase.lock().unwrap()=0;*state.confirm_enter.lock().unwrap()=false;}
        let Some(window)=app.get_webview_window("panel") else{return;};
        if state.prompting.load(Ordering::SeqCst) && window.is_visible().unwrap_or(false) { let _=window.set_focus(); return; }
        if !settings && !prompted && !window.is_visible().unwrap_or(false) {
            let captured=platform::Target::capture();
            state.update_capture(platform::Target::for_panel(captured,state.last.lock().unwrap().clone()));
        }
        state.settings.store(settings,Ordering::SeqCst);state.suggestions.store(suggestions,Ordering::SeqCst);
        if let Some(target)=state.target.lock().unwrap().as_ref() {
            if let Some((x,y,w,h))=target.bounds {
                let point=(x as f64+w as f64/2.,y as f64+h as f64/2.);
                let monitor=window.available_monitors().ok().and_then(|monitors|monitors.into_iter().find(|m|{let scale=if cfg!(target_os="windows"){1.}else{m.scale_factor()};let p=m.position();let size=m.size();point.0>=p.x as f64/scale && point.1>=p.y as f64/scale && point.0<(p.x as f64+size.width as f64)/scale && point.1<(p.y as f64+size.height as f64)/scale}));
                if let Some(m)=monitor{let scale=m.scale_factor();let _=window.set_position(tauri::PhysicalPosition::new(m.position().x+((m.size().width as f64-640.*scale)/2.) as i32,m.position().y+((m.size().height as f64-480.*scale)/2.) as i32));}else{let _=window.center();}
            }
            else {let _=window.center();}
        } else {let _=window.center();}
        let generation={let _transition=state.prompt_transition.lock().unwrap();state.generation.fetch_add(1,Ordering::SeqCst)+1};
        let _=window.show(); let _=window.set_focus();
        let _=app.emit("panel-open",json!({"generation":generation,"prompt":state.prompt_hit.lock().unwrap().clone(),"settings":settings,"suggestions":suggestions,"status":state.status_message(),"input_health":Runtime::input_health(),"theme":Self::theme()}));
        #[cfg(target_os="linux")]
        {
            let app=app.clone(); std::thread::spawn(move || {
                use typerelay_client::desktop::{Hyprland,Registration};
                for _ in 0..40 {
                    if let Ok(window)=Hyprland::query("activewindow")
                        && window["pid"] == std::process::id() {
                            if let Some(address)=window["address"].as_str() {
                                let selector=serde_json::to_string(&format!("address:{address}")).unwrap();
                                let mut commands=String::new();
                                if window["floating"] != true { commands.push_str(&format!("hl.dispatch(hl.dsp.window.float({{window={selector}, action=\"toggle\"}}));")); }
                                commands.push_str(&format!("hl.dispatch(hl.dsp.window.resize({{window={selector},x=640,y=480}}));"));
                                if let Some((x,y,w,h))=app.state::<Runtime>().target.lock().unwrap().as_ref().and_then(|target|target.bounds) { commands.push_str(&format!("hl.dispatch(hl.dsp.window.move({{window={selector},x={},y={}}}));",x+(w as i32-640)/2,y+(h as i32-480)/2)); }
                                let _=std::process::Command::new("hyprctl").args(["eval",&commands]).output();
                                let _=app.emit("panel-placed",generation);
                                if let Ok(registration)=Registration::panel(address) { *app.state::<Runtime>().registration.lock().unwrap()=Some(registration); }
                            }
                            break;
                        }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
            });
        }
    }
    #[cfg(any(target_os="windows",target_os="macos"))]
    fn expand(app:&tauri::AppHandle,request:platform::ExpansionRequest)->Result<()>{
        #[cfg(target_os="windows")]
        let platform::ExpansionRequest{mut target,expansion,released,restore_space,confirm_enter,cancelled}=request;
        #[cfg(target_os="macos")]
        let platform::ExpansionRequest{mut target,expansion,released,deferred,confirm_enter}=request;
        let release=released.recv_timeout(std::time::Duration::from_secs(2)).context("Release the confirming key before expansion");
        #[cfg(target_os="windows")]
        release?;
        #[cfg(target_os="macos")]
        if let Err(error)=release{deferred.finish(&target,true)?;return Err(error);}
        let epoch=platform::Target::input_epoch().load(Ordering::SeqCst);
        std::thread::sleep(std::time::Duration::from_millis(75));
        #[cfg(target_os="windows")]
        if cancelled.load(Ordering::SeqCst){return Ok(());}
        #[cfg(target_os="macos")]
        if deferred.cancelled(){deferred.finish(&target,true)?;return Ok(());}
        #[cfg(target_os="macos")]
        let prompted=expansion.template.as_ref().is_some_and(|template|template.prompted);
        #[cfg(target_os="macos")]
        if prompted {
            let replayed=deferred.finish(&target,true)?;
            if replayed>0||!target.focused()? {return Ok(());}
        }
        #[cfg(target_os="macos")]
        let current=|_|!deferred.cancelled();
        #[cfg(target_os="windows")]
        let current=|_|!cancelled.load(Ordering::SeqCst);
        #[cfg(target_os="macos")]
        let mut has_tab=false;
        let result=(||->Result<()>{
        if let Some(template)=expansion.template {
            let identity=template.identity.context("Template identity unavailable")?;
            let hit=Hit{id:identity.id,library:identity.library,revision:identity.revision,fingerprint:identity.fingerprint,library_name:String::new(),title:template.abbreviation.clone(),abbreviation:template.abbreviation,preview:String::new()};
            if template.prompted {
                #[cfg(target_os="windows")]
                if cancelled.load(Ordering::SeqCst)||!target.focused()? {return Ok(());}
				let state=app.state::<Runtime>();if state.busy.load(Ordering::SeqCst)||state.prompting.load(Ordering::SeqCst){#[cfg(target_os="windows")]if restore_space {platform::insert_step(&target,0,ClipboardStep::Payload(ClipboardPayload::text(" ".into())),||true)?;}return Ok(());}
                #[cfg(target_os="macos")]
                if confirm_enter {deferred.observe();}
                #[cfg(target_os="macos")]
                let prompt_deferred=deferred.clone();
                #[cfg(target_os="windows")]
                let prompt_cancelled=cancelled.clone();
                let prompt_app=app.clone();let main_app=prompt_app.clone();let prompt_target=target.clone();prompt_app.run_on_main_thread(move||{
                #[cfg(target_os="windows")]
                if prompt_cancelled.load(Ordering::SeqCst)||prompt_target.focused().ok()!=Some(true){return;}
                let state=main_app.state::<Runtime>();state.update_capture(Ok(Some(prompt_target)));*state.erase.lock().unwrap()=expansion.erase;*state.confirm_enter.lock().unwrap()=confirm_enter;
                #[cfg(target_os="macos")]
                if confirm_enter {*state.deferred.lock().unwrap()=Some(prompt_deferred);}
                #[cfg(target_os="windows")]
                if confirm_enter {*state.cancelled.lock().unwrap()=Some(prompt_cancelled);}
                *state.prompt_hit.lock().unwrap()=Some(hit);state.prompting.store(true,Ordering::SeqCst);Runtime::open(&main_app,false);})?;return Ok(());
            }
            let directory=app.state::<Runtime>().root.join("snippets");
            let steps=ClipboardStep::with_confirmation(Panel::steps_at(&directory,&hit,Default::default(),false,typerelay_client::templates::Templates::clock())?,confirm_enter);
            #[cfg(target_os="macos")]
            {has_tab=steps.contains(&ClipboardStep::Tab);}
            let characters=Panel::usage_characters(&steps,expansion.erase);
            Self::insert_steps(&directory,&hit,&mut target,steps,expansion.erase,epoch,&current)?;
            if let Some(usage)=&app.state::<Runtime>().usage{let _=usage.try_send((hit,"insert",characters));}
        } else {
            let characters = expansion.text.chars().count().saturating_sub(expansion.erase);
            let identity = expansion.identity;
            platform::insert_step(&target,expansion.erase,ClipboardStep::Payload(ClipboardPayload::text(expansion.text)),||current(false))?;
            if confirm_enter {platform::insert_step(&target,0,ClipboardStep::Enter,||current(false))?;}
            if let Some(identity)=identity { let hit=Hit{id:identity.id,library:identity.library,revision:identity.revision,fingerprint:identity.fingerprint,library_name:String::new(),title:String::new(),abbreviation:String::new(),preview:String::new()};if let Some(usage)=&app.state::<Runtime>().usage{let _=usage.try_send((hit,"insert",characters));} }
        }
        Ok(())})();
        #[cfg(target_os="macos")]
        if !prompted {let replay=deferred.finish(&target,has_tab).map(|_|());return result.and(replay);}
        result
    }
    #[cfg(not(target_os="linux"))]
    fn insert_steps(directory:&std::path::Path,hit:&Hit,target:&mut platform::Target,steps:Vec<ClipboardStep>,mut erase:usize,epoch:u64,current:impl Fn(bool)->bool)->Result<()> {
        let has_tab=steps.contains(&ClipboardStep::Tab);
        let guarded=||current(has_tab)&&(!has_tab||platform::Target::input_epoch().load(Ordering::SeqCst)==epoch);
        for step in steps {
            Panel::content(directory,hit)?;
            #[cfg(target_os="macos")]
            let tab=matches!(step,ClipboardStep::Tab);
            platform::insert_step(target,std::mem::take(&mut erase),step,&guarded)?;
            #[cfg(target_os="macos")]
            if tab {target.after_tab();}
        }
        Ok(())
    }
    fn hide(app:&tauri::AppHandle) {
        if let Some(window)=app.get_webview_window("panel") {let _=window.hide();}
        #[cfg(target_os="linux")]
        { app.state::<Runtime>().registration.lock().unwrap().take(); }
    }
    #[cfg(target_os="linux")]
    fn omarchy_titlebar(query:impl Fn(&str)->Result<Value>)->Result<bool> {
        let window=query("activewindow")?;
        if window["pid"]!=std::process::id() || window["floating"]!=true || window["fullscreen"]==2 { return Ok(false); }
        // Hyprbar stays attached even when Omarchy hides it on a tiled or untagged window.
        let tagged=|name:&str|window["tags"].as_array().is_some_and(|tags|tags.iter().filter_map(Value::as_str).any(|tag|tag.trim_end_matches('*')==name));
        if !tagged("omarchy-titlebar") || tagged("pip") { return Ok(false); }
        let address=window["address"].as_str().context("Missing panel address")?;
        Ok(query("getoption plugin:hyprbars:enabled")?["bool"]==true
            && query("getoption plugin:hyprbars:workspace_tag")?["str"]=="omarchy-titlebar"
            && query("getoption plugin:hyprbars:bar_height")?["int"].as_i64().is_some_and(|height|height>0)
            && query(&format!("getprop address:{address} decorate"))?["decorate"]==true
            && query(&format!("decorations address:{address}"))?.as_array().is_some_and(|rows|rows.iter().any(|row|row["decorationName"]=="Hyprbar")))
    }
    fn theme()->Value {
        let result=json!({"os":std::env::consts::OS});
        #[cfg(target_os="linux")]
        let mut result=result;
        #[cfg(target_os="linux")]
        if let Some(home)=std::env::var_os("HOME") {
            for path in [".local/state/omarchy/current/theme/colors.toml",".config/omarchy/current/theme/colors.toml"] {
                if let Ok(text)=std::fs::read_to_string(PathBuf::from(&home).join(path)) {
                    for line in text.lines() {if let Some((key,value))=line.split_once('=') {let value=value.trim().trim_matches('"'); if value.len()==7 && value.starts_with('#') && value[1..].bytes().all(|v|v.is_ascii_hexdigit()) {match key.trim(){"background"=>result["background"]=json!(value),"foreground"=>result["foreground"]=json!(value),"accent"=>result["accent"]=json!(value),_=>()}}}}
                    break;
                }
            }
        }
        result
    }
    fn shortcut(app:&tauri::AppHandle, old:Option<&str>, value:&str)->Result<()> {
        Panel::shortcut(value)?;
        #[cfg(not(target_os="linux"))]
        {
            if old != Some(value) { app.global_shortcut().on_shortcut(value,|app,_,event| {if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {Runtime::open(app,false);}}).context("Shortcut already in use; choose another")?; if let Some(old)=old {let _=app.global_shortcut().unregister(old);} }
        }
        #[cfg(target_os="linux")]
        {
            let _=(app,old);
            if !Self::capture_supported(){return Ok(());}
            let binds=typerelay_client::desktop::Hyprland::query("binds")?;
            anyhow::ensure!(!typerelay_client::desktop::Hyprland::shortcut_conflicts(value,&binds)?,"Shortcut is assigned in Hyprland; choose another");
            Paths::atomic_write(&typerelay_client::panel_ipc::PanelIpc::directory()?.join("ready"),std::process::id().to_string().as_bytes(),false)?;
        }
        Ok(())
    }
}
#[tauri::command]
async fn panel_titlebar()->bool {
    #[cfg(target_os="linux")]
    { tauri::async_runtime::spawn_blocking(|| Runtime::omarchy_titlebar(typerelay_client::desktop::Hyprland::query).unwrap_or(false)).await.unwrap_or(false) }
    #[cfg(not(target_os="linux"))]
    { false }
}
#[tauri::command]
fn initialize(app:tauri::AppHandle)->std::result::Result<Value,String> {
    let state=app.state::<Runtime>(); let settings=Panel::settings(&state.root).map_err(|e|e.to_string())?;
		let empty=Database::open(&state.root.join("snippets")).and_then(|db|db.snapshot()).map(|snapshot|snapshot.is_empty()).unwrap_or(false);
		#[cfg(target_os="macos")]
		let (accessibility,input_monitoring)=Runtime::permissions();
		#[cfg(not(target_os="macos"))]
		let accessibility=platform::accessibility(false);
		#[cfg(not(target_os="macos"))]
		let input_monitoring=platform::input_monitoring(false);
		#[cfg(target_os="macos")]
		{state.update_permission_status(accessibility,input_monitoring);if accessibility&&input_monitoring{match Runtime::start_expansion(&app){Ok(())=>{let mut status=state.status.lock().unwrap();if status.starts_with("TypeRelay could not start Input Monitoring"){status.clear();}},Err(error)=>*state.status.lock().unwrap()=format!("TypeRelay could not start Input Monitoring: {error:#}")}}}
		#[cfg(target_os="macos")]
		let notifications=platform::NativeNotifications::allowed();
		#[cfg(not(target_os="macos"))]
		let notifications:Option<bool>=None;
		#[cfg(target_os="linux")]
		let keyboards={use typerelay_client::installation::Installer;let devices=Installer::devices().map_err(|error|error.to_string())?;let devices=Installer::keyboard_devices(&devices);let keyd=devices.iter().any(|(name,_,_)|name=="keyd virtual keyboard");devices.iter().filter(|(name,_,_)|if keyd{name=="keyd virtual keyboard"}else{!name.to_lowercase().contains("virtual")}).map(|(name,_,_)|name.clone()).collect::<std::collections::BTreeSet<_>>()};
		#[cfg(not(target_os="linux"))]
		let keyboards:Vec<String>=Vec::new();
		let connected=state.root.join("sync/credentials.json").exists();let authenticating=state.authenticating.load(Ordering::SeqCst);
		Ok(json!({"generation":state.generation.load(Ordering::SeqCst),"config":settings,"keyboards":keyboards,"prompt":state.prompt_hit.lock().unwrap().clone(),"server":typerelay_client::settings::SettingsStore::open(state.root.join("settings.yml")).ok().map(|s|s.settings.sync_url).unwrap_or_default(),"connected":connected,"connection_state":if authenticating{"authenticating"}else if connected{"connected"}else{"disconnected"},"auth_error":*state.auth_error.lock().unwrap(),"theme":Runtime::theme(),"settings":state.settings.load(Ordering::SeqCst),"suggestions":state.suggestions.load(Ordering::SeqCst),"status":state.status_message(),"input_health":Runtime::input_health(),"update":app.state::<update::UpdateState>().value(),"accessibility":accessibility,"input_monitoring":input_monitoring,"notifications":notifications,"empty":empty,"version":app.package_info().version.to_string()}))
}
#[tauri::command]
async fn search(app:tauri::AppHandle,query:String,members:Option<Vec<LauncherMember>>,offset:Option<u32>,limit:Option<u32>)->std::result::Result<Value,String> {
    let directory=app.state::<Runtime>().root.join("snippets");
    tauri::async_runtime::spawn_blocking(move ||Panel::launcher_search(&directory,&query,members.as_deref(),offset.unwrap_or_default(),limit.unwrap_or(50)).and_then(|hits|Panel::personal_rows(&directory,&hits)).map_err(|e|e.to_string())).await.map_err(|e|e.to_string())?
}
#[tauri::command]
async fn launcher_lists(app:tauri::AppHandle,value:Option<LauncherLists>)->std::result::Result<LauncherLists,String> {
    let directory=app.state::<Runtime>().root.join("snippets");
    tauri::async_runtime::spawn_blocking(move ||Panel::launcher_lists(&directory,value).map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?
}
#[tauri::command]
async fn native_ai(app:tauri::AppHandle,request:Value)->std::result::Result<Value,String>{
    let root=app.state::<Runtime>().root.clone();
    tauri::async_runtime::spawn_blocking(move||{
        typerelay_client::native_ai::NativeAi::request(&root,request)
    }.map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?
}
#[tauri::command]
async fn personal_status(app:tauri::AppHandle,hits:Vec<Hit>)->std::result::Result<Value,String> {
    let directory=app.state::<Runtime>().root.join("snippets");
    tauri::async_runtime::spawn_blocking(move ||Panel::personal_rows(&directory,&hits).map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?
}
#[tauri::command]
async fn personal_abbreviation(app:tauri::AppHandle,hit:Hit,change:Option<Value>)->std::result::Result<Value,String> {
    let root=app.state::<Runtime>().root.clone();
    tauri::async_runtime::spawn_blocking(move || (|| -> Result<Value> {
        let db=Database::open(&root.join("snippets"))?; let library=db.library(&hit.library)?;
        ensure!(library["shared"]==true && library["permissions"]["read"]==true, "Shared library is no longer available");
        let record=db.records(&hit.library)?.into_iter().find(|row|row["id"]==hit.id && row["state"]=="active").context("Snippet no longer exists")?;
        if let Some(change)=change { db.personal_edit(&hit.library,&hit.id,change["trigger"].as_str(),change["base_revision"].as_i64().context("Missing personal revision")?,change["conflict"].as_str())?; let _=Sync::trigger(&root); }
        Ok(json!({"personal":db.personal(&hit.id)?,"shared_trigger":record["trigger"],"can_edit":library["permissions"]["edit"]==true}))
    })().map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?
}
#[tauri::command]
async fn insert(app:tauri::AppHandle,hit:Hit,values:Option<std::collections::BTreeMap<String,String>>,generation:u64)->std::result::Result<(),String> {
    let state=app.state::<Runtime>(); if state.generation.load(Ordering::SeqCst)!=generation{return Err("Panel was dismissed".into());} if state.busy.swap(true,Ordering::SeqCst){return Err("Insertion already in progress".into());}
    let confirm_enter=std::mem::take(&mut *state.confirm_enter.lock().unwrap())&&state.prompt_hit.lock().unwrap().as_ref().is_some_and(|prompt|prompt.id==hit.id&&prompt.library==hit.library&&prompt.revision==hit.revision&&prompt.fingerprint==hit.fingerprint);
    #[cfg(not(target_os="linux"))]
    let erase=*state.erase.lock().unwrap();
    #[cfg(target_os="macos")]
    let deferred=state.deferred.lock().unwrap().take();
    #[cfg(target_os="windows")]
    let cancelled=state.cancelled.lock().unwrap().take();
    let target=match state.insertion_target(){Ok(target)=>target,Err(error)=>{
        #[cfg(target_os="macos")]
        if let Some(deferred)=&deferred {deferred.discard();}
        #[cfg(target_os="windows")]
        if let Some(cancelled)=&cancelled {cancelled.store(true,Ordering::SeqCst);}
        state.busy.store(false,Ordering::SeqCst);return Err(error);}};let directory=state.root.join("snippets");
    let clock=typerelay_client::templates::Templates::clock();
    let insertion_app=app.clone();
    let result=tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        #[cfg(not(target_os="linux"))]
        let mut target=target;
        #[cfg(target_os="macos")]
        if confirm_enter&&let Some(deferred)=&deferred {deferred.begin();}
        #[cfg(target_os="windows")]
        if confirm_enter&&let Some(cancelled)=&cancelled {cancelled.store(false,Ordering::SeqCst);}
        #[cfg(target_os="macos")]
        let mut has_tab=false;
        let insertion=(||->Result<()>{
        let values=values.unwrap_or_default();
		let steps=ClipboardStep::with_confirmation(Panel::steps_at(&directory,&hit,values.clone(),false,clock)?,confirm_enter);
        #[cfg(target_os="macos")]
        {has_tab=steps.contains(&ClipboardStep::Tab);}
        #[cfg(target_os="windows")]
        if confirm_enter {let deadline=std::time::Instant::now()+std::time::Duration::from_secs(2);while platform::keys_down(){anyhow::ensure!(std::time::Instant::now()<deadline,"Release prompt keys before inserting");std::thread::sleep(std::time::Duration::from_millis(10));}}
        let state=insertion_app.state::<Runtime>(); state.active_generation(generation)?;
        Runtime::hide(&insertion_app);
        target.restore()?;
        #[cfg(target_os="macos")]
        let current=||state.generation.load(Ordering::SeqCst)==generation&&(!confirm_enter||deferred.as_ref().is_some_and(|deferred|!deferred.cancelled()));
        #[cfg(target_os="windows")]
        let current=||state.generation.load(Ordering::SeqCst)==generation&&(!confirm_enter||cancelled.as_ref().is_some_and(|cancelled|!cancelled.load(Ordering::SeqCst)));
        #[cfg(target_os="linux")]
		{ let _=steps; state.active_generation(generation)?; typerelay_client::panel_ipc::PanelIpc::insert(typerelay_client::panel_ipc::Request{hit,values,generation:None,clock:Some(clock),erase:0,prepare:false,confirm_enter,target:target.address.clone(),created_ms:std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis()})?; }
        #[cfg(not(target_os="linux"))]
        {
            let epoch=platform::Target::input_epoch().load(Ordering::SeqCst);
            let characters=Panel::usage_characters(&steps,erase);
            Runtime::insert_steps(&directory,&hit,&mut target,steps,erase,epoch,|_|current())?;
            Panel::record_usage(&directory,&hit,"insert","desktop",characters);
        }
        Ok(())})();
        #[cfg(target_os="macos")]
        if let Some(deferred)=&deferred {let replay=deferred.finish(&target,has_tab).map(|_|());insertion.and(replay)?;}else{insertion?;}
        #[cfg(not(target_os="macos"))]
        insertion?;
        Ok(())
    }).await.map_err(|e|e.to_string()).and_then(|r|r.map_err(|e|e.to_string()));
    app.state::<Runtime>().busy.store(false,Ordering::SeqCst);
    if result.is_ok() && app.state::<Runtime>().generation.load(Ordering::SeqCst)==generation {let state=app.state::<Runtime>();state.status.lock().unwrap().clear();*state.erase.lock().unwrap()=0;state.prompting.store(false,Ordering::SeqCst);state.prompt_hit.lock().unwrap().take();}
    if let Err(error)=&result && app.state::<Runtime>().generation.load(Ordering::SeqCst)==generation { eprintln!("TypeRelay insertion failed: {error}");*app.state::<Runtime>().status.lock().unwrap()=error.clone(); if let Some(window)=app.get_webview_window("panel"){let _=window.show();let _=window.set_focus();} }
    result
}
#[tauri::command]
async fn copy_snippet(app:tauri::AppHandle,hit:Hit,values:Option<std::collections::BTreeMap<String,String>>,generation:u64)->std::result::Result<Value,String> {
    let directory=app.state::<Runtime>().root.join("snippets");
    tauri::async_runtime::spawn_blocking(move||->Result<Value>{
        let state=app.state::<Runtime>(); state.active_generation(generation)?;
        let content=Panel::content(&directory,&hit)?;
        let values=values.unwrap_or_default();
        if content["type"]=="rich_text" {
            let (rendered,payload)=Panel::rich_payload(&directory,&content,values,false)?;
            state.active_generation(generation)?; platform::copy_payload(payload)?;
            Panel::record_usage(&directory,&hit,"copy","desktop",rendered.characters);
            Ok(json!({"enter_actions":rendered.enter_actions,"tab_actions":rendered.tab_actions}))
        } else {
            let rendered=Panel::render(&directory,&hit,values,false)?;
            let characters=rendered.text.chars().count();
            state.active_generation(generation)?; platform::copy(rendered.text)?;
            Panel::record_usage(&directory,&hit,"copy","desktop",characters);
            Ok(json!({"enter_actions":rendered.enter_actions,"tab_actions":rendered.tab_actions,"cursor":rendered.cursor}))
        }
    }).await.map_err(|e|e.to_string())?.map_err(|e|e.to_string())
}
#[tauri::command]
async fn prepare_template(app:tauri::AppHandle,hit:Hit,values:Option<std::collections::BTreeMap<String,String>>,details:Option<bool>)->std::result::Result<Value,String> {
    let root=app.state::<Runtime>().root.clone();
    tauri::async_runtime::spawn_blocking(move||->Result<Value>{
        use typerelay_core::rich_text::RichStep;
        use typerelay_client::templates::Templates;
        let directory=root.join("snippets");
        let content=Panel::content(&directory,&hit)?;
        let values=values.unwrap_or_default();
        let mut result=if content["type"]=="rich_text" {
            let rendered=Panel::rich_render(&directory,&content,values,true,Templates::clock())?;
            let steps=rendered.steps.iter().map(|step|match step {
                RichStep::Content{text,..}=>json!({"kind":"text","text":text}),
                RichStep::Enter=>json!({"kind":"enter"}),
                RichStep::Tab=>json!({"kind":"tab"}),
            }).collect::<Vec<_>>();
            json!({"template":{"variables":rendered.variables},"fields":rendered.fields,"steps":steps,"text":rendered.text,"enter_actions":rendered.enter_actions,"tab_actions":rendered.tab_actions})
        } else {
            serde_json::to_value(Templates::render(&content,values,true)?)?
        };
        if details==Some(true) && let Ok(store)=typerelay_client::settings::SettingsStore::open(root.join("settings.yml")) {
            result["prefix"]=store.settings.trigger_prefix.into();
        }
        Ok(result)
    }).await.map_err(|e|e.to_string())?.map_err(|e|e.to_string())
}
#[tauri::command]
fn set_prompt_view(app:tauri::AppHandle,enabled:bool,generation:Option<u64>){let state=app.state::<Runtime>();let _transition=state.prompt_transition.lock().unwrap();if generation.is_some_and(|value|state.active_generation(value).is_err()){return;}state.prompting.store(enabled,Ordering::SeqCst);if !enabled{
    #[cfg(target_os="macos")]
    if let Some(deferred)=state.deferred.lock().unwrap().take(){deferred.discard();}
    #[cfg(target_os="windows")]
    if let Some(cancelled)=state.cancelled.lock().unwrap().take(){cancelled.store(true,Ordering::SeqCst);}
    state.prompt_hit.lock().unwrap().take();*state.erase.lock().unwrap()=0;*state.confirm_enter.lock().unwrap()=false;}}
#[tauri::command]
fn set_settings_view(app:tauri::AppHandle,enabled:bool,suggestions:Option<bool>){let state=app.state::<Runtime>();state.settings.store(enabled,Ordering::SeqCst);state.suggestions.store(enabled&&suggestions.unwrap_or(false),Ordering::SeqCst);}
#[tauri::command]
fn dismiss(app:tauri::AppHandle,generation:Option<u64>){let state=app.state::<Runtime>();let current={let _transition=state.prompt_transition.lock().unwrap();if let Some(value)=generation{if state.generation.compare_exchange(value,value+1,Ordering::SeqCst,Ordering::SeqCst).is_err(){return;}value+1}else{state.generation.fetch_add(1,Ordering::SeqCst)+1}};set_prompt_view(app.clone(),false,Some(current));let _=app.emit("panel-dismissed",current);if state.generation.load(Ordering::SeqCst)==current{Runtime::hide(&app);}}
#[tauri::command]
async fn notify(app:tauri::AppHandle,message:String,error:bool)->std::result::Result<(),String>{
    if message.trim().is_empty(){return Ok(());}
    let message=message.chars().take(4096).collect::<String>();
    tauri::async_runtime::spawn_blocking(move||Runtime::notice(&app,&message,error)).await.map_err(|e|e.to_string())
}
#[tauri::command]
fn sync_now(app:tauri::AppHandle)->std::result::Result<(),String>{
    if app.state::<Runtime>().syncing.swap(true,Ordering::SeqCst) {return Ok(());}
    std::thread::spawn(move||{
        Runtime::sync_notice(&app,"Starting to sync…",true);
        let root=app.state::<Runtime>().root.clone();
        let result=(||->Result<String>{
            anyhow::ensure!(root.join("sync/credentials.json").exists(),"Authenticate in TypeRelay settings first");
            let sync=Sync::new(root.clone(),root.join("snippets"))?;
            let waiting=std::time::Instant::now();
            loop {
                match sync.cycle() {
                    Err(error) if error.to_string().contains("Sync already running") && waiting.elapsed()<std::time::Duration::from_secs(30)=>std::thread::sleep(std::time::Duration::from_millis(500)),
                    outcome=>{outcome?;break;}
                }
            }
            let db=Database::open(&root.join("snippets"))?;
            let conflicts=db.meta("conflicts")?.and_then(|value|value.as_array().map(Vec::len)).unwrap_or(0);
            let rejected=db.meta("last_failure")?.and_then(|value|value.as_str().map(|text|!text.is_empty())).unwrap_or(false);
            Ok(if conflicts>0 || rejected {"Sync completed — some changes need attention. Review the web app or TUI for details.".into()}else{"Sync successful".into()})
        })();
        let message=match result {Ok(message)=>message,Err(error)=>{let _=Paths::atomic_write(&root.join("sync/status"),format!("Sync: {error:#}").as_bytes(),false);if !root.join("sync/credentials.json").exists(){"Sync failed — authenticate in TypeRelay settings first.".into()}else{"Sync failed. Check your connection and TypeRelay sync status.".into()}}};
        Runtime::sync_notice(&app,&message,false);
        app.state::<Runtime>().syncing.store(false,Ordering::SeqCst);
    });
    Ok(())
}
#[tauri::command]
fn save_settings(app:tauri::AppHandle,mut config:PanelSettings)->std::result::Result<(),String> {
    let root=&app.state::<Runtime>().root;
    let old=Panel::settings(root).map_err(|e|e.to_string())?;
	config.keyboard_fallback=if old.keyboard.is_empty(){old.keyboard_fallback.clone()}else{old.keyboard.clone()};
	#[cfg(target_os="linux")]
	let keyboard_state=app.state::<Runtime>();
	#[cfg(target_os="linux")]
	let _keyboard_change=if config.keyboard!=old.keyboard {
		let change=keyboard_state.keyboard_change.try_lock().map_err(|_|"Keyboard setup is running; finish it before changing keyboards")?;
		if keyboard_state.linux_setup.load(Ordering::SeqCst){return Err("Keyboard setup is running; finish it before changing keyboards".into());}
		if !config.keyboard.is_empty(){config.keyboard_fallback=typerelay_client::installation::Installer::configured_keyboard(&typerelay_client::installation::Installer::devices().map_err(|error|error.to_string())?,&config).map_err(|error|error.to_string())?;}
		Some(change)
	}else{None};
    Runtime::shortcut(&app,Some(&old.shortcut),&config.shortcut).map_err(|e|e.to_string())?;
    let result=(||->Result<()>{if config.launch_at_login{app.autolaunch().enable()?;}else{app.autolaunch().disable()?;} Panel::save_settings(root,&config)})();
    if result.is_err(){let _=Runtime::shortcut(&app,Some(&config.shortcut),&old.shortcut);if old.launch_at_login{let _=app.autolaunch().enable();}else{let _=app.autolaunch().disable();}}
    result.map_err(|e|e.to_string())?;
	#[cfg(target_os="linux")]
	if config.keyboard!=old.keyboard {Runtime::setup_linux(app.clone(),true);}
	Ok(())
}
#[tauri::command]
async fn connect(app:tauri::AppHandle,url:String)->std::result::Result<(),String> {
	let state=app.state::<Runtime>();if state.authenticating.swap(true,Ordering::SeqCst){return Err("Authentication is already in progress".into());}state.cancel_auth.store(false,Ordering::SeqCst);state.auth_error.lock().unwrap().clear();let _=app.emit("auth-state",json!({"state":"authenticating","message":"Complete sign-in in any browser."}));
	#[cfg(target_os="windows")]
	Runtime::hide(&app);
	let root=state.root.clone();let worker=app.clone();let result=match tauri::async_runtime::spawn_blocking(move||Sync::new(root.clone(),root.join("snippets")).and_then(|sync|sync.connect_cancellable(&url,true,true,&worker.state::<Runtime>().cancel_auth)).map_err(|error|error.to_string())).await{Ok(result)=>result,Err(error)=>Err(error.to_string())};
	let state=app.state::<Runtime>();state.authenticating.store(false,Ordering::SeqCst);let connected=state.root.join("sync/credentials.json").exists();if let Err(error)=&result{*state.auth_error.lock().unwrap()=error.clone();}let _=app.emit("auth-state",json!({"state":if connected{"connected"}else{"disconnected"},"message":result.as_ref().map(|_|"Connected").unwrap_or_else(|error|error.as_str())}));result
}
#[tauri::command]
fn cancel_connect(app:tauri::AppHandle){app.state::<Runtime>().cancel_auth.store(true,Ordering::SeqCst);}
#[tauri::command]
async fn disconnect(app:tauri::AppHandle)->std::result::Result<(),String> {
	app.state::<Runtime>().cancel_auth.store(true,Ordering::SeqCst);let root=app.state::<Runtime>().root.clone();
	tauri::async_runtime::spawn_blocking(move||{let waiting=std::time::Instant::now();loop{let result=Sync::new(root.clone(),root.join("snippets")).and_then(|sync|sync.disconnect());match result{Err(error)if error.to_string().contains("Sync already running")&&waiting.elapsed()<std::time::Duration::from_secs(3)=>std::thread::sleep(std::time::Duration::from_millis(100)),outcome=>return outcome.map_err(|error|error.to_string())}}}).await.map_err(|error|error.to_string())?
}
#[tauri::command]
async fn libraries(app:tauri::AppHandle)->std::result::Result<Value,String>{
    let directory=app.state::<Runtime>().root.join("snippets");
    tauri::async_runtime::spawn_blocking(move ||Panel::libraries(&directory).map_err(|e|e.to_string())).await.map_err(|e|e.to_string())?
}
#[tauri::command]
async fn merge_destinations(app:tauri::AppHandle,source:String)->std::result::Result<Value,String>{let directory=app.state::<Runtime>().root.join("snippets");tauri::async_runtime::spawn_blocking(move||Panel::merge_destinations(&directory,&source).map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?}
#[tauri::command]
async fn merge_library(app:tauri::AppHandle,source:String,destination:String,source_version:String,destination_version:String)->std::result::Result<Value,String>{let root=app.state::<Runtime>().root.clone();tauri::async_runtime::spawn_blocking(move||{let db=Database::open(&root.join("snippets")).map_err(|error|error.to_string())?;let queued=db.merge_reviewed(&source,&destination,&source_version,&destination_version).map_err(|error|error.to_string())?;if !queued{return Ok(json!({"queued":false}));}let sync=Sync::new(root.clone(),root.join("snippets")).map_err(|error|error.to_string())?;let waiting=std::time::Instant::now();let outcome=loop{match sync.cycle(){Err(error)if error.to_string().contains("Sync already running")&&waiting.elapsed()<std::time::Duration::from_secs(30)=>std::thread::sleep(std::time::Duration::from_millis(250)),result=>break result,}};if outcome.is_err(){let _=Sync::trigger(&root);return Ok(json!({"queued":true}));}let db=Database::open(&root.join("snippets")).map_err(|error|error.to_string())?;if db.pending_merge(&source).map_err(|error|error.to_string())?{Ok(json!({"queued":true}))}else if db.library(&source).map_err(|error|error.to_string())?["state"]=="trashed"{Ok(json!({"queued":false}))}else{Err(db.meta("last_failure").ok().flatten().and_then(|value|value.as_str().map(str::to_owned)).filter(|value|!value.is_empty()).unwrap_or_else(||"Library merge did not complete".into()))}}).await.map_err(|error|error.to_string())?}
#[tauri::command]
async fn conflicts(app:tauri::AppHandle)->std::result::Result<Value,String>{let directory=app.state::<Runtime>().root.join("snippets");tauri::async_runtime::spawn_blocking(move||Panel::conflicts(&directory).map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?}
#[tauri::command]
async fn recovery(app:tauri::AppHandle)->std::result::Result<Value,String>{let directory=app.state::<Runtime>().root.join("snippets");tauri::async_runtime::spawn_blocking(move||Panel::recovery(&directory).map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?}
#[tauri::command]
async fn export_recovery(app:tauri::AppHandle,id:String)->std::result::Result<bool,String>{
    let directory=app.state::<Runtime>().root.join("snippets");
    tauri::async_runtime::spawn_blocking(move||->Result<bool>{
        let panel=app.get_webview_window("panel").context("Panel is unavailable")?;
        let Some(file)=app.dialog().file().set_parent(&panel).set_file_name("Recovery.typerelay.zip").add_filter("TypeRelay bundle",&["zip"]).blocking_save_file() else {return Ok(false);};
        let path=file.into_path()?;
        ensure!(path.to_string_lossy().ends_with(".typerelay.zip"),"Use a new file name ending in .typerelay.zip");
        Database::open(&directory)?.export_recovery(&id,&path)?;
        Ok(true)
    }).await.map_err(|error|error.to_string())?.map_err(|error|error.to_string())
}
#[tauri::command]
async fn dismiss_recovery(app:tauri::AppHandle,id:String)->std::result::Result<(),String>{let directory=app.state::<Runtime>().root.join("snippets");tauri::async_runtime::spawn_blocking(move||Panel::dismiss_recovery(&directory,&id).map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?}
#[tauri::command]
async fn resolve_conflict(app:tauri::AppHandle,id:String,base_library:String,base_revision:i64,choice:String,value:Option<Value>)->std::result::Result<Option<String>,String>{let root=app.state::<Runtime>().root.clone();tauri::async_runtime::spawn_blocking(move||Sync::new(root.clone(),root.join("snippets")).and_then(|sync|sync.resolve_conflict_as(None,&id,&base_library,base_revision,&choice,value)).map_err(|error|error.to_string())).await.map_err(|error|error.to_string())?}
#[tauri::command]
async fn enroll(app:tauri::AppHandle,ids:Vec<String>)->std::result::Result<(),String>{let root=app.state::<Runtime>().root.clone();tauri::async_runtime::spawn_blocking(move||->Result<()>{let sync=Sync::new(root.clone(),root.join("snippets"))?;for id in ids{sync.enroll_id(&id)?;}Ok(())}).await.map_err(|e|e.to_string())?.map_err(|e|e.to_string())}
#[tauri::command]
fn open_accessibility_settings()->std::result::Result<(),String>{platform::open_accessibility_settings().map_err(|e|e.to_string())}
#[tauri::command]
fn open_input_monitoring_settings()->std::result::Result<(),String>{platform::open_input_monitoring_settings().map_err(|e|e.to_string())}
#[tauri::command]
fn open_notification_settings()->std::result::Result<(),String>{#[cfg(target_os="macos")] {platform::NativeNotifications::open_settings().map_err(|e|e.to_string())} #[cfg(not(target_os="macos"))] {Err("Notification settings are available on macOS".into())}}
#[tauri::command]
async fn open_tui(app:tauri::AppHandle,hit:Option<Hit>)->std::result::Result<(),String> {
    let root=app.state::<Runtime>().root.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let Some(hit)=hit else { return platform::open_tui(None); };
        let target=typerelay_client::panel::EditTarget::from(&hit);
        let db=Database::open(&root.join("snippets"))?;
        let transaction=db.connection.unchecked_transaction()?;
        Panel::editable_hit(&db,&target)?;
        transaction.commit()?;
        platform::open_tui(Some((&root,&target)))
    }).await.map_err(|error|error.to_string())?.map_err(|error|error.to_string())
}
#[tauri::command]
fn open_web_app(url:Option<String>)->std::result::Result<(),String>{platform::open_web_app(url.as_deref()).map_err(|e|e.to_string())}
#[tauri::command]
async fn suggestions(app:tauri::AppHandle,action:String,value:Option<Value>)->std::result::Result<Value,String> {
    tauri::async_runtime::spawn_blocking(move||->Result<Value>{
        let state=app.try_state::<std::sync::Arc<observation::Observation>>().context("Local observation storage is unavailable")?;let value=value.unwrap_or(Value::Null);let root=&app.state::<Runtime>().root;
        match action.as_str(){
            "list"=>state.snapshot(),
            "pick-applications"=>observation::Observation::pick_applications(&app),
            "check"=>state.diagnostics(),
            #[cfg(target_os="linux")]
            "install-context-helper"=>Ok(json!({"message":typerelay_client::installation::Installer::install_capture_helper(&typerelay_client::capture_linux::ContextProvider::desktop())?})),
            #[cfg(target_os="linux")]
            "restart-capture"=>{
                use typerelay_client::installation::Installer;
                let runtime=app.state::<Runtime>();
                let _keyboard_change=runtime.keyboard_change.try_lock().map_err(|_|anyhow::anyhow!("Keyboard setup is running. Try again when it finishes."))?;
                ensure!(!runtime.linux_setup.load(Ordering::SeqCst),"Keyboard setup is running. Try again when it finishes.");
                let mode=Installer::keyboard_mode()?;
                if !Installer::has_access(&mode)? || !Installer::persistent_access(&mode) {
                    let launcher=std::env::var_os("APPIMAGE").map(PathBuf::from);
                    let mut command=std::process::Command::new("pkexec");
                    if let Some(launcher)=launcher {command.arg(launcher).args(["--input-access",&mode]);}else{command.arg(std::env::current_exe()?.with_file_name("typerelay")).args(["input-access","--device-name",&mode]);}
                    ensure!(command.status()?.success(),"Keyboard access was not granted");
                }
                if std::env::var_os("APPIMAGE").is_some(){ensure!(Runtime::setup_linux(app.clone(),true),"Keyboard setup is running. Try again when it finishes.");}else{ensure!(std::process::Command::new("systemctl").args(["--user","restart","typerelay"]).status()?.success(),"Could not restart the keyboard worker; install the matching desktop package");}
                Ok(json!({"message":"Keyboard input repair started"}))
            },
            "test-notification"=>{observation::Observation::notify(&app,true)?;Ok(json!({"sent":true}))},
            "configure"=>{let result=state.configure(serde_json::from_value(value)?)?;if let Some(changes)=result["changes"].as_array(){for change in changes{let _=app.emit("suggestion-change",json!({"epoch":result["epoch"],"change":change}));}}Ok(result)},
            "forget"=>{let epoch=state.forget()?;let _=app.emit("suggestions-forgotten",json!({"epoch":epoch}));Ok(json!({"epoch":epoch}))},
            "libraries"=>observation::Observation::libraries(root),
            "dismiss"|"delete"|"ignore"|"save"=>{let id=value["id"].as_str().context("Missing suggestion")?;let revision=value["revision"].as_i64().context("Missing revision")?;let change=if action=="save"{let draft:typerelay_client::config::Match=serde_json::from_value(value["draft"].clone())?;state.save(root,id,revision,value["library"].as_str().context("Choose a library")?,draft)?}else{state.action(id,revision,&action)?};let result=json!({"epoch":state.epoch.load(Ordering::SeqCst),"change":change});let _=app.emit("suggestion-change",&result);Ok(result)},
            _=>anyhow::bail!("Unknown suggestion action"),
        }
    }).await.map_err(|_|"Suggestion operation failed".to_owned())?.map_err(|error|error.to_string())
}
fn main() {
    let arguments = std::env::args().collect::<Vec<_>>();
	#[cfg(target_os="linux")]
	if let Some(tool)=arguments.get(1).and_then(|arg|match arg.as_str(){"--cli"=>Some("typerelay"),"--tui-cli"=>Some("typerelay-tui"),_=>None}) {use std::os::unix::process::CommandExt;let result=std::env::current_exe().map(|path|std::process::Command::new(path.with_file_name(tool)).args(arguments.iter().skip(2)).exec());let error=match result{Ok(error)|Err(error)=>error};eprintln!("TypeRelay terminal command failed: {error}");std::process::exit(1);}
    if arguments.get(1).is_some_and(|value| value.starts_with("chrome-extension://")) { if let Err(error) = browser_bridge::BrowserBridge::serve() { eprintln!("TypeRelay browser bridge: {error:#}"); } return; }
    if arguments.get(1).is_some_and(|value| value == "--register-chrome-extension") { let result = arguments.get(2).context("Chrome extension ID required").and_then(|id| browser_bridge::BrowserBridge::register(id)); if let Err(error) = result { eprintln!("TypeRelay browser registration: {error:#}"); std::process::exit(1); } return; }
    if std::env::args().any(|a|a=="--version"){println!("typerelay-panel {}",env!("TYPERELAY_VERSION"));return;}
	#[cfg(target_os="linux")]
	if let Some(index)=arguments.iter().position(|arg|arg=="--input-access") {let result=arguments.get(index+1).ok_or_else(||anyhow::anyhow!("Missing keyboard name")).and_then(|name|{use typerelay_client::installation::Installer;Installer::grant_input_access(name)?;Installer::appimage_commands(std::path::Path::new("/"),true)?;Ok(())});if let Err(error)=result{eprintln!("Keyboard access failed: {error:#}");std::process::exit(1);}return;}
	if Runtime::receive_callback(&arguments){return;}
    #[cfg(target_os="macos")]
    if std::env::args().any(|a|a=="--accessibility-status"){println!("{}",if platform::accessibility(false){"allowed"}else{"required"});return;}
    #[cfg(target_os="macos")]
    if std::env::args().any(|a|a=="--input-monitoring-status"){println!("{}",if platform::input_monitoring(false){"allowed"}else{"required"});return;}
    #[cfg(target_os="macos")]
    if std::env::args().any(|a|a=="--repair-input"){if let Err(error)=platform::release_modifiers(){eprintln!("TypeRelay input repair failed: {error}");std::process::exit(1);}return;}
    #[cfg(any(target_os="windows",target_os="macos"))]
    if arguments.iter().any(|arg|arg=="--capture-status") {match observation::Observation::request_diagnostics(){Ok(value)=>println!("{value}"),Err(error)=>{eprintln!("Capture status unavailable: {error}");std::process::exit(1);}}return;}
    #[cfg(target_os="linux")]
    if std::env::args().any(|a|a=="--capture-status") {
        let result=(||->Result<String>{let root=typerelay_client::panel_ipc::PanelIpc::directory()?;let path=root.join(format!("capture-status-{}.sock",std::process::id()));let socket=std::os::unix::net::UnixDatagram::bind(&path)?;let result=(||->Result<String>{socket.set_read_timeout(Some(std::time::Duration::from_secs(3)))?;socket.send_to(b"capture-status",root.join("events.sock"))?;let mut bytes=[0;16384];let length=socket.recv(&mut bytes)?;Ok(String::from_utf8(bytes[..length].to_vec())?)})();let _=std::fs::remove_file(path);result})();match result{Ok(value)=>println!("{value}"),Err(error)=>{eprintln!("Capture status unavailable: {error}");std::process::exit(1);}}return;
    }
    #[cfg(target_os="linux")]
    if std::env::args().any(|a|a=="--quit") {if let Ok(root)=typerelay_client::panel_ipc::PanelIpc::directory()&& let Ok(socket)=std::os::unix::net::UnixDatagram::unbound(){let _=socket.send_to(b"quit",root.join("events.sock"));}return;}

    #[cfg(target_os="linux")]
    if std::env::args().any(|a|a=="clipboard-serve") {let _=typerelay_client::clipboard::PasteJob::serve_clipboard();return;}
	let builder=tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app,args,_|{#[cfg(any(target_os="windows",target_os="macos"))]if observation::Observation::diagnostics_response(app,&args){return;}let callback=Runtime::receive_callback(&args);if args.iter().any(|arg|arg=="--uninstall"){let _=app.autolaunch().disable();Runtime::quit(app);}else if args.iter().any(|arg|arg=="--quit"){Runtime::quit(app);}else if args.iter().any(|arg|arg=="--tui"){if let Err(error)=platform::open_tui(None){Runtime::notice(app,&error.to_string(),true);}}else if !callback&&!args.iter().any(|arg|arg=="--background"){Runtime::open(app,false);}})).plugin(tauri_plugin_deep_link::init()).plugin(tauri_plugin_autostart::Builder::new().args(["--background"]).build()).plugin(tauri_plugin_dialog::init()).plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(not(target_os="linux"))]
    let builder=builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());
    let result=builder.setup(|app| {
        #[cfg(target_os="windows")]
        if observation::Observation::diagnostics_request(&std::env::args().collect::<Vec<_>>()).is_some(){app.handle().exit(1);return Ok(());}
        browser_bridge::BrowserBridge::refresh_registration();
        #[cfg(target_os="macos")]
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        let root=Paths::config_dir()?; Database::open(&root.join("snippets"))?;
        {use tauri_plugin_deep_link::DeepLinkExt;#[cfg(target_os="linux")]app.deep_link().register_all()?;let callback_root=root.clone();app.deep_link().on_open_url(move|event|for url in event.urls(){let _=Sync::receive_callback(&callback_root,url.as_str());});if let Some(urls)=app.deep_link().get_current()?{for url in urls{let _=Sync::receive_callback(&root,url.as_str());}}}
        let sync_stamp=Runtime::sync_stamp(&root);
        Sync::worker(root.clone(),root.join("snippets"));
        let config=Panel::settings(&root)?;
		app.manage(Runtime{generation:AtomicU64::new(0),prompt_transition:Mutex::new(()),root:root.clone(),#[cfg(any(target_os="windows",target_os="macos"))] usage:Some(Panel::usage_recorder(root.join("snippets"))),target:Mutex::new(None),last:Mutex::new(None),erase:Mutex::new(0),confirm_enter:Mutex::new(false),#[cfg(target_os="macos")] deferred:Mutex::new(None),#[cfg(target_os="windows")] cancelled:Mutex::new(None),busy:AtomicBool::new(false),syncing:AtomicBool::new(false),sync_stamp:Mutex::new(sync_stamp),authenticating:AtomicBool::new(false),cancel_auth:AtomicBool::new(false),auth_error:Mutex::new(String::new()),prompting:AtomicBool::new(false),prompt_hit:Mutex::new(None),settings:AtomicBool::new(false),suggestions:AtomicBool::new(false),status:Mutex::new(String::new()),capture_status:Mutex::new(String::new()),#[cfg(any(target_os="windows",target_os="macos"))] expansion_started:AtomicBool::new(false),#[cfg(target_os="linux")] registration:Mutex::new(None),#[cfg(target_os="linux")] engine:Mutex::new(None),#[cfg(target_os="linux")] closing:AtomicBool::new(false),#[cfg(target_os="linux")] linux_setup:AtomicBool::new(false), #[cfg(target_os="linux")] keyboard_change:Mutex::new(())});
		app.manage(update::UpdateState::default());
		if observation::Observation::start(app.handle()).is_err(){*app.state::<Runtime>().status.lock().unwrap()="Snippet suggestions are unavailable: local storage could not be opened".into();}
		#[cfg(target_os="macos")]
		let missing_permissions={let (accessibility,input_monitoring)=Runtime::permissions();app.state::<Runtime>().update_permission_status(accessibility,input_monitoring);if accessibility&&input_monitoring&&let Err(error)=Runtime::start_expansion(app.handle()){*app.state::<Runtime>().status.lock().unwrap()=format!("TypeRelay could not start Input Monitoring: {error:#}");}!(accessibility&&input_monitoring)};
        #[cfg(target_os="windows")]
        Runtime::start_expansion(app.handle())?;
        #[cfg(target_os="linux")]
        {let _=std::fs::remove_file(typerelay_client::panel_ipc::PanelIpc::directory()?.join("ready"));}
        if std::env::args().any(|arg|arg=="--quit"||arg=="--uninstall") {if std::env::args().any(|arg|arg=="--uninstall"){app.autolaunch().disable()?;}app.handle().exit(0);return Ok(());}
        #[cfg(target_os="linux")]
        { let handle=app.handle().clone();std::thread::spawn(move||{let mut previous=String::new();let mut transition=None;let mut notified=false;loop{let health=typerelay_client::panel_ipc::PanelIpc::input_health();let signature=serde_json::json!({"state":health["state"],"message":health["message"],"active":health["active"],"unavailable":health["unavailable"]}).to_string();if signature!=previous{let _=handle.emit("input-health",&health);previous=signature;}let message=health["message"].as_str().unwrap_or_default();if Runtime::input_notice(health["state"]=="ready",&mut transition,&mut notified,std::time::Instant::now())&&!message.is_empty(){Runtime::notice(&handle,message,true);}std::thread::sleep(std::time::Duration::from_secs(1));}}); }
        if let Err(error)=Runtime::shortcut(app.handle(),None,&config.shortcut){*app.state::<Runtime>().status.lock().unwrap()=error.to_string();}
        if config.launch_at_login && let Err(error)=app.autolaunch().enable(){*app.state::<Runtime>().status.lock().unwrap()=format!("Could not enable launch at login: {error}");}
		if let Err(error)=tray::install(app.handle()){*app.state::<Runtime>().status.lock().unwrap()=format!("Tray unavailable: {error}. Use the shortcut or launcher.");}
		update::schedule(app.handle().clone());
		#[cfg(target_os="linux")]
		Runtime::setup_linux(app.handle().clone(),false);
        let handle=app.handle().clone();
        std::thread::spawn(move||{
            let mut last_check=std::time::Instant::now();
            loop {
                if let Some(window)=handle.get_webview_window("panel") {
                    let state=handle.state::<Runtime>();
                    if window.is_visible().unwrap_or(false) {
                        if last_check.elapsed()>=std::time::Duration::from_secs(1) {
                            last_check=std::time::Instant::now();
                            if !state.syncing.load(Ordering::SeqCst)&&state.sync_changed(){let _=handle.emit("background-sync",());}
                        }
                    }else if Runtime::capture_supported()&&let Ok(target)=platform::Target::capture(){*state.last.lock().unwrap()=Some(target);}
                }
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
        });
        #[cfg(target_os="linux")]
        {
            app.manage(typerelay_client::panel_ipc::PanelIpc::register()?);
            let path=typerelay_client::panel_ipc::PanelIpc::directory()?.join("events.sock");let _=std::fs::remove_file(&path);
            let socket=std::os::unix::net::UnixDatagram::bind(path)?;socket.set_write_timeout(Some(std::time::Duration::from_millis(20)))?;let handle=app.handle().clone();
            std::thread::spawn(move||{let mut bytes=[0;16384];loop{if let Ok((length,peer))=socket.recv_from(&mut bytes){
                if &bytes[..length]==b"capture-status" {if let Some(path)=peer.as_pathname()&&path.parent()==typerelay_client::panel_ipc::PanelIpc::directory().ok().as_deref()&&path.file_name().is_some_and(|name|name.to_string_lossy().starts_with("capture-status-")){let result=handle.try_state::<std::sync::Arc<observation::Observation>>().and_then(|state|state.diagnostics().ok());if let Some(value)=result&&let Ok(bytes)=serde_json::to_vec(&value){let _=socket.send_to(&bytes,path);}}continue;}
                if let Ok(prompt)=serde_json::from_slice::<typerelay_client::panel_ipc::Prompt>(&bytes[..length]) {
                    let prepared=(||->Result<_>{ anyhow::ensure!(!handle.state::<Runtime>().prompting.load(Ordering::SeqCst)&&!handle.state::<Runtime>().busy.load(Ordering::SeqCst),"Finish or cancel the current template first"); let target=platform::Target::capture()?;anyhow::ensure!(target.address==prompt.target,"Original window changed");typerelay_client::panel_ipc::PanelIpc::insert(typerelay_client::panel_ipc::Request{clock:None,generation:Some(prompt.generation),hit:prompt.hit.clone(),target:prompt.target.clone(),created_ms:prompt.created_ms,values:Default::default(),erase:prompt.erase,prepare:true,confirm_enter:false})?;anyhow::ensure!(target.focused()?,"Original window changed");Ok(target) })();
                    let app=handle.clone();let _=handle.run_on_main_thread(move||match prepared { Ok(target)=>{let state=app.state::<Runtime>();*state.target.lock().unwrap()=Some(target);*state.prompt_hit.lock().unwrap()=Some(prompt.hit);*state.confirm_enter.lock().unwrap()=prompt.confirm_enter;Runtime::open(&app,false);state.prompting.store(true,Ordering::SeqCst);},Err(error)=>{let _=app.emit("panel-error",error.to_string());} });
                } else {let quit=&bytes[..length]==b"quit";let app=handle.clone();let _=handle.run_on_main_thread(move||if quit{Runtime::quit(&app);}else{Runtime::open(&app,false);});}
            }}});
        }
        if std::env::args().any(|a|a=="--tui"){platform::open_tui(None)?;}
        else if !std::env::args().any(|a|a=="--background"){
            #[cfg(target_os="macos")]
            Runtime::open(app.handle(),missing_permissions);
            #[cfg(not(target_os="macos"))]
            Runtime::open(app.handle(),!Runtime::capture_supported());
        }
        Ok(())
    }).on_window_event(|window,event|{ if window.label() != "panel" { return; } match event {
        tauri::WindowEvent::CloseRequested{api,..}=>{api.prevent_close();dismiss(window.app_handle().clone(),None);},
        tauri::WindowEvent::Focused(false)if Runtime::hide_on_focus_loss() && !window.app_handle().state::<Runtime>().busy.load(Ordering::SeqCst) && !window.app_handle().state::<Runtime>().settings.load(Ordering::SeqCst) && !window.app_handle().state::<Runtime>().prompting.load(Ordering::SeqCst)=> {dismiss(window.app_handle().clone(),None);},_=>()
    }}).invoke_handler(tauri::generate_handler![suggestions,initialize,panel_titlebar,native_ai,search,launcher_lists,personal_status,personal_abbreviation,insert,copy_snippet,prepare_template,set_prompt_view,set_settings_view,dismiss,notify,sync_now,save_settings,connect,cancel_connect,disconnect,libraries,merge_destinations,merge_library,conflicts,resolve_conflict,recovery,export_recovery,dismiss_recovery,enroll,open_accessibility_settings,open_input_monitoring_settings,open_notification_settings,open_tui,open_web_app]).build(tauri::generate_context!());
    match result {Ok(app)=>app.run(|handle,event|{#[cfg(target_os="linux")]if matches!(event,tauri::RunEvent::Exit|tauri::RunEvent::ExitRequested{..}){handle.state::<Runtime>().stop_engine();}if matches!(event,tauri::RunEvent::Exit)&&let Some(runtime)=handle.try_state::<Runtime>(){let _=typerelay_client::native_ai::NativeAi::release(&runtime.root);}}),Err(error)=>{eprintln!("TypeRelay panel: {error}");std::process::exit(1);}}
}

#[cfg(all(test,target_os="linux"))]
mod tests {
    #[test]
    fn omarchy_titlebar_requires_the_floating_tagged_panel_and_an_enabled_bar() {
        use serde_json::json;
        let mut window=json!({"pid":std::process::id(),"address":"0x123","floating":true,"fullscreen":0,"tags":["omarchy-titlebar*"]});
        let visible=|window:&serde_json::Value,enabled:bool|super::Runtime::omarchy_titlebar(|command|Ok(match command {
            "activewindow"=>window.clone(),
            "getoption plugin:hyprbars:enabled"=>json!({"bool":enabled}),
            "getoption plugin:hyprbars:workspace_tag"=>json!({"str":"omarchy-titlebar"}),
            "getoption plugin:hyprbars:bar_height"=>json!({"int":30}),
            "getprop address:0x123 decorate"=>json!({"decorate":true}),
            "decorations address:0x123"=>json!([{"decorationName":"Hyprbar"}]),
            _=>panic!("unexpected titlebar query {command}"),
        })).unwrap();
        assert!(visible(&window,true));
        assert!(!visible(&window,false));
        for (key,value) in [("floating",json!(false)),("fullscreen",json!(2)),("pid",json!(0)),("tags",json!([])),("tags",json!(["omarchy-titlebar","pip*"]))] {
            let original=window[key].take();
            window[key]=value;
            assert!(!visible(&window,true));
            window[key]=original;
        }
    }
    #[test]
    fn busy_linux_setup_leaves_the_engine_running() {
        let runtime=super::Runtime::default();
        assert!(runtime.begin_linux_setup(false));
        *runtime.engine.lock().unwrap()=Some(std::process::Command::new("sleep").arg("30").spawn().unwrap());
        let accepted=runtime.begin_linux_setup(true);
        let still_running=runtime.engine.lock().unwrap().as_mut().is_some_and(|engine| engine.try_wait().is_ok_and(|status| status.is_none()));
        runtime.stop_engine();
        assert!(!accepted);
        assert!(still_running);
    }

    #[cfg(target_os="linux")]
    #[test]
    fn input_notifications_require_persistence_and_sustained_recovery() {
        let start=std::time::Instant::now();let mut transition=None;let mut notified=false;
        let mut sample=|seconds,healthy|super::Runtime::input_notice(healthy,&mut transition,&mut notified,start+std::time::Duration::from_secs(seconds));
        assert!(!sample(0,false));assert!(!sample(5,false));assert!(!sample(5,true));
        // A new unhealthy interval must last six seconds, regardless of error text.
        assert!(!sample(7,false));assert!(!sample(12,false));assert!(sample(13,false));assert!(!sample(20,false));
        assert!(!sample(21,true));assert!(!sample(26,true));assert!(!sample(26,false));assert!(!sample(32,false));
        assert!(!sample(33,true));assert!(!sample(39,true));assert!(!sample(40,false));assert!(sample(46,false));
    }
    #[cfg(target_os="linux")]
    #[test]
    fn changing_input_errors_do_not_reset_or_repeat_notifications() {
        let start=std::time::Instant::now();let mut transition=None;let mut notified=false;let mut notices=vec![];
        for (seconds,state,message) in [(0,"unavailable","Worker unavailable"),(2,"degraded","Activating keyboard"),(4,"degraded","Release held keys"),(6,"unavailable","Worker unavailable"),(8,"degraded","Activating keyboard")] {
            if super::Runtime::input_notice(state=="ready",&mut transition,&mut notified,start+std::time::Duration::from_secs(seconds)) { notices.push(message); }
        }
        assert_eq!(notices,vec!["Worker unavailable"]);
    }

    use super::*;
    #[test]
    fn search_panel_ignores_compositor_focus_loss() { assert!(!Runtime::hide_on_focus_loss()); }
	#[test]
	fn desktop_callback_is_selected_from_instance_arguments(){let args=vec!["typerelay-panel".into(),"typerelay://oauth/callback?code=one&state=two".into()];assert_eq!(Runtime::callback_argument(&args),Some("typerelay://oauth/callback?code=one&state=two"));}
}

#[cfg(test)]
mod generation_tests {
    #[test]
    fn completed_sync_changes_only_publish_once_even_with_unchanged_status_text() {
        let temp=tempfile::tempdir().unwrap();
        let runtime=super::Runtime{root:temp.path().to_owned(),..Default::default()};
        let path=temp.path().join("sync/status");
        assert!(!runtime.sync_changed());
        super::Paths::atomic_write(&path,b"Synced",false).unwrap();
        assert!(runtime.sync_changed());
        assert!(!runtime.sync_changed());
        let modified=std::fs::metadata(&path).unwrap().modified().unwrap();
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(modified+std::time::Duration::from_secs(2)).unwrap();
        assert!(runtime.sync_changed());
        assert!(!runtime.sync_changed());
    }
    #[test]
    fn dismissed_generation_cannot_dispatch_after_reopen() {
        let runtime=super::Runtime::default();
        runtime.generation.store(1,std::sync::atomic::Ordering::SeqCst);
        assert!(runtime.active_generation(1).is_ok());
        runtime.generation.store(2,std::sync::atomic::Ordering::SeqCst);
        assert!(runtime.active_generation(1).is_err());
        runtime.generation.store(3,std::sync::atomic::Ordering::SeqCst);
        assert!(runtime.active_generation(1).is_err());
        assert!(runtime.active_generation(3).is_ok());
    }
}

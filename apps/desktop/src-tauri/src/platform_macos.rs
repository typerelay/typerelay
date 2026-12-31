use anyhow::{Context,Result,ensure};
use super::Stroke;
use core_foundation::runloop::CFRunLoop;
use core_graphics::{event::{CallbackResult,CGEvent,CGEventFlags,CGEventTap,CGEventTapLocation,CGEventTapOptions,CGEventTapPlacement,CGEventType,EventField,KeyCode},event_source::{CGEventSource,CGEventSourceStateID},geometry::CGPoint};
use foreign_types::ForeignType;
use objc2_app_kit::{NSWorkspace,NSRunningApplication,NSApplicationActivationOptions};
use std::{ffi::{c_void,CString},mem,process::Command,sync::{Arc,Mutex,mpsc::{Receiver,SyncSender,sync_channel}},time::{Duration,Instant}};
use typerelay_client::{database::{DatabaseSnapshot,Watcher},settings::SettingsStore};
use typerelay_core::{Engine,Expansion,Input,FeedResult};
use typerelay_client::browser_lease::BrowserLease;
use objc2_foundation::NSObjectProtocol;
use objc2_user_notifications::UNUserNotificationCenterDelegate;
type Ref = *const c_void;
#[link(name="ApplicationServices",kind="framework")]
unsafe extern "C" {
    fn AXValueGetTypeID()->usize;
    fn AXValueCreate(kind:i32,value:Ref)->Ref;
    fn AXUIElementSetMessagingTimeout(element:Ref,seconds:f32)->i32;
    fn AXUIElementIsAttributeSettable(element:Ref,name:Ref,settable:*mut u8)->i32;
    fn AXUIElementSetAttributeValue(element:Ref,name:Ref,value:Ref)->i32;
    fn AXUIElementCopyParameterizedAttributeValue(element:Ref,name:Ref,parameter:Ref,value:*mut Ref)->i32;
}

objc2::define_class!(
    #[unsafe(super(objc2_foundation::NSObject))]
    struct NativeNotificationDelegate;
    unsafe impl NSObjectProtocol for NativeNotificationDelegate {}
    unsafe impl UNUserNotificationCenterDelegate for NativeNotificationDelegate {
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn responded(&self,_center:&objc2_user_notifications::UNUserNotificationCenter,response:&objc2_user_notifications::UNNotificationResponse,completion:&block2::DynBlock<dyn Fn()>) {
            if response.notification().request().identifier().to_string().starts_with("suggestion:"){NativeNotifications::activate_suggestion();}completion.call(());
        }

        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn present(&self,_center:&objc2_user_notifications::UNUserNotificationCenter,_notification:&objc2_user_notifications::UNNotification,completion:&block2::DynBlock<dyn Fn(objc2_user_notifications::UNNotificationPresentationOptions)>) {
            completion.call((objc2_user_notifications::UNNotificationPresentationOptions::Banner|objc2_user_notifications::UNNotificationPresentationOptions::List,));
        }
    }
);
// The delegate has no mutable state; UserNotifications calls it on its own queue.
unsafe impl Send for NativeNotificationDelegate {}
unsafe impl Sync for NativeNotificationDelegate {}
pub struct NativeNotifications;
impl NativeNotifications {
    fn suggestion_app()->&'static std::sync::OnceLock<tauri::AppHandle> {static APP:std::sync::OnceLock<tauri::AppHandle>=std::sync::OnceLock::new();&APP}
    pub fn suggestion(app:tauri::AppHandle,message:&str)->Result<()> {let _=Self::suggestion_app().set(app);Self::deliver(message,false,true)}
    fn activate_suggestion(){if let Some(app)=Self::suggestion_app().get(){let handle=app.clone();let _=app.run_on_main_thread(move||crate::observation::Observation::open(&handle));}}

    pub fn allowed()->Option<bool> {
        use objc2_user_notifications::{UNAuthorizationStatus,UNNotificationSetting,UNNotificationSettings,UNUserNotificationCenter};
        let(sender,receiver)=std::sync::mpsc::sync_channel(1);
        UNUserNotificationCenter::currentNotificationCenter().getNotificationSettingsWithCompletionHandler(&block2::RcBlock::new(move|settings:std::ptr::NonNull<UNNotificationSettings>|{let settings=unsafe{settings.as_ref()};let _=sender.send(settings.authorizationStatus()==UNAuthorizationStatus::Authorized&&settings.alertSetting()==UNNotificationSetting::Enabled);}));
        receiver.recv_timeout(Duration::from_secs(2)).ok()
    }
    pub fn open_settings()->Result<()> {let status=Command::new("/usr/bin/open").arg("x-apple.systempreferences:com.apple.preference.notifications").status()?;ensure!(status.success(),"Could not open Notifications settings");Ok(())}
    pub fn show(message:&str,error:bool)->Result<()> {Self::deliver(message,error,false)}
    fn deliver(message:&str,error:bool,suggestion:bool)->Result<()> {
        use objc2::{AnyThread,runtime::ProtocolObject};
        use objc2_foundation::{NSError,NSString};
        use objc2_user_notifications::{UNAuthorizationOptions,UNMutableNotificationContent,UNNotificationRequest,UNUserNotificationCenter};
        static DELEGATE:std::sync::OnceLock<objc2::rc::Retained<NativeNotificationDelegate>>=std::sync::OnceLock::new();
        let delegate=DELEGATE.get_or_init(||unsafe{objc2::msg_send![NativeNotificationDelegate::alloc(),init]});
        let center=UNUserNotificationCenter::currentNotificationCenter();center.setDelegate(Some(ProtocolObject::from_ref(&**delegate)));
        let(sender,receiver)=std::sync::mpsc::sync_channel(1);
        center.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert,&block2::RcBlock::new(move|granted:objc2::runtime::Bool,error:*mut NSError|{let result=if error.is_null(){Ok(granted.as_bool())}else{Err(unsafe{&*error}.localizedDescription().to_string())};let _=sender.send(result);}));
        let granted=receiver.recv_timeout(Duration::from_secs(60)).context("Notification permission request timed out")?.map_err(anyhow::Error::msg)?;
        ensure!(granted,"Enable TypeRelay notifications in System Settings → Notifications");
        let content=UNMutableNotificationContent::new();content.setTitle(&NSString::from_str(if error{"TypeRelay — Error"}else{"TypeRelay"}));content.setBody(&NSString::from_str(message));
        let request=UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&format!("{}{}",if suggestion{"suggestion:"}else{""},uuid::Uuid::new_v4())),&content,None);
        let(sender,receiver)=std::sync::mpsc::sync_channel(1);
        center.addNotificationRequest_withCompletionHandler(&request,Some(&block2::RcBlock::new(move|error:*mut NSError|{let result=if error.is_null(){Ok(())}else{Err(unsafe{&*error}.localizedDescription().to_string())};let _=sender.send(result);} )));
        receiver.recv_timeout(Duration::from_secs(10)).context("Notification delivery timed out")?.map_err(anyhow::Error::msg)
    }
}
#[link(name="ApplicationServices",kind="framework")]
unsafe extern "C" { fn AXIsProcessTrusted() -> bool; fn AXUIElementCreateApplication(pid:i32)->Ref; fn AXUIElementCopyAttributeValue(element:Ref,attribute:Ref,value:*mut Ref)->i32; fn AXUIElementPerformAction(element:Ref,action:Ref)->i32; fn AXValueGetValue(value:Ref,kind:i32,result:*mut c_void)->bool; fn CGEventSourceKeyState(source:i32,key:u16)->bool; fn CGEventKeyboardGetUnicodeString(event:core_graphics::sys::CGEventRef,max:usize,actual:*mut usize,buffer:*mut u16); }
#[link(name="IOKit",kind="framework")]
unsafe extern "C" { fn IOHIDCheckAccess(request:i32)->i32; }
#[link(name="CoreFoundation",kind="framework")]
unsafe extern "C" { fn CFStringCreateWithCString(allocator:Ref,text:*const i8,encoding:u32)->Ref; fn CFRelease(value:Ref); fn CFEqual(a:Ref,b:Ref)->bool; }
#[derive(Debug)]
struct Window(usize);
impl Drop for Window { fn drop(&mut self) { unsafe { CFRelease(self.0 as Ref); } } }
#[derive(Clone,Debug)]
pub struct Target { pid:i32, window:Arc<Window>, pub bounds:Option<(i32,i32,u32,u32)>, correction:Option<MouseCorrection> }
impl Target {
    fn insertion_focused(&self)->Result<bool> {
        match &self.correction {Some(edit)=>edit.field.focused(self),None=>self.focused()}
    }
    pub fn after_tab(&mut self) {self.correction=None;}
    pub fn input_ready()->&'static std::sync::atomic::AtomicBool {static READY:std::sync::atomic::AtomicBool=std::sync::atomic::AtomicBool::new(false);&READY}
    pub fn input_epoch()->&'static std::sync::atomic::AtomicU64 {static EPOCH:std::sync::atomic::AtomicU64=std::sync::atomic::AtomicU64::new(0);&EPOCH}
    fn attribute(app:Ref,name:&str)->Result<Ref> { unsafe { let c=CString::new(name)?; let key=CFStringCreateWithCString(std::ptr::null(),c.as_ptr(),0x08000100); let mut value=std::ptr::null(); let result=AXUIElementCopyAttributeValue(app,key,&mut value); CFRelease(key); ensure!(result==0 && !value.is_null(),"Cannot identify original window; allow TypeRelay Accessibility permission"); Ok(value) } }
    pub fn capture()->Result<Self> { unsafe { ensure!(AXIsProcessTrusted(),"Allow TypeRelay in System Settings → Privacy & Security → Accessibility"); let application=NSWorkspace::sharedWorkspace().frontmostApplication().context("No active application")?; let pid=application.processIdentifier(); ensure!(pid != std::process::id() as i32,"Choose another application first"); let app=AXUIElementCreateApplication(pid); let window=Self::attribute(app,"AXFocusedWindow"); CFRelease(app); let window=window?;
        let mut position=[0f64;2];let mut size=[0f64;2];
        let bounds=if let (Ok(p),Ok(s))=(Self::attribute(window,"AXPosition"),Self::attribute(window,"AXSize")){let valid=AXValueGetValue(p,1,position.as_mut_ptr().cast()) && AXValueGetValue(s,2,size.as_mut_ptr().cast());CFRelease(p);CFRelease(s);if valid{Some((position[0] as i32,position[1] as i32,size[0] as u32,size[1] as u32))}else{None}}else{None};
        Ok(Self{pid,window:Arc::new(Window(window as usize)),bounds,correction:None}) } }
    pub fn restore(&self)->Result<()> { unsafe { let application=NSRunningApplication::runningApplicationWithProcessIdentifier(self.pid).context("Original application closed")?; let name=CString::new("AXRaise")?; let action=CFStringCreateWithCString(std::ptr::null(),name.as_ptr(),0x08000100); let result=AXUIElementPerformAction(self.window.0 as Ref,action); CFRelease(action); ensure!(result==0,"Original window is unavailable"); #[allow(deprecated)] let _=application.activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps); } for _ in 0..40 { if self.focused()? { return Ok(()); } std::thread::sleep(std::time::Duration::from_millis(15)); } anyhow::bail!("Could not restore original window; use Copy") }
    pub fn focused(&self)->Result<bool> { unsafe { if NSWorkspace::sharedWorkspace().frontmostApplication().map(|app|app.processIdentifier()) != Some(self.pid) {return Ok(false);} let app=AXUIElementCreateApplication(self.pid); let current=Self::attribute(app,"AXFocusedWindow"); CFRelease(app); let current=current?; let equal=CFEqual(current,self.window.0 as Ref); CFRelease(current); Ok(equal) } }
}
pub fn keys_down()->bool { [56,60,59,62,58,61,55,54,36,76,43,KeyCode::TAB].iter().any(|key|unsafe{CGEventSourceKeyState(1,*key)}) }
pub fn fallback_allowed()->bool { NSWorkspace::sharedWorkspace().frontmostApplication().is_some_and(|app|app.processIdentifier()==std::process::id() as i32) }
pub fn accessibility(prompt:bool)->bool { let trusted=unsafe{AXIsProcessTrusted()};if !trusted&&prompt{let _=enigo::Enigo::new(&enigo::Settings::default());}trusted }
pub fn input_monitoring(prompt:bool)->bool { let _=prompt;unsafe{IOHIDCheckAccess(1)==0} }
pub fn open_accessibility_settings()->Result<()> { let status=Command::new("/usr/bin/open").arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility").status()?;ensure!(status.success(),"Could not open Accessibility settings");Ok(()) }
pub fn open_input_monitoring_settings()->Result<()> { let status=Command::new("/usr/bin/open").arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent").status()?;ensure!(status.success(),"Could not open Input Monitoring settings");Ok(()) }
pub fn open_url(url:&str)->Result<()> { let status=Command::new("/usr/bin/open").arg(url).status()?;ensure!(status.success(),"Could not open link");Ok(()) }
pub fn open_tui(args:&[&std::ffi::OsStr])->Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let executable=std::env::current_exe()?.with_file_name("typerelay-tui");
    ensure!(executable.is_file(),"TypeRelay TUI is missing from this application");
    if args.is_empty() {
        let status=Command::new("/usr/bin/open").arg(executable).status()?;
        ensure!(status.success(),"Could not open TypeRelay TUI");
        return Ok(());
    }
    // Terminal opens .command documents in a TTY. LaunchServices cannot give a CLI executable its arguments.
    let script=std::env::temp_dir().join(format!("TypeRelay-{}.command",uuid::Uuid::new_v4()));
    typerelay_client::editor::Paths::atomic_write(&script,&tui_command(&executable,args),true)?;
    let result=(|| -> Result<()> {
        std::fs::set_permissions(&script,std::fs::Permissions::from_mode(0o700))?;
        let status=Command::new("/usr/bin/open").args(["-b","com.apple.Terminal"]).arg(&script).status()?;
        ensure!(status.success(),"Could not open TypeRelay TUI in Terminal");
        Ok(())
    })();
    if result.is_err() { let _=std::fs::remove_file(script); }
    result
}
fn tui_command(executable:&std::path::Path,args:&[&std::ffi::OsStr])->Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    let mut script=b"#!/bin/sh\n/bin/rm -f -- \"$0\"\nexec".to_vec();
    for argument in std::iter::once(executable.as_os_str()).chain(args.iter().copied()) {
        script.extend_from_slice(b" '");
        for byte in argument.as_bytes() {
            if *byte==b'\'' { script.extend_from_slice(b"'\\''"); } else { script.push(*byte); }
        }
        script.push(b'\'');
    }
    script.push(b'\n');
    script
}
#[cfg(test)]
#[test]
fn tui_command_passes_literal_arguments_and_removes_itself() {
    use std::{ffi::OsStr,path::Path};
    let temp=tempfile::tempdir().unwrap();
    let script=temp.path().join("Type Relay.command");
    let value="path with 'quotes', $HOME and $(printf oops)\nnew line";
    std::fs::write(&script,tui_command(Path::new("/bin/echo"),&[OsStr::new(value)])).unwrap();
    let output=Command::new("/bin/sh").arg(&script).output().unwrap();
    assert!(output.status.success());
    assert_eq!(output.stdout,format!("{value}\n").as_bytes());
    assert!(!script.exists());
}
pub fn insert(target:&Target,erase:usize,stroke:Stroke,current:impl Fn()->bool)->Result<()> {
    let source=CGEventSource::new(CGEventSourceStateID::Private).map_err(|_|anyhow::anyhow!("Cannot create keyboard event source; allow TypeRelay Accessibility permission"))?;
    let event=|key,down,flags|->Result<CGEvent>{
        let event=CGEvent::new_keyboard_event(source.clone(),key,down).map_err(|_|anyhow::anyhow!("Cannot create keyboard event"))?;
        event.set_flags(flags|CGEventFlags::CGEventFlagNonCoalesced);
        event.set_location(CGPoint::new(-27469.,0.));
        Ok(event)
    };
    let post=|event:CGEvent| { event.post_to_pid(target.pid); std::thread::sleep(Duration::from_millis(2)); };
    let flags=CGEventFlags::empty();
    let events=match stroke {
        Stroke::Paste=>{
            let command=CGEventFlags::CGEventFlagCommand;
            vec![event(KeyCode::COMMAND,true,command)?,event(KeyCode::ANSI_V,true,command)?,event(KeyCode::ANSI_V,false,command)?,event(KeyCode::COMMAND,false,flags)?]
        },
        Stroke::Enter | Stroke::Tab=>{
            let key=if stroke==Stroke::Tab {KeyCode::TAB} else {KeyCode::RETURN};
            vec![event(key,true,flags)?,event(key,false,flags)?]
        },
    };
    let epoch=Target::input_epoch().load(std::sync::atomic::Ordering::SeqCst);
    if erase>0 && let Some(edit)=&target.correction {
        ensure!(edit.expected.len()==erase && edit.offset(target,&edit.expected)==Some(erase),"Shortcut or text field changed. Nothing replaced");
    }
    let ready=||->Result<bool>{
        Ok(target.insertion_focused()? && (target.correction.is_none() || Target::input_epoch().load(std::sync::atomic::Ordering::SeqCst)==epoch) && current())
    };
    for _ in 0..erase {
        ensure!(ready()?,"Original field or input changed. Remaining actions cancelled");
        post(event(KeyCode::DELETE,true,flags)?);
        post(event(KeyCode::DELETE,false,flags)?);
    }
    ensure!(ready()?,"Original field or input changed. Remaining actions cancelled");
    for event in events {post(event);}
    Ok(())
}
pub fn release_modifiers()->Result<()> { let source=CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|_|anyhow::anyhow!("Cannot create keyboard event source"))?;for key in [KeyCode::COMMAND,KeyCode::RIGHT_COMMAND,KeyCode::SHIFT,KeyCode::RIGHT_SHIFT,KeyCode::CONTROL,KeyCode::RIGHT_CONTROL,KeyCode::OPTION,KeyCode::RIGHT_OPTION]{let event=CGEvent::new_keyboard_event(source.clone(),key,false).map_err(|_|anyhow::anyhow!("Cannot create keyboard event"))?;event.set_flags(CGEventFlags::empty());event.post(CGEventTapLocation::HID);}Ok(()) }

struct DeferredEvent { key:u16,down:bool,flags:CGEventFlags,text:Vec<u16>,repeat:i64,keyboard:i64 }
enum DeferredPhase { Capturing,Observing,Replaying,Finished }
struct DeferredState { events:Vec<DeferredEvent>,cancelled:bool,phase:DeferredPhase,confirmers:Vec<u16> }
#[derive(Clone)]
pub struct DeferredInput(Arc<Mutex<DeferredState>>);
impl DeferredInput {
    fn new()->Self {Self(Arc::new(Mutex::new(DeferredState{events:Vec::new(),cancelled:false,phase:DeferredPhase::Capturing,confirmers:Vec::new()})))}
    fn finished(&self)->bool {Arc::strong_count(&self.0)==1&&matches!(self.0.lock().unwrap().phase,DeferredPhase::Finished)}
    fn cancel(&self){self.0.lock().unwrap().cancelled=true;}
    pub fn observe(&self){let mut state=self.0.lock().unwrap();state.phase=DeferredPhase::Observing;state.cancelled=false;}
    pub fn begin(&self){let mut state=self.0.lock().unwrap();state.confirmers=[36,76].into_iter().filter(|key|unsafe{CGEventSourceKeyState(1,*key)}).collect();state.phase=DeferredPhase::Capturing;state.cancelled=false;}
    pub fn discard(&self){let mut state=self.0.lock().unwrap();state.phase=DeferredPhase::Finished;state.events.clear();}
    pub fn cancelled(&self)->bool {self.0.lock().unwrap().cancelled}
    fn capture(&self,event_type:CGEventType,event:&CGEvent)->bool {
        let mut state=self.0.lock().unwrap();if matches!(state.phase,DeferredPhase::Finished){return false;}
        if matches!(state.phase,DeferredPhase::Observing){if !matches!(event_type,CGEventType::KeyUp){state.cancelled=true;}return false;}
        let down=matches!(event_type,CGEventType::KeyDown);if !down&&!matches!(event_type,CGEventType::KeyUp){state.cancelled=true;return false;}
        let key=event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE) as u16;if state.confirmers.contains(&key){if !down{state.confirmers.retain(|confirm|*confirm!=key);}return true;}let mut text=[0u16;8];let mut length=0;unsafe{CGEventKeyboardGetUnicodeString(event.as_ptr(),text.len(),&mut length,text.as_mut_ptr());}
        if state.events.len()==4096{state.cancelled=true;Target::input_epoch().fetch_add(1,std::sync::atomic::Ordering::SeqCst);}
        state.events.push(DeferredEvent{key,down,flags:event.get_flags(),text:text[..length.min(text.len())].to_vec(),repeat:event.get_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT),keyboard:event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYBOARD_TYPE)});true
    }
    pub fn finish(&self,target:&Target,require_focus:bool)->Result<usize>{
        let result=(||->Result<usize>{
            let source=CGEventSource::new(CGEventSourceStateID::Private).map_err(|_|anyhow::anyhow!("Cannot create keyboard event source"))?;
            let mut replayed=0;
            loop {
                let events={
                    let mut state=self.0.lock().unwrap();
                    state.phase=DeferredPhase::Replaying;
                    if state.events.is_empty(){state.phase=DeferredPhase::Finished;return Ok(replayed);}
                    mem::take(&mut state.events)
                };
                for deferred in events {
                    let event=CGEvent::new_keyboard_event(source.clone(),deferred.key,deferred.down).map_err(|_|anyhow::anyhow!("Cannot replay buffered keyboard input"))?;
                    event.set_flags(deferred.flags|CGEventFlags::CGEventFlagNonCoalesced);
                    event.set_string_from_utf16_unchecked(&deferred.text);
                    event.set_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT,deferred.repeat);
                    event.set_integer_value_field(EventField::KEYBOARD_EVENT_KEYBOARD_TYPE,deferred.keyboard);
                    event.set_location(CGPoint::new(-27469.,0.));
                    if (require_focus||target.correction.is_some()) && target.insertion_focused().ok()!=Some(true){self.discard();return Ok(replayed);}
                    event.post_to_pid(target.pid);
                    replayed+=usize::from(deferred.down);
                    std::thread::sleep(Duration::from_millis(2));
                }
            }
        })();
        if result.is_err(){self.0.lock().unwrap().phase=DeferredPhase::Finished;}
        result
    }
}
pub struct ExpansionRequest { pub target:Target,pub expansion:Expansion,pub released:Receiver<()>,pub confirm_enter:bool,pub deferred:DeferredInput }
struct ExpansionState { reloads:Watcher<(Option<typerelay_core::Snapshot>,Option<String>)>,engine:Engine,target:Option<Target>,sender:SyncSender<ExpansionRequest>,release:Option<(u16,SyncSender<()>)>,deferred:Option<DeferredInput>,suppress_right_up:bool }
impl ExpansionState {
    fn click(&mut self)->bool {
        let Some((text,cursor))=self.engine.pending() else{return false};
        let Some(target)=&mut self.target else{return false};
        if target.correction.is_none() {
            let Ok(field)=CursorTarget::editable(target,0.02) else{return false};
            let Ok([caret,0])=field.range() else{return false};
            let start=caret-cursor as isize;
            if start<0{return false;}
            target.correction=Some(MouseCorrection{field:Arc::new(field),start,after_click:false,expected:String::new()});
        }
        let edit=target.correction.as_ref().unwrap();
        let Some(offset)=edit.offset(target,text) else{return false};
        if !edit.after_click && offset!=cursor{return false;}
        target.correction.as_mut().unwrap().after_click=true;
        true
    }
    fn reconcile_click(&mut self,input:Input)->bool {
        let Some(target)=&self.target else{return false};
        let Some(edit)=&target.correction else{return true};
        let confirm=matches!(input,Input::Space|Input::Enter);
        if !edit.after_click && !confirm{return true;}
        let Some((text,cursor))=self.engine.pending() else{return false};
        let Some(offset)=edit.offset(target,text) else{return false};
        if !edit.after_click && offset!=cursor{return false;}
        let edit=self.target.as_mut().unwrap().correction.as_mut().unwrap();
        if confirm {
            if offset!=text.len(){return false;}
            edit.expected=text.to_owned();
            if matches!(input,Input::Space) {edit.expected.push(' ');}
        }
        edit.after_click=false;
        self.engine.set_cursor(offset)
    }
    fn new(directory:&std::path::Path,settings_path:std::path::PathBuf,sender:SyncSender<ExpansionRequest>)->Result<Self>{let store=DatabaseSnapshot::open(directory)?;let settings=SettingsStore::open(settings_path)?;let mut engine=Engine::new(store.snapshot.clone());engine.set_prefix(&settings.settings.trigger_prefix).map_err(anyhow::Error::msg)?;
        // SQLite snapshot rebuilds and settings file reads stay off the event tap; the callback only drains this channel.
        let reloads=store.watch_settings(settings);
        Ok(Self{reloads,engine,target:None,sender,release:None,deferred:None,suppress_right_up:false})}
    fn reload(&mut self){
        while let Some((snapshot,prefix))=self.reloads.try_recv(){
            if let Some(snapshot)=snapshot{self.engine.replace_snapshot(snapshot);self.target=None;}
            if let Some(prefix)=prefix{let _=self.engine.set_prefix(&prefix);self.target=None;}
        }
    }
    fn character(key:u16)->Option<char>{match key{0=>Some('a'),1=>Some('s'),2=>Some('d'),3=>Some('f'),4=>Some('h'),5=>Some('g'),6=>Some('z'),7=>Some('x'),8=>Some('c'),9=>Some('v'),11=>Some('b'),12=>Some('q'),13=>Some('w'),14=>Some('e'),15=>Some('r'),16=>Some('y'),17=>Some('t'),18=>Some('1'),19=>Some('2'),20=>Some('3'),21=>Some('4'),22=>Some('6'),23=>Some('5'),24=>Some('='),25=>Some('9'),26=>Some('7'),27=>Some('-'),28=>Some('8'),29=>Some('0'),30=>Some(']'),31=>Some('o'),32=>Some('u'),33=>Some('['),34=>Some('i'),35=>Some('p'),37=>Some('l'),38=>Some('j'),39=>Some('\''),40=>Some('k'),41=>Some(';'),42=>Some('\\'),43=>Some(','),44=>Some('/'),45=>Some('n'),46=>Some('m'),47=>Some('.'),50=>Some('`'),_=>None}}
    fn input(event:&CGEvent,key:u16)->Input{match key{51=>Input::Backspace,117=>Input::Delete,123=>Input::Left,124=>Input::Right,49=>Input::Space,36|76=>Input::Enter,_=>{let mut buffer=[0u16;8];let mut length=0;unsafe{CGEventKeyboardGetUnicodeString(event.as_ptr(),buffer.len(),&mut length,buffer.as_mut_ptr());}let value=String::from_utf16_lossy(&buffer[..length.min(buffer.len())]);let mut characters=value.chars();let character=characters.next().or_else(||Self::character(key));let Some(character)=character else{return Input::Cancel;};if characters.next().is_some(){Input::Cancel}else{Input::Character(character)}}}}
    fn event(&mut self,event_type:CGEventType,event:&CGEvent)->bool {
        if (event.location().x+27469.).abs()<0.001{return false;}
        if self.deferred.as_ref().is_some_and(DeferredInput::finished){self.deferred=None;}
        let key=event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE) as u16;
        if matches!(event_type,CGEventType::KeyUp){
            if key==124&&self.suppress_right_up{self.suppress_right_up=false;return true;}
            if self.release.as_ref().is_some_and(|(confirm,_)|*confirm==key)&&let Some((_,release))=self.release.take(){let _=release.try_send(());return key!=KeyCode::SPACE;}
            if let Some(deferred)=&self.deferred{return deferred.capture(event_type,event);}
            return false;
        }
        if key!=KeyCode::SPACE&&self.release.as_ref().is_some_and(|(confirm,_)|*confirm==key){return true;}
        if key==124&&self.suppress_right_up{if event.get_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT)==0{return true;}self.suppress_right_up=false;self.engine.feed(Input::Cancel);self.target=None;}
        if let Some(deferred)=&self.deferred {if matches!(event_type,CGEventType::KeyDown){let captured=deferred.capture(event_type,event);if !captured{Target::input_epoch().fetch_add(1,std::sync::atomic::Ordering::SeqCst);}return captured;}deferred.cancel();}
        Target::input_epoch().fetch_add(1,std::sync::atomic::Ordering::SeqCst);
        if matches!(event_type,CGEventType::LeftMouseDown) && self.deferred.is_none() && self.click(){return false;}
        if !matches!(event_type,CGEventType::KeyDown){self.engine.feed(Input::Cancel);self.target=None;return false;}
		if BrowserLease::active(){self.engine.feed(Input::Cancel);self.target=None;return false;}
        self.reload();
        if matches!(key,36|76|49)&&event.get_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT)!=0{self.engine.feed(Input::Cancel);self.target=None;return false;}
        let modifiers=event.get_flags();
        if modifiers.intersects(CGEventFlags::CGEventFlagCommand|CGEventFlags::CGEventFlagControl|CGEventFlags::CGEventFlagAlternate|CGEventFlags::CGEventFlagShift|CGEventFlags::CGEventFlagAlphaShift){self.engine.feed(Input::Cancel);self.target=None;return false;}
        let input=Self::input(event,key);
        if matches!(input,Input::Character(character)if character==self.engine.prefix()){self.target=Target::capture().ok();}
        if !self.reconcile_click(input){self.engine.feed(Input::Cancel);self.target=None;return false;}
        let result=if key==124&&event.get_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT)!=0{self.engine.feed_repeated_event(input)}else{self.engine.feed_event(input)};
        let matched_enter=matches!(input,Input::Enter)&&matches!(result,FeedResult::Expand(_));
        if matches!(result,FeedResult::Suppress){self.suppress_right_up=true;return true;}
        if let FeedResult::Expand(mut expansion)=result&&let Some(target)=self.target.take()&&target.focused().ok()==Some(true){if matches!(input,Input::Space){expansion.erase+=1;}let (release,released)=sync_channel(1);let deferred=DeferredInput::new();if self.sender.try_send(ExpansionRequest{target,expansion,released,confirm_enter:matches!(input,Input::Enter),deferred:deferred.clone()}).is_ok(){self.release=Some((key,release));self.deferred=Some(deferred);return matches!(input,Input::Enter);}if matches!(input,Input::Enter){self.release=Some((key,release));return true;}}
        if matched_enter {let (release,_)=sync_channel(1);self.release=Some((key,release));return true;}
        if matches!(input,Input::Cancel|Input::Space|Input::Enter){self.target=None;}
        false
    }
}
pub struct ExpansionSession;
impl ExpansionSession { pub fn start(directory:std::path::PathBuf,settings:std::path::PathBuf)->Result<Receiver<ExpansionRequest>>{let (sender,receiver)=sync_channel(1);let state=Arc::new(Mutex::new(ExpansionState::new(&directory,settings,sender)?));let (ready_sender,ready_receiver)=sync_channel(1);std::thread::spawn(move||{let failed=ready_sender.clone();let result=CGEventTap::with_enabled(CGEventTapLocation::HID,CGEventTapPlacement::TailAppendEventTap,CGEventTapOptions::Default,vec![CGEventType::KeyDown,CGEventType::KeyUp,CGEventType::LeftMouseDown,CGEventType::RightMouseDown,CGEventType::OtherMouseDown],move|_,event_type,event|{if let Ok(mut state)=state.try_lock()&&state.event(event_type,event){return CallbackResult::Drop;}CallbackResult::Keep},move||{Target::input_ready().store(true,std::sync::atomic::Ordering::SeqCst);let _=ready_sender.send(Ok(()));CFRunLoop::run_current()});Target::input_ready().store(false,std::sync::atomic::Ordering::SeqCst);if result.is_err(){let _=failed.try_send(Err(anyhow::anyhow!("Cannot monitor keyboard events; allow TypeRelay Accessibility permission")));}});ready_receiver.recv_timeout(Duration::from_secs(3)).context("macOS expansion listener did not start")??;Ok(receiver)} }

pub struct ClipboardLease { context:clipboard_rs::ClipboardContext, saved:Vec<clipboard_rs::ClipboardContent>, marker:Vec<u8>, active:bool }
impl ClipboardLease {
	pub fn publish(payload:typerelay_client::clipboard_payload::ClipboardPayload)->Result<Self> {
        use clipboard_rs::{Clipboard,ClipboardContent,ClipboardContext};
        let board=objc2_app_kit::NSPasteboard::generalPasteboard();
        let count=board.pasteboardItems().map(|items|items.count()).unwrap_or(0);
        ensure!(count<=1,"Clipboard contains multiple items; use Copy to leave them untouched until you choose to copy");
        let context=ClipboardContext::new().map_err(|e|anyhow::anyhow!("{e}"))?;
        let formats=if count==0{Vec::new()}else{context.available_formats().map_err(|e|anyhow::anyhow!("{e}"))?};
        ensure!(formats.len()<=64,"Too many clipboard formats; use Copy");
        let mut saved=Vec::new();let mut total=0;
        for format in formats {let bytes=context.get_buffer(&format).map_err(|e|anyhow::anyhow!("Cannot preserve clipboard: {e}"))?;total+=bytes.len();ensure!(total<=16*1024*1024,"Clipboard too large to preserve; use Copy");saved.push(ClipboardContent::Other(format,bytes));}
        let marker=uuid::Uuid::new_v4().to_string().into_bytes();
        let mut lease=Self{context,saved,marker,active:true};
		let mut contents=vec![ClipboardContent::Text(payload.plain),ClipboardContent::Other("com.typerelay.clipboard-owner".into(),lease.marker.clone())];if let Some(html)=payload.html{contents.push(ClipboardContent::Html(html));}if let Some(rtf)=payload.rtf{contents.push(ClipboardContent::Rtf(rtf));}if let Err(error)=lease.context.set(contents){let saved=std::mem::take(&mut lease.saved);let _=lease.context.set(saved);lease.active=false;return Err(anyhow::anyhow!("Clipboard write failed: {error}"));}
        Ok(lease)
    }
    pub fn restore(&mut self)->Result<()> {
        use clipboard_rs::Clipboard;
        if !self.active{return Ok(());}
        if self.context.get_buffer("com.typerelay.clipboard-owner").ok().as_deref()==Some(self.marker.as_slice()){self.context.set(std::mem::take(&mut self.saved)).map_err(|e|anyhow::anyhow!("Cannot restore clipboard: {e}"))?;}
        self.active=false;Ok(())
    }
}
impl Drop for ClipboardLease {fn drop(&mut self){let _=self.restore();}}

// Observation uses its own listen-only tap; accessibility calls never delay expansion.
pub struct ObservationAdapter;
impl ObservationAdapter {
    fn string(value:Ref)->String {use core_foundation::{base::TCFType,string::CFString};unsafe{CFString::wrap_under_get_rule(value.cast()).to_string()}}
    fn field()->Option<(String,String,isize)> {
        use core_foundation::{base::{CFHash,TCFType},boolean::CFBoolean};
        unsafe {
            if !AXIsProcessTrusted()||!input_monitoring(false)||IsSecureEventInputEnabled(){return None;}
            let application=NSWorkspace::sharedWorkspace().frontmostApplication()?;let pid=application.processIdentifier();if pid==std::process::id() as i32{return None;}
            let name=application.bundleIdentifier()?.to_string();if !typerelay_client::observation::Settings::supported_app(&name){return None;}let app=AXUIElementCreateApplication(pid);let field=Target::attribute(app,"AXFocusedUIElement");CFRelease(app);let field=field.ok()?;
            let result=(||->Result<_>{
                let role=Target::attribute(field,"AXRole")?;let role_name=Self::string(role);CFRelease(role);ensure!(["AXTextField","AXTextArea"].contains(&role_name.as_str()),"Unsupported field");
                if let Ok(subrole)=Target::attribute(field,"AXSubrole"){let subtype=Self::string(subrole);CFRelease(subrole);ensure!(!subtype.contains("Secure"),"Protected field");}else{ensure!(role_name=="AXTextArea","Unknown protection state");}
                let enabled=Target::attribute(field,"AXEnabled")?;let valid=bool::from(CFBoolean::wrap_under_get_rule(enabled.cast()));CFRelease(enabled);ensure!(valid,"Disabled field");
                let focus=Target::attribute(field,"AXFocused")?;let valid=bool::from(CFBoolean::wrap_under_get_rule(focus.cast()));CFRelease(focus);ensure!(valid,"Unfocused field");
                let range=Target::attribute(field,"AXSelectedTextRange")?;let mut selected=[0isize;2];let valid=AXValueGetValue(range,4,selected.as_mut_ptr().cast());CFRelease(range);ensure!(valid&&selected[1]==0,"Unknown caret");
                // Electron/contenteditable fields accept typing without exposing a writable AXValue.
                Ok((format!("{pid}:{}",CFHash(field.cast())),name,selected[0]))
            })().ok();CFRelease(field);result
        }
    }
    fn native_context(app_handle:&tauri::AppHandle)->Option<typerelay_client::observation::CaptureContext>{
        use typerelay_client::observation::{CaptureContext,CaptureSource,Protection};use core_foundation::base::CFHash;
        unsafe{
            if !AXIsProcessTrusted()||!input_monitoring(false){return None;}
            let application=NSWorkspace::sharedWorkspace().frontmostApplication()?;let pid=application.processIdentifier();if pid==std::process::id() as i32{return None;}
            let app_name=application.bundleIdentifier()?.to_string();if !typerelay_client::observation::Settings::supported_app(&app_name)||app_name=="com.apple.loginwindow"{return None;}
            let app=AXUIElementCreateApplication(pid);let window=Target::attribute(app,"AXFocusedWindow").ok();let field=Target::attribute(app,"AXFocusedUIElement").ok();CFRelease(app);
            let window_id=window.map(|window|{let id=CFHash(window.cast());CFRelease(window);id.to_string()}).or_else(||Self::native_window(pid).map(|id|id.to_string()))?;
            let mut protection=if IsSecureEventInputEnabled(){Protection::Protected}else{Protection::Unknown};
            if let Some(field)=field{if let Ok(role)=Target::attribute(field,"AXSubrole"){if Self::string(role).contains("Secure"){protection=Protection::Protected;}CFRelease(role);}CFRelease(field);}
            // Carbon input-source properties assert the main queue on macOS 27.
            // Wait for this one request so a busy main thread cannot accumulate callbacks.
            let(sender,receiver)=sync_channel(1);
            app_handle.run_on_main_thread(move||{
                let source=TISCopyCurrentKeyboardInputSource();if source.is_null(){let _=sender.send(None);return;}let id=TISGetInputSourceProperty(source,kTISPropertyInputSourceID);let kind=TISGetInputSourceProperty(source,kTISPropertyInputSourceType);let layout=if id.is_null(){String::new()}else{Self::string(id)};let ime=!kind.is_null()&&Self::string(kind).contains("InputMode");CFRelease(source);
                let _=sender.send(Some((layout,ime)));
            }).ok()?;
            let(layout,ime)=receiver.recv().ok()??;
            Some(CaptureContext{app:app_name,window:format!("{pid}:{window_id}"),protection,active:!IsSecureEventInputEnabled(),layout,ime:ime.then_some("macOS input method".into()),authority:if ime{CaptureSource::Ime}else{CaptureSource::Keyboard},..Default::default()})
        }
    }
    fn native_window(pid:i32)->Option<i32>{
        use core_foundation::{base::TCFType,string::CFString};unsafe{let list=CGWindowListCopyWindowInfo(17,0);if list.is_null(){return None;}let owner=CFString::new("kCGWindowOwnerPID");let number=CFString::new("kCGWindowNumber");let layer=CFString::new("kCGWindowLayer");let mut found=None;
            for index in 0..CFArrayGetCount(list).min(256){let dictionary=CFArrayGetValueAtIndex(list,index);let owner_value=CFDictionaryGetValue(dictionary,owner.as_concrete_TypeRef().cast());let layer_value=CFDictionaryGetValue(dictionary,layer.as_concrete_TypeRef().cast());let number_value=CFDictionaryGetValue(dictionary,number.as_concrete_TypeRef().cast());let(mut candidate,mut level,mut id)=(0i32,0i32,0i32);if !owner_value.is_null()&&!layer_value.is_null()&&!number_value.is_null()&&CFNumberGetValue(owner_value,3,(&mut candidate as *mut i32).cast())&&candidate==pid&&CFNumberGetValue(layer_value,3,(&mut level as *mut i32).cast())&&level==0&&CFNumberGetValue(number_value,3,(&mut id as *mut i32).cast()){found=Some(id);break;}}
            CFRelease(list);found}
    }
    pub fn start(state:Arc<crate::observation::Observation>) {
        use typerelay_client::observation::{Edit,Event};use std::sync::atomic::Ordering;
        let(sender,receiver)=sync_channel(128);let capture=state.clone();let running=Arc::new(std::sync::atomic::AtomicBool::new(false));let monitored=running.clone();
        std::thread::spawn(move||{
            let mut previous=None;let mut epoch=0;let mut native_previous=None::<typerelay_client::observation::CaptureContext>;let mut native_generation=0;let mut native_sequence=0;
            loop {
                // Keys wake this loop at once; the idle tick only notices focus changes, so it need not poll accessibility 40 times a second.
                // A key that reveals a focus change stamps the boundary with its own time, or the observer drops the key as out of order.
                let raw=receiver.recv_timeout(Duration::from_millis(500)).ok();
                if !state.enabled.load(Ordering::SeqCst){previous=None;continue;}
                if !monitored.load(Ordering::SeqCst){previous=None;state.safety(false);state.status("Permission needed: Input Monitoring; restart Typerelay after granting access");continue;}
                let current_epoch=state.epoch.load(Ordering::SeqCst);if epoch!=current_epoch{previous=None;epoch=current_epoch;}
                if state.native(){
                    use typerelay_client::observation::{CaptureHealth,CaptureSource,Edit,Protection};
                    if let Some(mut context)=Self::native_context(&state.app){
                        if native_previous.as_ref().is_none_or(|old|old.app!=context.app||old.window!=context.window||old.layout!=context.layout){if let Some(old)=&native_previous{native_sequence+=1;state.native_event(old.clone(),CaptureSource::Keyboard,native_sequence,if old.layout==context.layout{Edit::Boundary}else{Edit::Reset},raw.as_ref().map_or_else(crate::observation::Observation::now,|(_,at,_)|*at));}native_generation+=1;}context.generation=native_generation;
                        state.native_health(CaptureHealth{desktop:"macos".into(),layout:context.layout.clone(),ime:context.ime.clone(),app:Some(context.app.clone()),source:"keyboard".into(),blocked:if context.protection==Protection::Protected{Some("Learning paused in secure input".into())}else if context.ime.is_some(){Some("IME active: verified composition integration required".into())}else{None},at_ms:crate::observation::Observation::now(),..Default::default()});
                        if let Some((event_epoch,at,edit))=raw&&event_epoch==epoch&&crate::observation::Observation::now()-at<250{native_sequence+=1;state.native_event(context.clone(),CaptureSource::Keyboard,native_sequence,edit,at);}native_previous=Some(context);
                    }else{if let Some(old)=native_previous.take(){native_sequence+=1;state.native_event(old,CaptureSource::Keyboard,native_sequence,Edit::Reset,crate::observation::Observation::now());}state.native_health(CaptureHealth{desktop:"macos".into(),blocked:Some("Allow Accessibility and Input Monitoring, then focus an allowed app".into()),at_ms:crate::observation::Observation::now(),..Default::default()});}
                    continue;
                }
                if raw.is_some(){std::thread::sleep(Duration::from_millis(12));}
                let current=Self::field();state.safety(current.is_some());
                if let Some((event_epoch,at,edit))=raw {
                    let stable=previous.as_ref().zip(current.as_ref()).is_some_and(|(old,new):(&(String,String,isize),&(String,String,isize))|old.0==new.0&&old.1==new.1);
                    if stable&&event_epoch==epoch&&crate::observation::Observation::now()-at<250 {
                        let (field,app,_)=current.clone().unwrap();state.feed(Event{epoch,field,app,safe:true,direct:true,edit});
                    }else{state.reset();}
                }else if previous.as_ref().zip(current.as_ref()).is_none_or(|(old,new)|old.0!=new.0||old.1!=new.1){state.reset();}
                state.status(if current.is_some(){"Active"}else if !accessibility(false)||!input_monitoring(false){"Permission needed: Accessibility and Input Monitoring"}else{"Waiting for a supported editable field"});previous=current;
            }
        });
        std::thread::spawn(move||{
            let failure=capture.clone();let active=running.clone();
            let result=CGEventTap::with_enabled(CGEventTapLocation::HID,CGEventTapPlacement::HeadInsertEventTap,CGEventTapOptions::ListenOnly,vec![CGEventType::KeyDown,CGEventType::LeftMouseDown,CGEventType::RightMouseDown,CGEventType::OtherMouseDown],move|_,kind,event|{
                if !capture.enabled.load(Ordering::SeqCst){return CallbackResult::Keep;}
                let epoch=capture.epoch.load(Ordering::SeqCst);let flags=event.get_flags();let key=event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE);
                let direct=matches!(kind,CGEventType::KeyDown)&&event.get_integer_value_field(EventField::EVENT_SOURCE_UNIX_PROCESS_ID)==0&&event.get_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT)==0&&!flags.intersects(CGEventFlags::CGEventFlagCommand|CGEventFlags::CGEventFlagControl);
                let edit=if !direct{Edit::Reset}else{match key{36|76=>Edit::Enter,48=>Edit::Boundary,51=>Edit::Backspace,123..=126|117|53=>Edit::Reset,_=>{let mut buffer=[0u16;16];let mut length=0;unsafe{CGEventKeyboardGetUnicodeString(event.as_ptr(),buffer.len(),&mut length,buffer.as_mut_ptr());}match String::from_utf16(&buffer[..length.min(buffer.len())]){Ok(text)if !text.is_empty()=>Edit::Text(text),_=>Edit::Reset}}}};
                if sender.try_send((epoch,crate::observation::Observation::now(),edit)).is_err(){capture.reset();}CallbackResult::Keep
            },move||{active.store(true,Ordering::SeqCst);CFRunLoop::run_current()});
            running.store(false,Ordering::SeqCst);
            if result.is_err(){failure.status("Permission needed: Input Monitoring; restart Typerelay after granting access");failure.reset();}
        });
    }
}
#[link(name="Carbon",kind="framework")]
unsafe extern "C" {fn IsSecureEventInputEnabled()->bool;}

#[link(name="Carbon",kind="framework")]
unsafe extern "C" {fn TISCopyCurrentKeyboardInputSource()->Ref;fn TISGetInputSourceProperty(source:Ref,key:Ref)->Ref;static kTISPropertyInputSourceID:Ref;static kTISPropertyInputSourceType:Ref;}
#[link(name="CoreGraphics",kind="framework")]
unsafe extern "C" {fn CGWindowListCopyWindowInfo(options:u32,relative:u32)->Ref;}
#[link(name="CoreFoundation",kind="framework")]
unsafe extern "C" {fn CFArrayGetCount(array:Ref)->isize;fn CFArrayGetValueAtIndex(array:Ref,index:isize)->Ref;fn CFDictionaryGetValue(dictionary:Ref,key:Ref)->Ref;fn CFNumberGetValue(number:Ref,kind:i32,value:*mut c_void)->bool;}

#[cfg(test)]
mod expansion_tests {
    use super::*;
    #[test]
    fn prompt_guard_passes_editing_then_buffers_and_cancels_without_replaying_held_enter(){let deferred=DeferredInput::new();let retained=deferred.clone();deferred.discard();assert!(!deferred.finished());drop(retained);assert!(deferred.finished());let source=CGEventSource::new(CGEventSourceStateID::HIDSystemState).unwrap();let down=CGEvent::new_keyboard_event(source.clone(),36,true).unwrap();let up=CGEvent::new_keyboard_event(source,36,false).unwrap();deferred.observe();assert!(!deferred.capture(CGEventType::KeyDown,&down));assert!(deferred.cancelled());deferred.begin();assert!(!deferred.cancelled());deferred.0.lock().unwrap().confirmers.push(36);assert!(deferred.capture(CGEventType::KeyDown,&down));assert!(deferred.capture(CGEventType::KeyUp,&up));assert!(deferred.0.lock().unwrap().events.is_empty());deferred.cancel();assert!(deferred.cancelled());deferred.discard();assert!(!deferred.capture(CGEventType::KeyDown,&down));}
    #[test]
    fn guarded_replay_discards_typeahead_when_original_window_is_unavailable() {
        let deferred=DeferredInput::new();
        let source=CGEventSource::new(CGEventSourceStateID::Private).unwrap();
        let event=CGEvent::new_keyboard_event(source,KeyCode::ANSI_A,true).unwrap();
        assert!(deferred.capture(CGEventType::KeyDown,&event));
        let window=unsafe{CFStringCreateWithCString(std::ptr::null(),c"Unavailable test window".as_ptr(),0x08000100)};
        assert!(!window.is_null());
        let target=Target{pid:std::process::id() as i32,window:Arc::new(Window(window as usize)),bounds:None,correction:None};
        assert_eq!(deferred.finish(&target,true).unwrap(),0);
        assert!(deferred.finished());
    }
    #[test]
    fn held_right_from_suppressed_boundary_cancels_and_forwards_its_release() {
        let directory=tempfile::tempdir().unwrap();let (sender,_)=sync_channel(1);let mut state=ExpansionState::new(&directory.path().join("snippets"),directory.path().join("settings.yml"),sender).unwrap();
        state.engine=Engine::new(typerelay_core::Snapshot::new(vec![typerelay_core::Snippet{trigger:"apr".into(),replacement:"Corrected".into()}]).unwrap());
        for c in ";xpr".chars(){state.engine.feed(Input::Character(c));}
        for _ in 0..3{state.engine.feed(Input::Left);}
        state.engine.feed(Input::Delete);state.engine.feed(Input::Character('a'));state.engine.feed(Input::Right);state.engine.feed(Input::Right);
        assert!(matches!(state.engine.feed_event(Input::Right),FeedResult::Suppress));state.suppress_right_up=true;
        let source=CGEventSource::new(CGEventSourceStateID::HIDSystemState).unwrap();let repeat=CGEvent::new_keyboard_event(source.clone(),124,true).unwrap();repeat.set_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT,1);
        assert!(!state.event(CGEventType::KeyDown,&repeat));assert!(!state.suppress_right_up);assert!(state.engine.feed(Input::Space).is_none());
        let up=CGEvent::new_keyboard_event(source,124,false).unwrap();assert!(!state.event(CGEventType::KeyUp,&up));
    }
    #[test]
    fn released_boundary_repeat_stays_buffered_during_pending_expansion() {
        let directory=tempfile::tempdir().unwrap();let (sender,_)=sync_channel(1);let mut state=ExpansionState::new(&directory.path().join("snippets"),directory.path().join("settings.yml"),sender).unwrap();
        state.suppress_right_up=true;let deferred=DeferredInput::new();state.deferred=Some(deferred.clone());
        let source=CGEventSource::new(CGEventSourceStateID::HIDSystemState).unwrap();let repeat=CGEvent::new_keyboard_event(source.clone(),124,true).unwrap();repeat.set_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT,1);
        assert!(state.event(CGEventType::KeyDown,&repeat));assert!(!state.suppress_right_up);
        let up=CGEvent::new_keyboard_event(source,124,false).unwrap();assert!(state.event(CGEventType::KeyUp,&up));let captured=deferred.0.lock().unwrap();assert_eq!(captured.events.len(),2);assert!(captured.events[0].down);assert!(!captured.events[1].down);
    }
    #[test]
    fn return_release_does_not_accept_keypad_release_or_forward_repeats(){let directory=tempfile::tempdir().unwrap();let (sender,_)=sync_channel(1);let mut state=ExpansionState::new(&directory.path().join("snippets"),directory.path().join("settings.json"),sender).unwrap();let (release,released)=sync_channel(1);state.release=Some((36,release));let source=CGEventSource::new(CGEventSourceStateID::HIDSystemState).unwrap();let event=CGEvent::new_keyboard_event(source.clone(),36,true).unwrap();assert!(matches!(ExpansionState::input(&event,36),Input::Enter));assert!(matches!(ExpansionState::input(&event,76),Input::Enter));assert!(state.event(CGEventType::KeyDown,&event));let keypad=CGEvent::new_keyboard_event(source.clone(),76,false).unwrap();assert!(!state.event(CGEventType::KeyUp,&keypad));assert!(released.try_recv().is_err());let up=CGEvent::new_keyboard_event(source,36,false).unwrap();assert!(state.event(CGEventType::KeyUp,&up));assert!(released.try_recv().is_ok());}
}

#[derive(Clone,Debug)]
struct MouseCorrection { field:Arc<CursorTarget>,start:isize,after_click:bool,expected:String }
impl MouseCorrection {
    fn offset(&self,target:&Target,text:&str)->Option<usize> {
        if !self.field.focused(target).ok()? {return None;}
        let [caret,0]=self.field.range().ok()? else{return None};
        let offset=usize::try_from(caret-self.start).ok()?;
        if !(1..=text.len()).contains(&offset) || self.field.range_text([self.start,text.len() as isize]).ok()?!=text {return None;}
        Some(offset)
    }
}

#[derive(Debug)]
pub struct CursorTarget { field:Window, writable:bool }
impl CursorTarget {
    fn value(&self,name:&str)->Result<core_foundation::base::CFType> {
        use core_foundation::base::TCFType;
        Ok(unsafe{core_foundation::base::CFType::wrap_under_create_rule(Target::attribute(self.field.0 as Ref,name)?)})
    }
    fn range(&self)->Result<[isize;2]> {
        use core_foundation::base::TCFType;
        let value=self.value("AXSelectedTextRange")?;let mut range=[0isize;2];
        ensure!(value.type_of()==unsafe{AXValueGetTypeID()}&&unsafe{AXValueGetValue(value.as_CFTypeRef(),4,range.as_mut_ptr().cast())}&&range[0]>=0&&range[1]>=0,"Unreadable text selection");Ok(range)
    }
    fn string(value:&core_foundation::base::CFType)->Result<String> {
        use core_foundation::{base::TCFType,string::CFString};
        ensure!(value.type_of()==CFString::type_id(),"Text attribute is not a string");
        let value=unsafe{CFString::wrap_under_get_rule(value.as_CFTypeRef().cast())};ensure!(value.char_len()<=1_048_576,"Accessible text is too large");Ok(value.to_string())
    }
    fn range_text(&self,range:[isize;2])->Result<String> {
        use core_foundation::{base::{CFType,TCFType},string::CFString};
        let parameter=unsafe{AXValueCreate(4,range.as_ptr().cast())};ensure!(!parameter.is_null(),"Cannot create text range");let parameter=unsafe{CFType::wrap_under_create_rule(parameter)};
        let name=CFString::new("AXStringForRange");let mut result=std::ptr::null();
        let status=unsafe{AXUIElementCopyParameterizedAttributeValue(self.field.0 as Ref,name.as_CFTypeRef(),parameter.as_CFTypeRef(),&mut result)};
        ensure!(status==0&&!result.is_null(),"Cannot read the requested text range");
        Self::string(&unsafe{CFType::wrap_under_create_rule(result)})
    }
    fn text(&self,range:[isize;2])->Result<String> {
        if let Ok(text)=self.range_text(range){return Ok(text);}
        let value=Self::string(&self.value("AXValue")?)?;let units:Vec<_>=value.encode_utf16().collect();let start=usize::try_from(range[0])?;let end=start.checked_add(usize::try_from(range[1])?).context("Text range overflow")?;
        Ok(String::from_utf16(units.get(start..end).context("Text range changed")?)?)
    }
    pub fn focused(&self,target:&Target)->Result<bool> {
        if !target.focused()?||unsafe{IsSecureEventInputEnabled()}{return Ok(false);}
        let app=Window(unsafe{AXUIElementCreateApplication(target.pid)} as usize);unsafe{AXUIElementSetMessagingTimeout(app.0 as Ref,0.1);}
        let field=Window(Target::attribute(app.0 as Ref,"AXFocusedUIElement")? as usize);Ok(unsafe{CFEqual(field.0 as Ref,self.field.0 as Ref)})
    }
    fn editable(target:&Target,timeout:f32)->Result<Self> {
        ensure!(!unsafe{IsSecureEventInputEnabled()},"Protected input");
        let app=Window(unsafe{AXUIElementCreateApplication(target.pid)} as usize);unsafe{AXUIElementSetMessagingTimeout(app.0 as Ref,timeout);}
        let field=Window(Target::attribute(app.0 as Ref,"AXFocusedUIElement")? as usize);let this=Self{field,writable:false};unsafe{AXUIElementSetMessagingTimeout(this.field.0 as Ref,timeout);}
        let role=Self::string(&this.value("AXRole")?)?;ensure!(["AXTextArea","AXTextField"].contains(&role.as_str()),"Unsupported text control");
        if let Ok(subrole)=this.value("AXSubrole"){ensure!(!Self::string(&subrole)?.contains("Secure"),"Protected text control");}
        else {ensure!(role=="AXTextArea","Unknown protection state");}
        ensure!(this.focused(target)?,"Text control lost focus");
        Ok(this)
    }
    pub fn capture(target:&Target)->Option<Self> {
        use core_foundation::{base::TCFType,string::CFString};
        let mut this=Self::editable(target,0.1).ok()?;
        let mut settable=0u8;let name=CFString::new("AXSelectedTextRange");
        this.writable=unsafe{AXUIElementIsAttributeSettable(this.field.0 as Ref,name.as_CFTypeRef(),&mut settable)}==0&&settable!=0;
        Some(this)
    }
    pub fn position(&self,target:&Target,text:&str,cursor:&typerelay_core::template::Cursor,current:impl Fn()->bool)->Result<bool> {
        use core_foundation::{base::{CFType,TCFType},string::CFString};
        ensure!(current()&&self.focused(target)?,"Text inserted; original text field lost focus. Cursor unchanged");
        if !self.writable{return Ok(false);}
        let prefix=cursor.prefix(text).context("Cursor metadata does not match pasted text")?;let length=isize::try_from(text.encode_utf16().count())?;
        let range=match self.range(){Ok(range)=>range,Err(_)=>return Ok(false)};
        ensure!(range[1]==0&&range[0]>=length,"Text inserted; selection changed. Cursor unchanged");let inserted=[range[0]-length,length];
        let actual=match self.text(inserted){Ok(text)=>text,Err(_)=>return Ok(false)};ensure!(actual==text,"Pasted text differs from the snippet. Cursor unchanged");
        let destination=[inserted[0]+isize::try_from(prefix.encode_utf16().count())?,0];
        ensure!(self.range()?==range&&self.text(inserted)?==text&&current()&&self.focused(target)?,"Text or focus changed before cursor positioning");
        let value=unsafe{AXValueCreate(4,destination.as_ptr().cast())};ensure!(!value.is_null(),"Cannot create cursor position");let value=unsafe{CFType::wrap_under_create_rule(value)};let name=CFString::new("AXSelectedTextRange");
        // From this write onward every failure is terminal: an uncertain write must never add arrow movements.
        ensure!(unsafe{AXUIElementSetAttributeValue(self.field.0 as Ref,name.as_CFTypeRef(),value.as_CFTypeRef())}==0,"Could not set cursor position; nothing retried");
        let deadline=Instant::now()+Duration::from_millis(150);
        loop {ensure!(current()&&self.focused(target)?,"Focus changed after cursor positioning; nothing retried");if self.range()?==destination{break;}ensure!(Instant::now()<deadline,"Could not confirm cursor position; nothing retried");std::thread::sleep(Duration::from_millis(5));}
        ensure!(self.text(inserted)?==text,"Text changed during cursor positioning; nothing retried");
        if std::env::var_os("TYPERELAY_DIAGNOSTIC").is_some(){eprintln!("Cursor positioned directly (macOS)");}Ok(true)
    }
}

impl Target { pub fn position_cursor(&self,count:usize,current:impl Fn()->bool)->Result<()> {let target=self;let source=CGEventSource::new(CGEventSourceStateID::Private).map_err(|_|anyhow::anyhow!("Cannot create keyboard event source"))?;for _ in 0..count {ensure!(current()&&target.focused()?,"Text inserted; cursor positioning interrupted. Nothing retried");for down in [true,false] {let event=CGEvent::new_keyboard_event(source.clone(),KeyCode::LEFT_ARROW,down).map_err(|_|anyhow::anyhow!("Cannot create cursor event"))?;event.set_flags(CGEventFlags::CGEventFlagNonCoalesced);event.set_location(CGPoint::new(-27469.,0.));event.post_to_pid(target.pid);}std::thread::sleep(Duration::from_millis(2));}Ok(())} }

use anyhow::{Context, Result, ensure};
use super::Stroke;
use std::{cell::RefCell,path::PathBuf,sync::{Arc,mpsc::{Receiver,SyncSender,sync_channel}},os::windows::io::{OwnedHandle,FromRawHandle},time::Duration};
use typerelay_client::{database::{DatabaseSnapshot,Watcher},settings::SettingsStore};
use typerelay_core::{Engine,Expansion,Input,FeedResult};
use typerelay_client::browser_lease::BrowserLease;
use windows::Win32::System::Threading::{OpenProcess,PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::System::{Com::{DVASPECT_CONTENT,FORMATETC,IDataObject,STGMEDIUM,TYMED_HGLOBAL},Memory::{GlobalLock,GlobalSize,GlobalUnlock},Ole::{OleGetClipboard,OleInitialize,OleUninitialize,ReleaseStgMedium}};
use windows::Win32::{Foundation::{HWND,LPARAM,LRESULT,RECT,WPARAM}, UI::{WindowsAndMessaging::{CallNextHookEx,DispatchMessageW,GetForegroundWindow,GetGUIThreadInfo,GetMessageW,GetSystemMetrics,GetWindowRect,GetWindowTextW,GetClassNameW,GetWindowThreadProcessId,IsWindow,KBDLLHOOKSTRUCT,KillTimer,MSG,SendMessageTimeoutW,SetForegroundWindow,SetTimer,SetWindowsHookExW,TranslateMessage,UnhookWindowsHookEx,WH_KEYBOARD_LL,WH_MOUSE_LL,WM_KEYDOWN,WM_KEYUP,WM_SYSKEYDOWN,WM_SYSKEYUP,WM_LBUTTONDOWN,WM_RBUTTONDOWN,WM_MBUTTONDOWN,WM_XBUTTONDOWN,WM_TIMER,GUITHREADINFO,HHOOK,SMTO_ABORTIFHUNG,SM_REMOTESESSION}, Input::KeyboardAndMouse::{GetAsyncKeyState,GetKeyboardLayout,GetKeyboardState,SendInput,ToUnicodeEx,INPUT,INPUT_0,INPUT_KEYBOARD,KEYBDINPUT,KEYEVENTF_KEYUP,VIRTUAL_KEY,VK_LEFT,VK_BACK,VK_CONTROL,VK_LWIN,VK_MENU,VK_RETURN,VK_RWIN,VK_SHIFT,VK_TAB,VK_V}}};
const TYPERELAY_EVENT_MARKER:usize=0x5452_4c59;
#[derive(Clone,Debug)]
pub struct Target { handle: isize, pid: u32, class:String, _process: Arc<OwnedHandle>, pub bounds: Option<(i32,i32,u32,u32)> }
impl Target {
    pub fn input_ready()->&'static std::sync::atomic::AtomicBool {static READY:std::sync::atomic::AtomicBool=std::sync::atomic::AtomicBool::new(false);&READY}
    pub fn input_epoch()->&'static std::sync::atomic::AtomicU64 {static EPOCH:std::sync::atomic::AtomicU64=std::sync::atomic::AtomicU64::new(0);&EPOCH}
    pub fn capture() -> Result<Self> { unsafe { let window = GetForegroundWindow(); let mut pid=0; GetWindowThreadProcessId(window,Some(&mut pid)); ensure!(!window.0.is_null() && pid != std::process::id(),"Choose another application first"); let mut class=[0u16;256]; let len=GetClassNameW(window,&mut class); let class=String::from_utf16_lossy(&class[..len as usize]); ensure!(!["Shell_TrayWnd","NotifyIconOverflowWindow","#32768"].contains(&class.as_str()),"Tray has focus");let mut title=[0u16;256];let length=GetWindowTextW(window,&mut title);ensure!(!String::from_utf16_lossy(&title[..length.max(0) as usize]).starts_with("TypeRelay TUI"),"Expansion is paused in TypeRelay TUI"); let mut rect=RECT::default(); GetWindowRect(window,&mut rect)?; let process=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,false,pid)?; let process=OwnedHandle::from_raw_handle(process.0); Ok(Self { handle: window.0 as isize,pid,class,_process:Arc::new(process),bounds:Some((rect.left,rect.top,(rect.right-rect.left).max(1) as u32,(rect.bottom-rect.top).max(1) as u32)) }) } }
    fn valid(&self) -> bool { unsafe { let hwnd=HWND(self.handle as *mut _); let mut pid=0; GetWindowThreadProcessId(hwnd,Some(&mut pid)); IsWindow(Some(hwnd)).as_bool() && pid == self.pid } }
    pub fn restore(&self) -> Result<()> { ensure!(self.valid(),"Original window closed"); unsafe { let _ = SetForegroundWindow(HWND(self.handle as *mut _)); } for _ in 0..40 { if self.focused()? { return Ok(()); } std::thread::sleep(std::time::Duration::from_millis(15)); } anyhow::bail!("Windows refused focus restoration; use Copy") }
    pub fn focused(&self) -> Result<bool> { Ok(self.valid() && unsafe { GetForegroundWindow().0 as isize == self.handle }) }
    pub fn replace_text(&self,erase:usize,text:&str,current:impl Fn()->bool)->Result<bool> {
        if self.class!="Notepad"{return Ok(false);}
        ensure!(self.focused()?,"Original window lost focus");
        let window=HWND(self.handle as *mut _);let thread=unsafe{GetWindowThreadProcessId(window,None)};let mut info=GUITHREADINFO{cbSize:std::mem::size_of::<GUITHREADINFO>() as u32,..Default::default()};unsafe{GetGUIThreadInfo(thread,&mut info)?;}
        let mut class=[0u16;256];let length=unsafe{GetClassNameW(info.hwndFocus,&mut class)};let class=String::from_utf16_lossy(&class[..length.max(0) as usize]);ensure!(class=="RichEditD2DPT"||class=="Edit","Notepad text editor does not have focus");
        let mut start=0u32;let mut end=0u32;
        ensure!(unsafe{SendMessageTimeoutW(info.hwndFocus,0x00b0,WPARAM(&mut start as *mut u32 as usize),LPARAM(&mut end as *mut u32 as isize),SMTO_ABORTIFHUNG,500,None)}.0!=0,"Cannot read Notepad selection");
        ensure!(erase==0||(start==end&&start as usize>=erase),"Notepad caret changed; abbreviation kept");
        ensure!(current()&&self.focused()?,"Input changed; abbreviation kept");
        if erase>0{ensure!(unsafe{SendMessageTimeoutW(info.hwndFocus,0x00b1,WPARAM(start as usize-erase),LPARAM(end as isize),SMTO_ABORTIFHUNG,500,None)}.0!=0,"Cannot select abbreviation");}
        let text:Vec<u16>=text.replace("\r\n","\n").replace('\n',"\r\n").encode_utf16().chain(Some(0)).collect();
        ensure!(unsafe{SendMessageTimeoutW(info.hwndFocus,0x00c2,WPARAM(1),LPARAM(text.as_ptr() as isize),SMTO_ABORTIFHUNG,500,None)}.0!=0,"Notepad did not accept replacement");
        Ok(true)
    }
}
pub fn keys_down() -> bool { [0x10,0x11,0x12,0x5b,0x5c,0x0d,0x20,0xba,0xbc,VK_TAB.0 as i32].iter().any(|key|unsafe { GetAsyncKeyState(*key) < 0 }) }
pub fn remote_session()->bool {unsafe{GetSystemMetrics(SM_REMOTESESSION)!=0}}
pub fn insert(target:&Target,erase:usize,stroke:Stroke,current:impl Fn()->bool)->Result<()> {
    fn key(key:VIRTUAL_KEY,up:bool)->INPUT{INPUT{r#type:INPUT_KEYBOARD,Anonymous:INPUT_0{ki:KEYBDINPUT{wVk:key,dwFlags:if up{KEYEVENTF_KEYUP}else{Default::default()},dwExtraInfo:TYPERELAY_EVENT_MARKER,..Default::default()}}}}
    fn send(input:&[INPUT])->Result<()>{let sent=unsafe{SendInput(input,std::mem::size_of::<INPUT>() as i32)};ensure!(sent as usize==input.len(),"Windows rejected native input");Ok(())}
    // SendInput keeps this sequence together even if typing resumes during replacement.
    let mut input = Vec::with_capacity(erase * 2 + 4);
    for _ in 0..erase { input.extend([key(VK_BACK,false),key(VK_BACK,true)]); }
    match stroke {
        Stroke::Paste => input.extend([key(VK_CONTROL,false),key(VK_V,false),key(VK_V,true),key(VK_CONTROL,true)]),
        Stroke::Enter | Stroke::Tab => {
            let code = if stroke == Stroke::Tab { VK_TAB } else { VK_RETURN };
            input.extend([key(code,false),key(code,true)]);
        },
    }
    ensure!(target.focused()? && current(), "Original window or input changed; remaining actions cancelled");
    send(&input)
}
pub fn fallback_allowed()->bool { unsafe { let window=GetForegroundWindow();let mut pid=0;GetWindowThreadProcessId(window,Some(&mut pid));let mut class=[0u16;256];let length=GetClassNameW(window,&mut class);pid==std::process::id() || ["Shell_TrayWnd","NotifyIconOverflowWindow","#32768"].contains(&String::from_utf16_lossy(&class[..length as usize]).as_str()) } }
pub fn open_url(url:&str)->Result<()> { std::process::Command::new("rundll32.exe").args(["url.dll,FileProtocolHandler",url]).spawn().context("Could not open link")?;Ok(()) }
pub fn open_tui(args:&[&std::ffi::OsStr])->Result<()> {
    use std::os::windows::process::CommandExt;
    use windows::Win32::System::Threading::CREATE_NEW_CONSOLE;
    let executable=std::env::current_exe()?.with_file_name("typerelay-tui.exe");
    ensure!(executable.is_file(),"TypeRelay TUI is missing from this installation");
    let mut command=std::process::Command::new(executable);
    if !args.is_empty() { command.creation_flags(CREATE_NEW_CONSOLE.0); }
    command.args(args).spawn().context("Could not open TypeRelay TUI")?;
    Ok(())
}

pub struct ExpansionRequest { pub target:Target, pub expansion:Expansion, pub released:Receiver<()>,pub confirm_enter:bool,pub cancelled:Arc<std::sync::atomic::AtomicBool>, pub restore_space:bool }
struct HookState { reloads:Watcher<(Option<typerelay_core::Snapshot>,Option<String>)>, engine:Engine, target:Option<Target>, sender:SyncSender<ExpansionRequest>, suppress_delimiter:Option<((u32,u32,bool),SyncSender<()>)>, pending:Option<Arc<std::sync::atomic::AtomicBool>>, suppress_right:bool, right_forwarded:bool, enter_forwarded:std::collections::BTreeSet<(u32,bool)> }
thread_local! { static HOOK_STATE:RefCell<Option<HookState>>=const{RefCell::new(None)}; }
impl HookState {
    fn new(directory:PathBuf,settings_path:PathBuf,sender:SyncSender<ExpansionRequest>)->Result<Self>{let store=DatabaseSnapshot::open(&directory)?;let settings=SettingsStore::open(settings_path)?;let mut engine=Engine::new(store.snapshot.clone());engine.set_prefix(&settings.settings.trigger_prefix).map_err(anyhow::Error::msg)?;
        // SQLite snapshot rebuilds and settings file reads stay off the hook thread; the timer only drains this channel.
        let reloads=store.watch_settings(settings);
        Ok(Self{reloads,engine,target:None,sender,suppress_delimiter:None,pending:None,suppress_right:false,right_forwarded:false,enter_forwarded:Default::default()})}
    fn input(vk:u32,scan:u32)->Input {match vk{0x08=>Input::Backspace,0x2e=>Input::Delete,0x25=>Input::Left,0x27=>Input::Right,0x20=>Input::Space,0x0d=>Input::Enter,_=>unsafe{let window=GetForegroundWindow();let thread=GetWindowThreadProcessId(window,None);let layout=GetKeyboardLayout(thread);let mut state=[0u8;256];if GetKeyboardState(&mut state).is_err(){return Input::Cancel;}
        for modifier in [0x10usize,0x11,0x12]{state[modifier]=(state[modifier]&1)|if GetAsyncKeyState(modifier as i32)<0{0x80}else{0};}if let Some(key)=state.get_mut(vk as usize){*key|=0x80;}let mut buffer=[0u16;8];let length=ToUnicodeEx(vk,scan,&state,&mut buffer,5,Some(layout));if length<=0{return Input::Cancel;}let Ok(value)=String::from_utf16(&buffer[..usize::try_from(length).unwrap_or_default().min(buffer.len())])else{return Input::Cancel;};let mut characters=value.chars();let Some(character)=characters.next()else{return Input::Cancel;};if characters.next().is_some(){Input::Cancel}else{Input::Character(character)}}}}
    fn modified()->bool {unsafe{let control=GetAsyncKeyState(VK_CONTROL.0 as i32)<0;let alt=GetAsyncKeyState(VK_MENU.0 as i32)<0;[VK_LWIN,VK_RWIN,VK_SHIFT].iter().any(|key|GetAsyncKeyState(key.0 as i32)<0)||control!=alt}}
    fn key(&mut self,vk:u32,scan:u32,extended:bool,down:bool)->bool {
        let physical=(vk,scan,extended);
        if !down {if vk==0x0d{self.enter_forwarded.remove(&(scan,extended));}if vk==0x27{if self.suppress_right{self.suppress_right=false;return true;}self.right_forwarded=false;}if self.suppress_delimiter.as_ref().is_some_and(|(key,_)|*key==physical)&&let Some((_,released))=self.suppress_delimiter.take(){let _=released.try_send(());return true;}return false;}
        if self.suppress_delimiter.as_ref().is_some_and(|(key,_)|*key==physical){return true;}
        if vk==0x0d&&!self.enter_forwarded.insert((scan,extended)){return false;}
        if let Some(pending)=&self.pending{pending.store(true,std::sync::atomic::Ordering::SeqCst);}
        let repeated_right=vk==0x27&&self.right_forwarded;
        if vk==0x27{if self.suppress_right{self.suppress_right=false;self.right_forwarded=true;self.engine.feed(Input::Cancel);self.target=None;return false;}self.right_forwarded=true;}
		if BrowserLease::active(){self.engine.feed(Input::Cancel);self.target=None;return false;}
        if Self::modified(){self.engine.feed(Input::Cancel);self.target=None;return false;}
        if self.target.as_ref().is_some_and(|target|target.focused().ok()!=Some(true)){self.engine.feed(Input::Cancel);self.target=None;}
        let input=Self::input(vk,scan);
        if matches!(input,Input::Character(character)if character==self.engine.prefix()){self.target=Target::capture().ok();}
        if self.target.is_none(){self.engine.feed(Input::Cancel);return false;}
        let result=if repeated_right{self.engine.feed_repeated_event(input)}else{self.engine.feed_event(input)};
        let matched_enter=matches!(input,Input::Enter)&&matches!(result,FeedResult::Expand(_));
        if matches!(result,FeedResult::Suppress){self.right_forwarded=false;self.suppress_right=true;return true;}
        if let FeedResult::Expand(expansion) = result && let Some(target) = self.target.take() && target.focused().ok() == Some(true) {
            let (release,released) = sync_channel(1);
            let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
            self.pending = Some(cancelled.clone());
            // A full field can reject Space. Consume the delimiter and erase only the matched abbreviation.
            if self.sender.try_send(ExpansionRequest { target, expansion, released, confirm_enter: matched_enter, cancelled, restore_space: matches!(input,Input::Space) }).is_ok() || matched_enter {
                self.suppress_delimiter = Some((physical,release));
                return true;
            }
        }
        if matched_enter {let (release,_)=sync_channel(1);self.suppress_delimiter=Some((physical,release));return true;}
        if matches!(input,Input::Cancel|Input::Space|Input::Enter){self.target=None;}
        false
    }
    fn reload(&mut self){
        while let Some((snapshot,prefix))=self.reloads.try_recv(){
            if let Some(snapshot)=snapshot{self.engine.replace_snapshot(snapshot);self.target=None;}
            if let Some(prefix)=prefix{let _=self.engine.set_prefix(&prefix);self.target=None;}
        }
    }
}
struct Hook(HHOOK);
impl Drop for Hook {fn drop(&mut self){unsafe{let _=UnhookWindowsHookEx(self.0);}}}
pub struct ExpansionSession;
impl ExpansionSession {
    pub fn start(directory:PathBuf,settings:PathBuf)->Result<Receiver<ExpansionRequest>>{
        let (sender,receiver)=sync_channel(1);let (ready_sender,ready_receiver)=sync_channel(1);
        std::thread::spawn(move||{let result=Self::run(directory,settings,sender,ready_sender.clone());Target::input_ready().store(false,std::sync::atomic::Ordering::SeqCst);if let Err(error)=result{let _=ready_sender.try_send(Err(error));}});
        ready_receiver.recv_timeout(Duration::from_secs(3)).context("Windows expansion hook did not start")??;Ok(receiver)
    }
    fn run(directory:PathBuf,settings:PathBuf,sender:SyncSender<ExpansionRequest>,ready:SyncSender<Result<()>>)->Result<()>{
        let state=HookState::new(directory,settings,sender)?;HOOK_STATE.with(|current|current.replace(Some(state)));
        let hook=Hook(unsafe{SetWindowsHookExW(WH_KEYBOARD_LL,Some(Self::callback),None,0)}?);
        let mouse_hook=Hook(unsafe{SetWindowsHookExW(WH_MOUSE_LL,Some(Self::mouse_callback),None,0)}?);
        let timer=unsafe{SetTimer(None,1,500,None)};ensure!(timer!=0,"Cannot start Windows expansion reload timer");
        Target::input_ready().store(true,std::sync::atomic::Ordering::SeqCst);let _=ready.send(Ok(()));let mut message=MSG::default();
        loop {let result=unsafe{GetMessageW(&mut message,None,0,0)}.0;if result==0{break;}ensure!(result>0,"Windows expansion event loop failed");if message.message==WM_TIMER{HOOK_STATE.with(|state|{if let Ok(mut state)=state.try_borrow_mut()&&let Some(state)=state.as_mut(){state.reload();}});}
            unsafe{let _=TranslateMessage(&message);DispatchMessageW(&message);}
        }
        Target::input_ready().store(false,std::sync::atomic::Ordering::SeqCst);unsafe{let _=KillTimer(None,timer);}HOOK_STATE.with(|state|state.replace(None));drop(mouse_hook);drop(hook);Ok(())
    }
    unsafe extern "system" fn callback(code:i32,wparam:WPARAM,lparam:LPARAM)->LRESULT {
        if code>=0 {let event=unsafe{&*(lparam.0 as *const KBDLLHOOKSTRUCT)};if event.dwExtraInfo!=TYPERELAY_EVENT_MARKER{let message=wparam.0 as u32;let down=message==WM_KEYDOWN||message==WM_SYSKEYDOWN;let up=message==WM_KEYUP||message==WM_SYSKEYUP;if down{Target::input_epoch().fetch_add(1,std::sync::atomic::Ordering::SeqCst);}if (down||up)&&HOOK_STATE.with(|state|state.try_borrow_mut().ok().and_then(|mut state|state.as_mut().map(|state|state.key(event.vkCode,event.scanCode,event.flags.0&1!=0,down))).unwrap_or(false)){return LRESULT(1);}}}
        unsafe{CallNextHookEx(None,code,wparam,lparam)}
    }
    unsafe extern "system" fn mouse_callback(code:i32,wparam:WPARAM,lparam:LPARAM)->LRESULT {
        if code>=0&&[WM_LBUTTONDOWN,WM_RBUTTONDOWN,WM_MBUTTONDOWN,WM_XBUTTONDOWN].contains(&(wparam.0 as u32)){Target::input_epoch().fetch_add(1,std::sync::atomic::Ordering::SeqCst);HOOK_STATE.with(|state|{if let Ok(mut state)=state.try_borrow_mut()&&let Some(state)=state.as_mut(){state.engine.feed(Input::Cancel);state.target=None;if let Some(pending)=&state.pending{pending.store(true,std::sync::atomic::Ordering::SeqCst);}}});}
        unsafe{CallNextHookEx(None,code,wparam,lparam)}
    }
}

struct Ole;
impl Ole {fn enter()->Result<Self>{unsafe{OleInitialize(None).context("Cannot initialize Windows clipboard")?;}Ok(Self)}}
impl Drop for Ole {fn drop(&mut self){unsafe{OleUninitialize();}}}
struct Medium(STGMEDIUM);
impl Drop for Medium {fn drop(&mut self){unsafe{ReleaseStgMedium(&mut self.0);}}}
pub struct ClipboardLease { saved:Vec<(u32,Vec<u8>)>, marker_format:u32, marker:Vec<u8>, active:bool }
impl ClipboardLease {
    fn read(source:&IDataObject,format:u32)->Result<Vec<u8>>{let request=FORMATETC{cfFormat:u16::try_from(format)?,ptd:std::ptr::null_mut(),dwAspect:DVASPECT_CONTENT.0,lindex:-1,tymed:TYMED_HGLOBAL.0 as u32};let medium=Medium(unsafe{source.GetData(&request)}.with_context(||format!("Cannot preserve clipboard format {format}"))?);ensure!(medium.0.tymed==TYMED_HGLOBAL.0 as u32,"Clipboard format {format} is not movable memory");let handle=unsafe{medium.0.u.hGlobal};let size=unsafe{GlobalSize(handle)};ensure!(size>0,"Clipboard format {format} is empty");let pointer=unsafe{GlobalLock(handle)};ensure!(!pointer.is_null(),"Cannot lock clipboard format {format}");let bytes=unsafe{std::slice::from_raw_parts(pointer.cast::<u8>(),size)}.to_vec();let _=unsafe{GlobalUnlock(handle)};Ok(bytes)}
    fn write(saved:&[(u32,Vec<u8>)])->Result<()>{use clipboard_win::raw;for (format,bytes) in saved{raw::set_without_clear(*format,bytes).map_err(|e|anyhow::anyhow!("Clipboard restoration failed for format {format}: {e}"))?;}Ok(())}
	pub fn publish(payload:typerelay_client::clipboard_payload::ClipboardPayload)->Result<Self> {
        use clipboard_win::{Clipboard,raw,options::NoClear};
        let marker_format=clipboard_win::register_format("com.typerelay.clipboard-owner").ok_or_else(||anyhow::anyhow!("Cannot register clipboard marker"))?.get();
        let (formats,sequence)={let _lock=Clipboard::new_attempts(10).map_err(|e|anyhow::anyhow!("Clipboard is busy: {e}"))?;let sequence=raw::seq_num().context("Cannot track clipboard changes; use Copy")?;(raw::EnumFormats::new().collect::<Vec<_>>(),sequence)};ensure!(formats.len()<=64,"Too many clipboard formats; use Copy");
        let _ole=Ole::enter()?;let source=if formats.is_empty(){None}else{Some(unsafe{OleGetClipboard()}.context("Cannot preserve Windows clipboard")?)};let mut saved=Vec::new();let mut total=0;
        for format in formats{ensure!([1,7,8,13,15,16,17].contains(&format)||format>=0xc000,"Clipboard contains a native format that cannot be preserved; use Copy");let bytes=Self::read(source.as_ref().unwrap(),format)?;total+=bytes.len();ensure!(total<=16*1024*1024,"Clipboard too large to preserve; use Copy");saved.push((format,bytes));}
        let marker=uuid::Uuid::new_v4().to_string().into_bytes();
		let html_format=clipboard_win::register_format("HTML Format").map(|value|value.get());let rtf_format=clipboard_win::register_format("Rich Text Format").map(|value|value.get());let html=payload.html.map(typerelay_client::clipboard_payload::ClipboardPayload::cf_html);let result=(||->Result<()>{let _lock=Clipboard::new_attempts(10).map_err(|e|anyhow::anyhow!("Clipboard is busy: {e}"))?;ensure!(raw::seq_num()==Some(sequence),"Clipboard changed; nothing inserted. Retry or use Copy");raw::empty().map_err(|e|anyhow::anyhow!("Clipboard write failed: {e}"))?;let result=(||{raw::set_string_with(&payload.plain,NoClear)?;if let(Some(format),Some(html))=(html_format,html){let mut bytes=html.into_bytes();bytes.push(0);raw::set_without_clear(format,&bytes)?;}if let(Some(format),Some(rtf))=(rtf_format,payload.rtf){let mut bytes=rtf.into_bytes();bytes.push(0);raw::set_without_clear(format,&bytes)?;}raw::set_without_clear(marker_format,&marker)})();if let Err(error)=result{let _=raw::empty();let _=Self::write(&saved);return Err(anyhow::anyhow!("Clipboard write failed: {error}"));}Ok(())})();result?;
        Ok(Self{saved,marker_format,marker,active:true})
    }
    pub fn restore(&mut self)->Result<()> {
        use clipboard_win::{Clipboard,raw};
        if !self.active{return Ok(());}
        let _lock=Clipboard::new_attempts(10).map_err(|e|anyhow::anyhow!("Cannot restore busy clipboard: {e}"))?;let mut marker=Vec::new();
        let result=if raw::get_vec(self.marker_format,&mut marker).is_ok()&&marker==self.marker{raw::empty().map_err(|e|anyhow::anyhow!("Cannot clear TypeRelay clipboard: {e}"))?;Self::write(&self.saved)}else{Ok(())};self.active=false;result
    }
}
impl Drop for ClipboardLease {fn drop(&mut self){let _=self.restore();}}

pub struct ObservationAdapter;
struct ObservationKey { epoch:u64,at:i64,edit:typerelay_client::observation::Edit,pid:u32 }
impl ObservationAdapter {
    fn sender()->&'static std::thread::LocalKey<RefCell<Option<(Arc<crate::observation::Observation>,SyncSender<ObservationKey>)>>> {
        thread_local!{static SENDER:RefCell<Option<(Arc<crate::observation::Observation>,SyncSender<ObservationKey>)>>=const{RefCell::new(None)};}&SENDER
    }
    unsafe extern "system" fn keyboard(code:i32,wparam:WPARAM,lparam:LPARAM)->LRESULT {
        use typerelay_client::observation::Edit;use std::sync::atomic::Ordering;
        if code>=0&&(wparam.0 as u32==WM_KEYDOWN||wparam.0 as u32==WM_SYSKEYDOWN){
            let key=unsafe{&*(lparam.0 as *const KBDLLHOOKSTRUCT)};
            Self::sender().with(|cell|if let Some((state,sender))=cell.borrow().as_ref(){
                if !state.enabled.load(Ordering::SeqCst){return;}
                let mut pid=0;unsafe{GetWindowThreadProcessId(GetForegroundWindow(),Some(&mut pid));}
                let modified=[0x11,0x12,0x5b,0x5c].iter().any(|key|unsafe{GetAsyncKeyState(*key)<0});
                let edit=if modified||key.flags.0&0x12!=0||key.dwExtraInfo==TYPERELAY_EVENT_MARKER{Edit::Reset}else{match key.vkCode{0x0d=>Edit::Enter,0x09=>Edit::Boundary,0x08=>Edit::Backspace,0x10|0x14|0xa0|0xa1=>return,_=>match HookState::input(key.vkCode,key.scanCode){Input::Character(c)=>Edit::Text(c.to_string()),Input::Space=>Edit::Text(" ".into()),_=>Edit::Reset}}};
                if sender.try_send(ObservationKey{epoch:state.epoch.load(Ordering::SeqCst),at:crate::observation::Observation::now(),edit,pid}).is_err(){state.reset();}
            });
        }
        unsafe{CallNextHookEx(None,code,wparam,lparam)}
    }
    unsafe extern "system" fn mouse(code:i32,wparam:WPARAM,lparam:LPARAM)->LRESULT {
        if code>=0&&[WM_LBUTTONDOWN,WM_RBUTTONDOWN,WM_MBUTTONDOWN,WM_XBUTTONDOWN].contains(&(wparam.0 as u32)){Self::sender().with(|cell|if let Some((state,sender))=cell.borrow().as_ref(){let epoch=state.epoch.fetch_add(1,std::sync::atomic::Ordering::SeqCst)+1;let mut pid=0;unsafe{GetWindowThreadProcessId(GetForegroundWindow(),Some(&mut pid));}let _=sender.try_send(ObservationKey{epoch,at:crate::observation::Observation::now(),edit:typerelay_client::observation::Edit::Reset,pid});state.reset();});}
        unsafe{CallNextHookEx(None,code,wparam,lparam)}
    }
    fn input_method(profiles:&windows::Win32::UI::TextServices::ITfInputProcessorProfileMgr,layout:windows::Win32::UI::Input::KeyboardAndMouse::HKL)->Result<bool>{
        use windows::Win32::UI::TextServices::{TF_INPUTPROCESSORPROFILE,GUID_TFCAT_TIP_KEYBOARD};
        let mut profile=TF_INPUTPROCESSORPROFILE::default();unsafe{profiles.GetActiveProfile(&GUID_TFCAT_TIP_KEYBOARD,&mut profile)}.context("Keyboard profile unavailable; reopen Typerelay after selecting an input language")?;Self::profile_is_ime(&profile,layout)
    }
    fn profile_is_ime(profile:&windows::Win32::UI::TextServices::TF_INPUTPROCESSORPROFILE,layout:windows::Win32::UI::Input::KeyboardAndMouse::HKL)->Result<bool>{
        use windows::Win32::UI::TextServices::{TF_PROFILETYPE_INPUTPROCESSOR,TF_PROFILETYPE_KEYBOARDLAYOUT};
        match profile.dwProfileType{TF_PROFILETYPE_INPUTPROCESSOR=>Ok(true),TF_PROFILETYPE_KEYBOARDLAYOUT=>{ensure!(profile.hkl==layout,"Foreground keyboard layout differs from the verified input profile");Ok(false)},_=>anyhow::bail!("No verified active keyboard profile; select an input language")}
    }
    fn field(automation:&windows::Win32::UI::Accessibility::IUIAutomation,profiles:&windows::Win32::UI::TextServices::ITfInputProcessorProfileMgr)->Result<(windows::Win32::UI::Accessibility::IUIAutomationElement,String,u32)> {
        use windows::Win32::UI::{Accessibility::*,Input::Ime::{ImmGetContext,ImmGetCompositionStringW,ImmReleaseContext,GCS_COMPSTR}};use windows::Win32::System::Threading::{QueryFullProcessImageNameW,PROCESS_NAME_WIN32};
        unsafe {
            let thread=GetWindowThreadProcessId(GetForegroundWindow(),None);ensure!(!Self::input_method(profiles,GetKeyboardLayout(thread))?,"Input method provenance unavailable");
            let mut gui=GUITHREADINFO{cbSize:std::mem::size_of::<GUITHREADINFO>() as u32,..Default::default()};GetGUIThreadInfo(thread,&mut gui)?;
            let context=ImmGetContext(gui.hwndFocus);if !context.0.is_null(){let composing=ImmGetCompositionStringW(context,GCS_COMPSTR,None,0)>0;let _=ImmReleaseContext(gui.hwndFocus,context);ensure!(!composing,"Uncommitted composition");}
            let field=automation.GetFocusedElement()?;ensure!(field.CurrentHasKeyboardFocus()?.as_bool()&&field.CurrentIsEnabled()?.as_bool()&&!field.CurrentIsPassword()?.as_bool(),"Protected field");
            ensure!([UIA_EditControlTypeId,UIA_DocumentControlTypeId].contains(&field.CurrentControlType()?),"Unsupported field");
            if let Ok(value)=field.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId){ensure!(!value.CurrentIsReadOnly()?.as_bool(),"Read-only field");}
            if let Ok(text)=field.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId){let selected=text.GetSelection()?;ensure!(selected.Length()?==1,"Unknown selection");let range=selected.GetElement(0)?;ensure!(range.CompareEndpoints(TextPatternRangeEndpoint_Start,&range,TextPatternRangeEndpoint_End)?==0,"Selected text");}else{ensure!(field.CurrentControlType()?==UIA_EditControlTypeId,"Unsupported document");}
            let mut pid=0;GetWindowThreadProcessId(GetForegroundWindow(),Some(&mut pid));ensure!(pid!=std::process::id()&&field.CurrentProcessId()?==pid as i32,"Foreground changed");
            let handle=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,false,pid)?;let owned=OwnedHandle::from_raw_handle(handle.0);let mut buffer=[0u16;2048];let mut length=buffer.len() as u32;let result=QueryFullProcessImageNameW(handle,PROCESS_NAME_WIN32,windows::core::PWSTR(buffer.as_mut_ptr()),&mut length);drop(owned);result?;
            let path=String::from_utf16(&buffer[..length as usize])?;let app=std::path::Path::new(&path).file_name().context("Unknown application")?.to_string_lossy().to_string();ensure!(typerelay_client::observation::Settings::supported_app(&app),"Terminal application");Ok((field,app,pid))
        }
    }
    fn native_context(automation:&windows::Win32::UI::Accessibility::IUIAutomation,profiles:&windows::Win32::UI::TextServices::ITfInputProcessorProfileMgr)->Result<typerelay_client::observation::CaptureContext>{
        use typerelay_client::observation::{CaptureContext,CaptureSource,Protection};use windows::Win32::System::Threading::{QueryFullProcessImageNameW,PROCESS_NAME_WIN32};
        unsafe{let window=GetForegroundWindow();let mut pid=0;let thread=GetWindowThreadProcessId(window,Some(&mut pid));ensure!(!window.0.is_null()&&pid!=0&&pid!=std::process::id(),"Learning paused in Typerelay or an unidentified window");let handle=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,false,pid)?;let owned=OwnedHandle::from_raw_handle(handle.0);let mut buffer=[0u16;2048];let mut length=buffer.len() as u32;let result=QueryFullProcessImageNameW(handle,PROCESS_NAME_WIN32,windows::core::PWSTR(buffer.as_mut_ptr()),&mut length);drop(owned);result?;let path=String::from_utf16(&buffer[..length as usize])?;let app=std::path::Path::new(&path).file_name().context("Unknown app")?.to_string_lossy().into_owned();ensure!(typerelay_client::observation::Settings::supported_app(&app),"Learning paused in this application");
            let mut protection=Protection::Unknown;if let Ok(field)=automation.GetFocusedElement()&&field.CurrentProcessId().ok()==Some(pid as i32){if field.CurrentIsPassword().is_ok_and(|v|v.as_bool()){protection=Protection::Protected;}else if field.CurrentHasKeyboardFocus().is_ok_and(|v|v.as_bool()){protection=Protection::Unprotected;}}
            let layout=GetKeyboardLayout(thread);let ime=Self::input_method(profiles,layout)?;Ok(CaptureContext{app,window:format!("{pid}:{}",window.0 as usize),protection,active:true,layout:format!("{}",layout.0 as usize),ime:ime.then_some("Windows IME".into()),authority:if ime{CaptureSource::Ime}else{CaptureSource::Keyboard},..Default::default()})
        }
    }
    pub fn start(state:Arc<crate::observation::Observation>) {
        use windows::Win32::{System::Com::{CoInitializeEx,CoCreateInstance,CoUninitialize,COINIT_MULTITHREADED,CLSCTX_INPROC_SERVER},UI::Accessibility::{CUIAutomation,IUIAutomation}};
        use std::sync::atomic::Ordering;use typerelay_client::observation::Event;
        let(sender,receiver)=sync_channel::<ObservationKey>(128);let capture=state.clone();let running=Arc::new(std::sync::atomic::AtomicBool::new(false));let monitored=running.clone();
        std::thread::spawn(move||unsafe{
            let result=(||->Result<()>{CoInitializeEx(None,COINIT_MULTITHREADED).ok()?;let automation:IUIAutomation=CoCreateInstance(&CUIAutomation,None,CLSCTX_INPROC_SERVER)?;let profiles:windows::Win32::UI::TextServices::ITfInputProcessorProfileMgr=CoCreateInstance(&windows::Win32::UI::TextServices::CLSID_TF_InputProcessorProfiles,None,CLSCTX_INPROC_SERVER)?;let mut previous=None;let mut generation=0u64;let mut epoch=0;let mut native_previous=None::<typerelay_client::observation::CaptureContext>;let mut native_sequence=0u64;let mut counters=typerelay_client::observation::CaptureCounters::default();
                loop {let raw=receiver.recv_timeout(Duration::from_millis(30)).ok();if !state.enabled.load(Ordering::SeqCst){previous=None;continue;}
                    if !monitored.load(Ordering::SeqCst){previous=None;state.safety(false);state.native_health(typerelay_client::observation::CaptureHealth{device:"Windows keyboard hook".into(),desktop:"windows".into(),blocked:Some("Windows keyboard hook unavailable; restart Typerelay".into()),at_ms:crate::observation::Observation::now(),..Default::default()});state.status("Unavailable: Windows input monitoring could not start");continue;}
                    let next_epoch=state.epoch.load(Ordering::SeqCst);if next_epoch!=epoch{previous=None;epoch=next_epoch;}
                    if state.native(){
                        use typerelay_client::observation::{CaptureHealth,CaptureSource,Edit,Protection};
                        let started=std::time::Instant::now();let context=Self::native_context(&automation,&profiles);counters.max_context_ms=counters.max_context_ms.max(started.elapsed().as_millis() as u64);if let Some(raw)=&raw{counters.keys+=1;if crate::observation::Observation::now()-raw.at>=250{counters.stale+=1;}if matches!(raw.edit,Edit::Reset){counters.translated_resets+=1;}}
                        match context{Ok(mut context)=>{
                            let changed=native_previous.as_ref().is_none_or(|old|old.app!=context.app||old.window!=context.window||old.layout!=context.layout);if changed{counters.generations+=1;if let Some(old)=&native_previous{native_sequence+=1;state.native_event(old.clone(),CaptureSource::Keyboard,native_sequence,if old.layout==context.layout{Edit::Boundary}else{Edit::Reset},crate::observation::Observation::now());}generation+=1;}context.generation=generation;
                            state.native_health(CaptureHealth{device:"Windows keyboard hook".into(),desktop:"windows".into(),layout:context.layout.clone(),app:Some(context.app.clone()),ime:context.ime.clone(),source:"keyboard".into(),counters:counters.clone(),blocked:if context.protection==Protection::Protected{Some("Learning paused in a protected field".into())}else if context.ime.is_some(){Some("IME active: verified composition integration required".into())}else{None},at_ms:crate::observation::Observation::now(),..Default::default()});
                            if let Some(raw)=raw&&raw.epoch==epoch&&crate::observation::Observation::now()-raw.at<250{let mut pid=0;GetWindowThreadProcessId(GetForegroundWindow(),Some(&mut pid));if raw.pid==pid{native_sequence+=1;state.native_event(context.clone(),CaptureSource::Keyboard,native_sequence,raw.edit,raw.at);}}
                            native_previous=Some(context);
                        },Err(error)=>{counters.context_errors+=1;if let Some(old)=native_previous.take(){native_sequence+=1;state.native_event(old,CaptureSource::Keyboard,native_sequence,Edit::Reset,crate::observation::Observation::now());}state.native_health(CaptureHealth{device:"Windows keyboard hook".into(),desktop:"windows".into(),counters:counters.clone(),blocked:Some(error.to_string()),at_ms:crate::observation::Observation::now(),..Default::default()});}}
                        continue;
                    }
                    let current=Self::field(&automation,&profiles).ok();state.safety(current.is_some());let same=previous.as_ref().zip(current.as_ref()).is_some_and(|(old,new):(&(windows::Win32::UI::Accessibility::IUIAutomationElement,String,u32),&_)|automation.CompareElements(&old.0,&new.0).is_ok_and(|value|value.as_bool())&&old.2==new.2);
                    if !same{generation+=1;state.reset();}
                    if let Some(raw)=raw&&same&&raw.epoch==epoch&&crate::observation::Observation::now()-raw.at<250 {let (_,app,pid)=current.as_ref().unwrap();if raw.pid==*pid{state.feed(Event{epoch,field:format!("{pid}:{generation}"),app:app.clone(),safe:true,direct:true,edit:raw.edit});}else{state.reset();}}
                    state.status(if current.is_some(){"Active"}else{"Waiting for a supported editable field"});previous=current;
                }
            })();if let Err(error)=result{state.native_health(typerelay_client::observation::CaptureHealth{device:"Windows keyboard hook".into(),desktop:"windows".into(),blocked:Some(format!("Windows capture initialization failed: {error}")),at_ms:crate::observation::Observation::now(),..Default::default()});state.status("Unavailable: Windows accessibility could not start");state.reset();}CoUninitialize();
        });
        std::thread::spawn(move||{
            Self::sender().with(|cell|cell.replace(Some((capture.clone(),sender))));
            let result=(||->Result<()>{let _keyboard=Hook(unsafe{SetWindowsHookExW(WH_KEYBOARD_LL,Some(Self::keyboard),None,0)}?);let _mouse=Hook(unsafe{SetWindowsHookExW(WH_MOUSE_LL,Some(Self::mouse),None,0)}?);running.store(true,Ordering::SeqCst);let mut message=MSG::default();while unsafe{GetMessageW(&mut message,None,0,0)}.as_bool(){unsafe{let _=TranslateMessage(&message);DispatchMessageW(&message);}}Ok(())})();
            running.store(false,Ordering::SeqCst);
            if result.is_err(){capture.status("Unavailable: Windows input monitoring could not start");capture.reset();}
        });
    }
}

#[cfg(test)]
mod observation_tests {
    use super::{ObservationAdapter,HookState};
    #[test]
    fn prompt_guard_rearms_but_new_typing_cancels_confirmation(){let directory=tempfile::tempdir().unwrap();let (sender,_)=std::sync::mpsc::sync_channel(1);let mut state=HookState::new(directory.path().join("snippets"),directory.path().join("settings.json"),sender).unwrap();let pending=std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));state.pending=Some(pending.clone());state.enter_forwarded.insert((0x1c,false));assert!(!state.key(0x0d,0x1c,false,true));assert!(!pending.load(std::sync::atomic::Ordering::SeqCst));assert!(!state.key(0x41,0x1e,false,true));assert!(pending.load(std::sync::atomic::Ordering::SeqCst));pending.store(false,std::sync::atomic::Ordering::SeqCst);assert!(!state.key(0x42,0x30,false,true));assert!(pending.load(std::sync::atomic::Ordering::SeqCst));}
    #[test]
    fn held_right_from_suppressed_boundary_forwards_down_and_release(){let directory=tempfile::tempdir().unwrap();let (sender,_)=std::sync::mpsc::sync_channel(1);let mut state=HookState::new(directory.path().join("snippets"),directory.path().join("settings.yml"),sender).unwrap();state.engine=typerelay_core::Engine::new(typerelay_core::Snapshot::new(vec![typerelay_core::Snippet{trigger:"apr".into(),replacement:"Corrected".into()}]).unwrap());for c in ";apr".chars(){state.engine.feed(typerelay_core::Input::Character(c));}state.suppress_right=true;assert!(!state.key(0x27,0x4d,true,true));assert!(!state.suppress_right);assert!(state.right_forwarded);assert!(!state.key(0x27,0x4d,true,false));assert!(!state.right_forwarded);assert!(state.engine.feed(typerelay_core::Input::Space).is_none());}
    #[test]
    fn matched_space_consumes_repeat_and_release_and_next_key_cancels() {
        let directory = tempfile::tempdir().unwrap();
        let (sender,_) = std::sync::mpsc::sync_channel(1);
        let mut state = HookState::new(directory.path().join("snippets"),directory.path().join("settings.json"),sender).unwrap();
        let (release,released) = std::sync::mpsc::sync_channel(1);
        let pending = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        state.pending = Some(pending.clone());
        state.engine = typerelay_core::Engine::new(typerelay_core::Snapshot::new(vec![typerelay_core::Snippet { trigger: "abc".into(), replacement: "X".into() }]).unwrap());
        let field = "A;abc";
        for c in field.chars() { state.engine.feed(typerelay_core::Input::Character(c)); }
        let expansion = state.engine.feed(typerelay_core::Input::Space).unwrap();
        assert_eq!(&field[..field.len() - expansion.erase], "A");
        state.suppress_delimiter = Some(((0x20,0x39,false),release));
        assert!(state.key(0x20,0x39,false,true));
        assert!(state.key(0x20,0x39,false,false));
        assert!(released.try_recv().is_ok());
        assert!(!pending.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!state.key(0x58,0x2d,false,true));
        assert!(pending.load(std::sync::atomic::Ordering::SeqCst));
    }
    #[test]
    fn matching_delimiter_release_uses_physical_identity(){let directory=tempfile::tempdir().unwrap();let (sender,_)=std::sync::mpsc::sync_channel(1);let mut state=HookState::new(directory.path().join("snippets"),directory.path().join("settings.json"),sender).unwrap();let (release,released)=std::sync::mpsc::sync_channel(1);state.suppress_delimiter=Some(((0x0d,0x1c,false),release));assert!(state.key(0x0d,0x1c,false,true));assert!(!state.key(0x0d,0x1c,true,false));assert!(released.try_recv().is_err());assert!(state.key(0x0d,0x1c,false,false));assert!(released.try_recv().is_ok());assert!(matches!(HookState::input(0x0d,0x1c),typerelay_core::Input::Enter));}

    use windows::Win32::UI::{Input::KeyboardAndMouse::HKL,TextServices::{TF_INPUTPROCESSORPROFILE,TF_PROFILETYPE_INPUTPROCESSOR,TF_PROFILETYPE_KEYBOARDLAYOUT}};
    #[test]
    fn ordinary_keyboard_profile_is_not_an_ime(){let layout=HKL(0x04090409usize as *mut _);let profile=TF_INPUTPROCESSORPROFILE{dwProfileType:TF_PROFILETYPE_KEYBOARDLAYOUT,hkl:layout,..Default::default()};assert!(!ObservationAdapter::profile_is_ime(&profile,layout).unwrap());}
    #[test]
    fn text_service_stays_blocked_even_with_a_keyboard_substitute(){let layout=HKL(0x04090409usize as *mut _);let profile=TF_INPUTPROCESSORPROFILE{dwProfileType:TF_PROFILETYPE_INPUTPROCESSOR,hklSubstitute:layout,..Default::default()};assert!(ObservationAdapter::profile_is_ime(&profile,layout).unwrap());}
    #[test]
    fn absent_or_mismatched_profile_cannot_authorize_capture(){let layout=HKL(0x04090409usize as *mut _);assert!(ObservationAdapter::profile_is_ime(&TF_INPUTPROCESSORPROFILE::default(),layout).is_err());let profile=TF_INPUTPROCESSORPROFILE{dwProfileType:TF_PROFILETYPE_KEYBOARDLAYOUT,hkl:HKL(0x04070407usize as *mut _),..Default::default()};assert!(ObservationAdapter::profile_is_ime(&profile,layout).is_err());}
}

struct CursorApartment;
impl Drop for CursorApartment {fn drop(&mut self){unsafe{windows::Win32::System::Com::CoUninitialize();}}}
// UIA objects stay on the expansion worker and are released before its COM apartment.
pub struct CursorTarget { automation:windows::Win32::UI::Accessibility::IUIAutomation2, field:windows::Win32::UI::Accessibility::IUIAutomationElement, text:Option<windows::Win32::UI::Accessibility::IUIAutomationTextPattern>, _apartment:CursorApartment }
impl CursorTarget {
    pub fn capture(target:&Target)->Option<Self> {
        use windows::Win32::{System::Com::{CoInitializeEx,CoCreateInstance,COINIT_MULTITHREADED,CLSCTX_INPROC_SERVER},UI::Accessibility::*};
        (||->Result<Self>{unsafe{
            CoInitializeEx(None,COINIT_MULTITHREADED).ok()?;let apartment=CursorApartment;
            let automation:IUIAutomation2=CoCreateInstance(&CUIAutomation8,None,CLSCTX_INPROC_SERVER)?;
            automation.SetConnectionTimeout(100)?;automation.SetTransactionTimeout(100)?;automation.SetAutoSetFocus(false)?;
            let field=automation.GetFocusedElement()?;ensure!(field.CurrentProcessId()?==target.pid as i32&&field.CurrentHasKeyboardFocus()?.as_bool()&&!field.CurrentIsPassword()?.as_bool(),"Unsupported text control");
            let kind=field.CurrentControlType()?;ensure!(kind==UIA_EditControlTypeId||kind==UIA_DocumentControlTypeId,"Unsupported text control");
            let text=field.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId).ok();ensure!(target.focused()?,"Original window lost focus");
            Ok(Self{automation,field,text,_apartment:apartment})
        }})().ok()
    }
    pub fn focused(&self,target:&Target)->Result<bool> {unsafe{Ok(target.focused()?&&self.field.CurrentHasKeyboardFocus()?.as_bool()&&self.automation.CompareElements(&self.field,&self.automation.GetFocusedElement()?)?.as_bool())}}
    fn selection(&self)->Result<windows::Win32::UI::Accessibility::IUIAutomationTextRange> {
        use windows::Win32::UI::Accessibility::*;
        unsafe{let ranges=self.text.as_ref().context("No text selection interface")?.GetSelection()?;ensure!(ranges.Length()?==1,"Unknown text selection");let range=ranges.GetElement(0)?;ensure!(range.CompareEndpoints(TextPatternRangeEndpoint_Start,&range,TextPatternRangeEndpoint_End)?==0,"Text selection changed");Ok(range)}
    }
    pub fn position(&self,target:&Target,text:&str,cursor:&typerelay_core::template::Cursor,current:impl Fn()->bool)->Result<bool> {
        use windows::{core::BSTR,Win32::UI::Accessibility::*};
        ensure!(current()&&self.focused(target)?,"Text inserted; original text field lost focus. Cursor unchanged");
        let Some(pattern)=&self.text else{return Ok(false)};
        let prefix=cursor.prefix(text).context("Cursor metadata does not match pasted text")?;
        // Find text by range rather than assuming that UIA character units equal UTF-16 or graphemes.
        unsafe{
            let selection=self.selection()?;let before=pattern.DocumentRange()?;before.MoveEndpointByRange(TextPatternRangeEndpoint_End,&selection,TextPatternRangeEndpoint_Start)?;
            let inserted=if text.is_empty(){selection.Clone()?}else{before.FindText(&BSTR::from(text),true,false)?};
            ensure!(inserted.GetText(i32::try_from(text.encode_utf16().count()+1)?)?.to_string()==text&&inserted.CompareEndpoints(TextPatternRangeEndpoint_End,&selection,TextPatternRangeEndpoint_Start)?==0,"Accessible text differs from paste");
            let destination=if prefix.is_empty(){let start=inserted.Clone()?;start.MoveEndpointByRange(TextPatternRangeEndpoint_End,&start,TextPatternRangeEndpoint_Start)?;start}else{
                let found=inserted.FindText(&BSTR::from(prefix),false,false)?;
                ensure!(found.GetText(i32::try_from(prefix.encode_utf16().count()+1)?)?.to_string()==prefix&&found.CompareEndpoints(TextPatternRangeEndpoint_Start,&inserted,TextPatternRangeEndpoint_Start)?==0,"Accessible prefix differs from paste");
                found.MoveEndpointByRange(TextPatternRangeEndpoint_Start,&found,TextPatternRangeEndpoint_End)?;found
            };
            ensure!(self.selection()?.Compare(&selection)?.as_bool()&&inserted.GetText(i32::try_from(text.encode_utf16().count()+1)?)?.to_string()==text&&current()&&self.focused(target)?,"Text or focus changed before cursor positioning");
            // A rejected/timed-out write can still take effect later. Never fall back after Select.
            destination.Select().context("Could not set cursor position; nothing retried")?;
            let deadline=std::time::Instant::now()+Duration::from_millis(150);
            loop {ensure!(current()&&self.focused(target)?,"Focus changed after cursor positioning; nothing retried");if self.selection()?.Compare(&destination)?.as_bool(){break;}ensure!(std::time::Instant::now()<deadline,"Could not confirm cursor position; nothing retried");std::thread::sleep(Duration::from_millis(5));}
            ensure!(inserted.GetText(i32::try_from(text.encode_utf16().count()+1)?)?.to_string()==text,"Text changed during cursor positioning; nothing retried");
        }
        if std::env::var_os("TYPERELAY_DIAGNOSTIC").is_some(){eprintln!("Cursor positioned directly (Windows)");}Ok(true)
    }
}

impl Target { pub fn position_cursor(&self,count:usize,current:impl Fn()->bool)->Result<()> {let target=self;for _ in 0..count {ensure!(current()&&target.focused()?,"Text inserted; cursor positioning interrupted. Nothing retried");let events=[false,true].map(|up|INPUT{r#type:INPUT_KEYBOARD,Anonymous:INPUT_0{ki:KEYBDINPUT{wVk:VK_LEFT,dwFlags:if up{KEYEVENTF_KEYUP}else{Default::default()},dwExtraInfo:TYPERELAY_EVENT_MARKER,..Default::default()}}});ensure!(unsafe{SendInput(&events,std::mem::size_of::<INPUT>() as i32)}==2,"Windows rejected cursor input");std::thread::sleep(Duration::from_millis(2));}Ok(())} }

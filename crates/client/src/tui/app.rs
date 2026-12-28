#[path = "workflows.rs"]
mod workflows;
use workflows::Workflow;
use typerelay_client::drafts::Draft;
use anyhow::{Result, Context};
use ratatui::{Frame, layout::{Constraint, Layout, Rect, Position}, style::{Color, Modifier, Style}, text::Line, widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap}};
use ratatui::crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers, KeyEvent, MouseButton, MouseEventKind};
use ratatui_textarea::TextArea;
use typerelay_core::Engine;
use typerelay_client::{config::Match, database::Database, editor::{EditorStore, OpenFile}, panel::{EditTarget, Panel}, settings::SettingsStore};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Screen { Files, Browse, Edit, Image, NewFile, Settings, Trash, Recovery, Move, Confirm }
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Destination { Files, Browse, Settings, Trash, Recovery, Quit }

#[derive(Clone, Debug, PartialEq, Eq)]
struct GlobalHit { library_id: String, snippet_id: String, file_index: usize, entry_index: usize }

impl GlobalHit {
    fn resolve<'a>(&self, files: &'a [OpenFile]) -> Option<(&'a OpenFile, &'a Match)> {
        let file = files.get(self.file_index)?;
        if file.id != self.library_id || file.ids.get(self.entry_index)? != &self.snippet_id { return None; }
        Some((file, file.entries.get(self.entry_index)?))
    }
}

struct SyncDetails {
    recovery: Option<String>,
    failure: Option<String>,
    conflicts: usize,
    recovery_reports_failure: bool,
}

impl SyncDetails {
    fn load(db: &Database) -> Result<Self> {
        let (recovery, failure, recovery_reports_failure) = db.latest_recovery_failure()?;
        let conflicts = db.meta("conflicts")?.and_then(|value| value.as_array().map(Vec::len)).unwrap_or(0);
        Ok(Self { recovery, failure, conflicts, recovery_reports_failure })
    }
}

pub struct App {
    workflow: Option<Workflow>,
    draft_record: Option<Draft>,
    sync_details: SyncDetails,
    draft_lock: Option<std::fs::File>,
    identity: serde_json::Value,
    draft_gate: bool,
    operation: Option<(std::sync::Arc<std::sync::atomic::AtomicBool>, std::sync::mpsc::Receiver<Result<String>>)>,
    indent: String,
    ai_dialog: Option<crate::ai_dialog::Dialog>,
    writing: Option<(String, Match, String, std::sync::mpsc::Receiver<Result<Match>>)>,
    writing_undo: Vec<(TextArea<'static>, String)>,
    writing_buttons: Vec<Rect>,
    editor_buttons: Vec<Rect>,
    model_button: Rect,
    selection_buttons: Vec<Rect>,
    move_buttons: Vec<Rect>,
    search_query: String,
    search_scope: Option<String>,
    search_hits: Vec<usize>,
    search_selection: Option<(String,String)>,
    search_done: bool,
    store: EditorStore,
    settings: SettingsStore,
    pub screen: Screen,
    files: Vec<OpenFile>,
    pending_merges: std::collections::BTreeSet<String>,
    file_state: ListState,
    global_search: TextArea<'static>,
    global_search_focused: bool,
    global_hits: Vec<GlobalHit>,
    global_state: ListState,
    global_edit: bool,
    snippets_state: ListState,
    file: Option<OpenFile>,
    search: TextArea<'static>,
    search_focused: bool,
    trigger: TextArea<'static>,
    title: TextArea<'static>,
    language: String,
    code: bool,
    template: bool,
	rich: bool,
	rich_preview: bool,
	rich_image:Option<ratatui_image::protocol::Protocol>,
	image_source:TextArea<'static>,
	image_alt:TextArea<'static>,
	image_title:TextArea<'static>,
	image_width:TextArea<'static>,
	image_focus:usize,
    variables: std::collections::BTreeMap<String,typerelay_core::template::Variable>,
    template_dialog: Option<crate::template_dialog::Dialog>,
    fill_base: Option<(String,i64)>,
    copy_identity: Option<(String,String)>,
	rich_fill: Option<serde_json::Value>,
    preview_x: u16,
    expansion: TextArea<'static>,
    name: TextArea<'static>,
    url: TextArea<'static>,
    editor_focus: usize,
    editing: Option<usize>,
    original_entry: Option<Match>,
    original_url: String,
    prefix: TextArea<'static>,
    original_prefix: String,
    pending: Option<Destination>,
    pending_delete: Option<usize>,
    selected_ids: std::collections::BTreeSet<String>,
    selection_anchor: Option<String>,
    move_destination: Option<String>,
    move_audience: Option<String>,
    move_choices: Vec<serde_json::Value>,
    move_state: ListState,
    move_from: Screen,
    move_items: Vec<serde_json::Value>,
    pending_batch: Option<(String, Option<String>, Vec<serde_json::Value>)>,
	pending_merge:Option<(String,String,usize,String,String)>,
    bulk_buttons: Vec<Rect>,
    pending_trash: Option<(String, Vec<serde_json::Value>)>,
    recovery_text: TextArea<'static>,
    trash_rows: Vec<serde_json::Value>,
    trash_state: ListState,
    trash_buttons: Vec<Rect>,
    confirm_from: Screen,
    status: String,
    error: bool,
    pub quit: bool,
    toolbar: Vec<Rect>,
    list_area: Rect,
    field_areas: Vec<Rect>,
    save_area: Rect,
    cancel_area: Rect,
    confirm_buttons: Vec<Rect>,
	merge_button:Rect,
}

impl App {
    const EDITOR_ACTIONS: [&'static str;4] = ["Cancel (esc)","Refine with AI (ctrl+g)","Undo (ctrl+z)","Save (ctrl+s)"];
    pub fn new(store: EditorStore, settings: SettingsStore) -> Result<Self> {
        let db = Database::open(&store.directory)?;
        let (files, pending_merges) = Self::load_files(&db)?;
        let mut file_state = ListState::default();
        file_state.select(Some(0));
        let identity = Draft::identity(settings.config_dir())?;
        db.restore_draft_identity(settings.config_dir(), &identity)?;
        let drafts = Draft::available(&store.directory, db.drafts(&identity)?)?;
        let sync_details = SyncDetails::load(&db)?;
        let draft_gate = !drafts.is_empty();
        Ok(Self { workflow: draft_gate.then(||Workflow::drafts(drafts)), draft_record: None, sync_details, draft_lock: None, identity, draft_gate, operation: None, indent: "\t".into(), ai_dialog:None, writing:None, writing_undo:Vec::new(), writing_buttons:Vec::new(), editor_buttons:Vec::new(), model_button:Rect::default(), selection_buttons:Vec::new(), move_buttons:Vec::new(), search_query:String::new(), search_scope:None,  search_hits:Vec::new(), search_selection:None,  search_done:true, store, settings, screen: Screen::Files, files, pending_merges, file_state, global_search: TextArea::default(), global_search_focused: false, global_hits: Vec::new(), global_state: ListState::default(), global_edit: false, snippets_state: ListState::default(), file: None, search: TextArea::default(), search_focused: false, trigger: TextArea::default(), title: TextArea::default(), language: "plain_text".into(), code: false, template:false, rich:false, rich_preview:false,rich_image:None,image_source:TextArea::default(),image_alt:TextArea::default(),image_title:TextArea::default(),image_width:Self::text("640"),image_focus:0, variables:Default::default(), template_dialog:None, fill_base:None, copy_identity:None, rich_fill:None, preview_x: 0, expansion: TextArea::default(), name: TextArea::default(), url: TextArea::default(), editor_focus: 0, editing: None, original_entry: None, original_url: String::new(), prefix: TextArea::default(), original_prefix: String::new(), pending: None, pending_delete: None, selected_ids: std::collections::BTreeSet::new(), selection_anchor: None, move_destination: None, move_audience: None, move_choices: Vec::new(), move_state: ListState::default(), move_from: Screen::Browse, move_items: Vec::new(), pending_batch: None,pending_merge:None, bulk_buttons: Vec::new(), pending_trash: None, recovery_text: TextArea::default(), trash_rows: Vec::new(), trash_state: ListState::default(), trash_buttons: Vec::new(), confirm_from: Screen::Files, status: "Choose a file, or create a new one".into(), error: false, quit: false, toolbar: Vec::new(), list_area: Rect::default(), field_areas: Vec::new(), save_area: Rect::default(), cancel_area: Rect::default(), confirm_buttons: Vec::new(),merge_button:Rect::default() })
    }
    fn cancel_writing(&mut self) {
        if let Some((id,_,_,_))=self.writing.take(){let root=self.settings.config_dir().to_path_buf();std::thread::spawn(move||{let _=typerelay_client::native_ai::NativeAi::request(&root,serde_json::json!({"op":"cancel","id":id}));});self.message("Refinement cancelled",false);}
    }
    fn writing_available(&self) -> bool { let root=self.settings.config_dir();typerelay_client::native_ai::NativeAi::settings(root).ok().and_then(|settings|settings.model).and_then(|id|typerelay_client::native_ai::NativeAi::model(&id).ok()).and_then(|model|typerelay_client::native_ai::NativeAi::path(root,&model).ok()).is_some_and(|path|path.is_file()) }
    fn write_action(&mut self, action: usize) -> Result<()> {
        if action==1 { self.cancel_writing();if self.writing_undo.last().is_some_and(|(_,text)|*text==Self::value(&self.expansion)){self.expansion=self.writing_undo.pop().unwrap().0;}else{self.expansion.undo();}self.rich_preview=false;return Ok(()); }
        if self.writing.is_some(){return Ok(());}
        let draft=self.draft();anyhow::ensure!(!draft.replace.trim().is_empty(),"enter text to refine.");
        anyhow::ensure!(self.writing_available(),"Enable AI and choose a downloaded model in Settings");
        let root=self.settings.config_dir().to_path_buf();let id=uuid::Uuid::new_v4().to_string();let job_id=id.clone();let original=draft.clone();let action="refine";let(sender,receiver)=std::sync::mpsc::channel();
        std::thread::spawn(move||{let _=sender.send(typerelay_client::native_ai::NativeAi::author(&root,&original,action,&job_id));});self.writing=Some((id,draft,action.into(),receiver));Ok(())
    }
    pub fn ai_tick(&mut self)->bool {
        let mut changed=self.operation_tick();
        if self.writing.as_ref().is_some_and(|(_,base,_,_)|self.screen!=Screen::Edit||*base!=self.draft()){self.cancel_writing();changed=true;}
        let written=self.writing.as_ref().and_then(|(_,_,_,receiver)|receiver.try_recv().ok());
        if let Some(result)=written {let(_,base,_,_)=self.writing.take().unwrap();match result.and_then(|proposal|{typerelay_client::native_ai::NativeAi::validate_proposal(&base,&proposal)?;Ok(proposal)}){Ok(proposal) if proposal.replace==base.replace||(base.kind=="plain_text"&&proposal.replace.trim()==base.replace.trim())=>self.message("No changes suggested.",false),Ok(proposal)=>{self.writing_undo.push((self.expansion.clone(),proposal.replace.clone()));self.expansion=Self::text(&proposal.replace);self.rich_preview=false;self.message("Text refined.",false);},Err(error)=>self.message(format!("Refinement failed: {error}"),true)}changed=true;}
        if changed && let Err(error)=self.persist_draft(false) { self.message(format!("Draft NOT saved: {error}"),true); }
        if let Some(dialog)=&mut self.ai_dialog{return dialog.tick()||changed;}
        if !matches!(self.screen,Screen::Files|Screen::Browse){return changed;}
        let query=if self.screen==Screen::Browse{Self::value(&self.search)}else{Self::value(&self.global_search)};
        let scope=if self.screen==Screen::Browse{self.file.as_ref().map(|file|file.id.clone())}else{None};
        if query!=self.search_query||scope!=self.search_scope {self.rebuild_global_hits();changed=true;}
        changed
    }
    fn load_files(db: &Database) -> Result<(Vec<OpenFile>, std::collections::BTreeSet<String>)> {
        let transaction = db.connection.unchecked_transaction()?;
        let files = db.names()?.iter().map(|name| db.editor(name)).collect::<Result<_>>()?;
        let pending_merges = db.pending_merges()?;
        transaction.commit()?;
        Ok((files, pending_merges))
    }
    fn text(value: &str) -> TextArea<'static> { TextArea::new(value.split('\n').map(str::to_owned).collect()) }
    fn value(field: &TextArea<'_>) -> String { field.lines().join("\n") }
    fn global_active(&self) -> bool { !Self::value(&self.global_search).is_empty() }
    fn selected_global(&self) -> Option<&GlobalHit> { if !self.search_done{return None;}self.global_hits.get(self.global_state.selected()?) }
    fn publish_search(&mut self, rows: Vec<typerelay_client::panel::Hit>, preserve_selection: bool) {
        self.search_done=true;
        if let Some(scope)=&self.search_scope {
            self.search_hits=rows.iter().filter(|row|row.library==*scope).filter_map(|row|self.file.as_ref()?.ids.iter().position(|id|*id==row.id)).collect();
            let visible = self.filtered();
            let index = self.search_selection.as_ref().and_then(|(_, id)| visible.iter().position(|index| self.file.as_ref().is_some_and(|file| file.ids[*index] == *id)));
            self.snippets_state.select(index.or_else(|| (!preserve_selection && !visible.is_empty()).then_some(0)));
        }else{
            self.global_hits=rows.into_iter().filter_map(|row|{let file_index=self.files.iter().position(|file|file.id==row.library)?;let entry_index=self.files[file_index].ids.iter().position(|id|*id==row.id)?;Some(GlobalHit{library_id:row.library,snippet_id:row.id,file_index,entry_index})}).collect();
            let index = self.search_selection.as_ref().and_then(|(library, id)| self.global_hits.iter().position(|hit| hit.library_id == *library && hit.snippet_id == *id));
            self.global_state.select(index.or_else(|| (!preserve_selection && !self.global_hits.is_empty()).then_some(0)));
        }
    }
    fn rebuild_global_hits(&mut self) {
        self.rebuild_search(false);
    }
    fn rebuild_search(&mut self, preserve_selection: bool) {
        if !matches!(self.screen,Screen::Files|Screen::Browse){return;}
        if self.search_done {self.search_selection=if self.screen==Screen::Browse{self.file.as_ref().and_then(|file|{let indices=if self.search_query.trim().is_empty(){file.search("")}else{self.search_hits.clone()};let index=*indices.get(self.snippets_state.selected()?)?;Some((file.id.clone(),file.ids.get(index)?.clone()))})}else{self.selected_global().map(|hit|(hit.library_id.clone(),hit.snippet_id.clone()))};}
        self.search_query=if self.screen==Screen::Browse{Self::value(&self.search)}else{Self::value(&self.global_search)};self.search_scope=if self.screen==Screen::Browse{self.file.as_ref().map(|file|file.id.clone())}else{None};self.search_done=false;
        let rows=typerelay_client::panel::Panel::search(&self.store.directory,&self.search_query,self.search_scope.as_deref());
        match rows {Ok(rows)=>self.publish_search(rows, preserve_selection),Err(error)=>{self.publish_search(Vec::new(), preserve_selection);self.message(error.to_string(),true);}}
    }
    fn reload_files(&mut self, preserve_selection: bool) -> Result<()> {
        (self.files, self.pending_merges) = Self::load_files(&Database::open(&self.store.directory)?)?;
        if self.file_state.selected().is_some_and(|index| index > self.files.len()) { self.file_state.select(Some(self.files.len())); }
        self.rebuild_search(preserve_selection);
        Ok(())
    }
    fn library_label(&self, file: &OpenFile) -> String {
        let suffix = if self.pending_merges.contains(&file.id) { " · Merge pending" } else { "" };
        format!("{} ({}){suffix}", file.name, file.entries.len())
    }
    fn draft(&self) -> Match {
        let replacement = Self::value(&self.expansion);
        let literal = self.original_entry.iter().chain(self.draft_record.iter().map(|draft| &draft.entry)).any(|entry| entry.kind == "plain_text" && entry.replace == replacement);
        let dynamic = self.template || !self.variables.is_empty() || (!literal && replacement.contains("{{"));
        let kind = if self.rich { "rich_text" } else if self.code { "code" } else if dynamic { "template" } else { "plain_text" };
        Match { variables: self.variables.clone(), trigger: Self::value(&self.trigger), replace: replacement, title: Self::value(&self.title), kind: kind.into(), language: self.language.clone() }
    }
    fn next_editor_field(&mut self, backwards: bool) {
        let order = [2, 0, 1, 5, 6, 7, 8, 9, 3, 4];
        let index = order.iter().position(|field| *field == self.editor_focus).unwrap_or(0);
        self.editor_focus = order[(index + if backwards { order.len() - 1 } else { 1 }) % order.len()];
    }
    pub(super) fn ensure_idle(&self) -> Result<()> { anyhow::ensure!(self.operation.is_none(),"Finish or cancel the active connection operation before editing"); Ok(()) }
    fn retain_selection(&mut self) { let Some(file) = &self.file else { return; }; self.selected_ids.retain(|id|file.ids.contains(id)); if self.selection_anchor.as_ref().is_some_and(|id|!file.ids.contains(id)) { self.selection_anchor = None; } }
    fn effective_screen(&self) -> Screen { if self.screen == Screen::Confirm { self.confirm_from } else { self.screen } }
	fn html(value:&str)->String{value.replace('&',"&amp;").replace('<',"&lt;").replace('>',"&gt;").replace('"',"&quot;")}
	fn preview_image(&self)->Result<Option<ratatui_image::protocol::Protocol>>{let content=self.draft().value()["content"].clone();let Some(id)=content["assets"].as_array().and_then(|ids|ids.first()).and_then(|id|id.as_str())else{return Ok(None)};let(_,bytes)=typerelay_client::database::Database::open(&self.store.directory)?.asset(id)?.context("Rich-text image is unavailable")?;let image=image::load_from_memory(&bytes)?;#[allow(deprecated)]let mut picker=ratatui_image::picker::Picker::from_fontsize(ratatui_image::FontSize::new(8,16));let environment=std::env::var("TERM").unwrap_or_default().to_lowercase();if environment.contains("kitty"){picker.set_protocol_type(ratatui_image::picker::ProtocolType::Kitty);}else if std::env::var_os("ITERM_SESSION_ID").is_some(){picker.set_protocol_type(ratatui_image::picker::ProtocolType::Iterm2);}else if environment.contains("sixel"){picker.set_protocol_type(ratatui_image::picker::ProtocolType::Sixel);}Ok(Some(picker.new_protocol(image,ratatui::layout::Size::new(40,10),ratatui_image::Resize::Fit(None))?))}
	fn image(&mut self)->Result<()>{let db=typerelay_client::database::Database::open(&self.store.directory)?;let asset=typerelay_client::assets::Assets::import(&db,&Self::value(&self.image_source))?;let alt=Self::html(&Self::value(&self.image_alt));let title=Self::html(&Self::value(&self.image_title));let width=Self::value(&self.image_width);anyhow::ensure!(width.parse::<u16>().is_ok_and(|value|(32..=2048).contains(&value)),"Image width must be 32–2048");self.expansion.insert_str(format!("<img src=\"typerelay-asset:{}\" alt=\"{alt}\" title=\"{title}\" width=\"{width}\">",asset["id"].as_str().context("Missing asset ID")?));self.screen=Screen::Edit;self.rich_preview=false;self.message("Image cached locally; synced devices download it automatically",false);Ok(())}
    fn dirty(&self) -> bool {
        match self.effective_screen() {
            Screen::Edit | Screen::Image => self.draft_record.is_some() || self.original_entry.as_ref() != Some(&self.draft()) || self.move_destination.is_some(),
            Screen::Settings => Self::value(&self.url) != self.original_url || Self::value(&self.prefix) != self.original_prefix,
			_ => false,
        }
    }
    fn message(&mut self, text: impl Into<String>, error: bool) { self.status = text.into(); self.error = error; }
    fn filtered(&self) -> Vec<usize> { if Self::value(&self.search).trim().is_empty(){return self.file.as_ref().map(|file|file.search("")).unwrap_or_default();}
    if !self.search_done||self.search_query!=Self::value(&self.search)||self.search_scope.as_deref()!=self.file.as_ref().map(|file|file.id.as_str()){return Vec::new();}self.search_hits.clone() }
    fn selected(&self) -> Option<usize> { self.filtered().get(self.snippets_state.selected()?).copied() }
    fn apply(&mut self, destination: Destination) -> Result<()> {
        self.cancel_writing();
        if destination != Destination::Quit && self.draft_gate { self.show_drafts()?; if self.draft_gate { return Ok(()); } }
        self.pending = None;
        match destination {
            Destination::Recovery => { self.show_recovery()?; }
            Destination::Trash => { self.load_trash()?; self.screen = Screen::Trash; }
            Destination::Quit => self.quit_preserving()?,
            Destination::Files => {
                self.screen = Screen::Files;
                self.reload_files(self.global_edit)?;
                self.file_state.select(Some(0));
                self.global_edit = false;
            }
            Destination::Browse => self.screen = if self.file.is_some() { Screen::Browse } else { Screen::Files },
            Destination::Settings => {
                self.settings.reload()?;
                self.original_url = self.settings.settings.sync_url.clone();
                self.url = Self::text(&self.original_url);
                self.original_prefix = self.settings.settings.trigger_prefix.clone();
                self.prefix = Self::text(&self.original_prefix);
                self.editor_focus = 0;
                self.screen = Screen::Settings;
            }
        }
        Ok(())
    }
    fn leave(&mut self, destination: Destination) -> Result<()> {
        anyhow::ensure!(self.effective_screen() != Screen::Image, "Finish adding the image or press Esc to cancel");
        self.cancel_writing();
        if self.dirty() {
            self.confirm_from = self.screen;
            self.pending = Some(destination);
            self.screen = Screen::Confirm;
            Ok(())
        } else { self.apply(destination) }
    }
    fn open_selected_file(&mut self) -> Result<()> {
        let index = self.file_state.selected().unwrap_or(0);
        if index == 0 { self.name = TextArea::default(); self.screen = Screen::NewFile; return Ok(()); }
        let id = &self.files.get(index - 1).context("Select a file")?.id;
        let next = Database::open(&self.store.directory)?.editor_id(id)?;
        if self.file.as_ref().is_none_or(|file| file.id != next.id) { self.selected_ids.clear(); self.selection_anchor = None; }
        self.file = Some(next);
        self.search = TextArea::default();
        self.search_focused = false;
        self.global_edit = false;
        self.snippets_state.select(Some(0));
        self.screen = Screen::Browse;
        self.message("", false);
        Ok(())
    }
    fn open_global_hit(&mut self) -> Result<()> {
        let hit = self.selected_global().cloned().context("Select a snippet")?;
        let current = Database::open(&self.store.directory)?.editor_id(&hit.library_id).context("Library changed; search again")?;
        self.edit_hit(current, &hit.snippet_id)
    }
    pub fn open_launcher_hit(&mut self, target: &EditTarget) -> bool {
        if self.draft_gate || self.workflow.is_some() || self.screen != Screen::Files { return false; }
        let result = (|| -> Result<()> {
            self.check_identity()?;
            let db = Database::open(&self.store.directory)?;
            let transaction = db.connection.unchecked_transaction()?;
            Panel::editable_hit(&db, target)?;
            let file = db.editor_id(&target.library)?;
            transaction.commit()?;
            self.edit_hit(file, &target.id)
        })();
        if let Err(error) = result { self.message(error.to_string(), true); }
        true
    }
    fn edit_hit(&mut self, current: OpenFile, id: &str) -> Result<()> {
        let index = current.ids.iter().position(|candidate| candidate == id).context("Snippet moved or was removed; search again")?;
        let previous_file = self.file.replace(current);
        let previous_search = std::mem::take(&mut self.search);
        let previous_state = std::mem::take(&mut self.snippets_state);
        self.snippets_state.select(Some(index));
        match self.edit(false) {
            Ok(()) => { self.global_edit = true; Ok(()) }
            Err(error) => { self.file = previous_file; self.search = previous_search; self.snippets_state = previous_state; Err(error) }
        }
    }
    fn edit(&mut self, new: bool) -> Result<()> {
        anyhow::ensure!(self.draft_record.is_none(), "Save or discard the active draft before editing another snippet");
        self.ensure_idle()?;
        self.settings.reload()?;
        self.move_destination = None;
        let file = self.file.as_ref().context("Choose a file first")?;
        self.move_audience = file.audience.clone();
        Database::open(&self.store.directory)?.editable(&file.id)?;
        self.editing = if new { None } else { Some(self.selected().context("Select a snippet")?) };
        let entry = self.editing.map(|index| file.entries[index].clone()).unwrap_or(Match { variables: Default::default(), trigger: String::new(), replace: String::new(), ..Match::default() });
		self.title = Self::text(&entry.title); self.language = entry.language.clone(); self.code = entry.kind == "code"; self.template=entry.kind=="template"; self.rich=entry.kind=="rich_text";self.rich_preview=false;self.rich_image=None; self.variables=entry.variables.clone();
        self.trigger = Self::text(&entry.trigger);
        self.trigger.move_cursor(ratatui_textarea::CursorMove::End);
        self.expansion = Self::text(&entry.replace); self.expansion.set_hard_tab_indent(true);
        self.original_entry = Some(entry);
        self.editor_focus = 0;
        self.screen = Screen::Edit;
        self.writing_undo.clear();
        self.message("", false);
        Ok(())
    }
    fn save(&mut self) -> Result<()> {
        self.cancel_writing();
        match self.effective_screen() {
            Screen::Edit => {
                self.save_snippet(false)?;
            }
            Screen::Settings => {
                self.settings.save(&Self::value(&self.url), &Self::value(&self.prefix))?;
                self.original_url = self.settings.settings.sync_url.clone();
                self.original_prefix = self.settings.settings.trigger_prefix.clone();
                self.screen = if self.file.is_some() { Screen::Browse } else { Screen::Files };
                self.message("Settings saved.", false);
            }
            Screen::NewFile => {
                self.file = Some(self.store.create(Self::value(&self.name).trim())?);
                self.reload_files(false)?;
                self.search = TextArea::default();
                self.snippets_state.select(None);
                self.screen = Screen::Browse;
                self.message("Library created.", false);
            }
            _ => (),
        }
        Ok(())
    }
    fn load_trash(&mut self) -> Result<()> {
        self.trash_rows = typerelay_client::database::Database::open(&self.store.directory)?.trash()?;
        self.trash_state.select(if self.trash_rows.is_empty() { None } else { Some(self.trash_state.selected().unwrap_or(0).min(self.trash_rows.len()-1)) });
        Ok(())
    }
    fn trash_request(&mut self, action: &str) -> Result<()> {
        let db = typerelay_client::database::Database::open(&self.store.directory)?;
        let targets = if action == "trash" {
            anyhow::ensure!(self.screen == Screen::Browse, "Select a library first");
            let file = self.file.as_ref().context("Select a library first")?;
            let library = db.library(&file.id)?;
            anyhow::ensure!(library["permissions"]["manage"] == true, "Library management permission required");
            vec![serde_json::json!({"type":"library","id":file.id,"library":file.id,"revision":library["revision"]})]
        } else if action == "purge" { self.trash_rows.iter().filter(|row| row["can_purge"] == true).cloned().collect() }
        else { vec![self.trash_rows.get(self.trash_state.selected().unwrap_or(0)).context("Select a Trash item")?.clone()] };
        anyhow::ensure!(!targets.is_empty(), "No eligible Trash items");
        self.confirm_from = self.screen;
        self.pending_trash = Some((action.into(), targets));
        self.screen = Screen::Confirm;
        Ok(())
    }
    fn selected_items(&self) -> Result<Vec<serde_json::Value>> {
        let file = self.file.as_ref().context("Choose a library")?;
        let ids: Vec<String> = if self.selected_ids.is_empty() { vec![file.ids[self.selected().context("Select a snippet")?].clone()] } else { self.selected_ids.iter().cloned().collect() };
        typerelay_client::database::Database::open(&self.store.directory)?.batch_items(file, &ids)
    }
    fn select_row(&mut self, range: bool) -> Result<()> {
        let file = self.file.as_ref().context("Choose a library")?;
        typerelay_client::database::Database::open(&self.store.directory)?.editable(&file.id)?;
        let index = self.selected().context("Select a snippet")?;
        let id = file.ids[index].clone();
        let visible: Vec<_> = self.filtered().iter().map(|index|file.ids[*index].clone()).collect();
        if range {
            let anchor = self.selection_anchor.as_ref().and_then(|id|visible.iter().position(|item|item == id)).unwrap_or(self.snippets_state.selected().unwrap_or(0));
            let current = self.snippets_state.selected().unwrap_or(0);
            self.selected_ids.extend(visible[anchor.min(current)..=anchor.max(current)].iter().cloned());
            if self.selection_anchor.is_none() { self.selection_anchor = Some(id); }
        } else {
            if !self.selected_ids.remove(&id) { self.selected_ids.insert(id.clone()); }
            self.selection_anchor = Some(id);
        }
        Ok(())
    }
    fn request_move(&mut self) -> Result<()> {
        anyhow::ensure!(matches!(self.screen, Screen::Browse | Screen::Edit), "Choose a snippet first");
        let file = self.file.as_ref().context("Choose a library")?;
        let db = typerelay_client::database::Database::open(&self.store.directory)?;
        db.editable(&file.id)?;
        let mut choices = db.destinations(&file.id)?;
        self.move_items = if self.screen == Screen::Edit {
            anyhow::ensure!(self.editing.is_some(), "Save a new snippet before moving it");
            choices.insert(0, db.library(&file.id)?);
            Vec::new()
        } else { self.selected_items()? };
        anyhow::ensure!(!choices.is_empty(), "No other editable libraries with the same sync status");
        self.move_choices = choices;
        self.move_state.select(Some(0));
        self.move_from = self.screen;
        self.screen = Screen::Move;
        Ok(())
    }
	fn request_merge(&mut self)->Result<()>{anyhow::ensure!(self.screen==Screen::Files,"Open the library picker first");anyhow::ensure!(!self.global_active(),"Clear search before merging a library");let index=self.file_state.selected().unwrap_or(0);anyhow::ensure!(index>0,"Choose a library to merge");let id=&self.files.get(index-1).context("Choose a source library")?.id;let db=typerelay_client::database::Database::open(&self.store.directory)?;let transaction=db.connection.unchecked_transaction()?;let source=db.editor_id(id)?;let source_version=db.merge_version(&source.id)?;let mut choices=db.merge_destinations(&source.id)?;for library in &mut choices{let id=library["_id"].as_str().context("Missing destination ID")?.to_owned();library["merge_version"]=serde_json::json!(db.merge_version(&id)?);library["merge_sync"]=serde_json::json!(if db.synced(&id)?{"Synced"}else{"Local only"});library["merge_count"]=serde_json::json!(db.records(&id)?.iter().filter(|record|record["state"]=="active").count());}transaction.commit()?;anyhow::ensure!(!choices.is_empty(),"No eligible destination. Upload a local destination before merging a synced library into it.");self.move_choices=choices;self.move_items=vec![serde_json::json!({"source":source.id,"version":source_version,"name":source.name,"count":source.entries.len()})];self.move_state.select(Some(0));self.move_from=Screen::Files;self.screen=Screen::Move;Ok(())}
    fn choose_move(&mut self) -> Result<()> {
        let choice = self.move_choices.get(self.move_state.selected().unwrap_or(0)).context("Choose a destination")?;
        let destination = choice["_id"].as_str().context("Missing destination")?.to_owned();
		let source=if self.move_from==Screen::Files{self.move_items.first().and_then(|item|item["source"].as_str()).context("Missing merge source")?.to_owned()}else{self.file.as_ref().context("Choose a source")?.id.clone()};
        if self.move_from == Screen::Edit {
            self.move_destination = (destination != source).then_some(destination);
            self.move_audience = Some(Database::audience(choice).to_owned());
            self.screen = Screen::Edit;
		}else if self.move_from==Screen::Files{let count=self.move_items.first().and_then(|item|item["count"].as_u64()).unwrap_or(0)as usize;self.pending_merge=Some((source,destination,count,self.move_items[0]["version"].as_str().context("Missing source version")?.to_owned(),choice["merge_version"].as_str().context("Missing destination version")?.to_owned()));self.confirm_from=Screen::Move;self.screen=Screen::Confirm;
		}else {
            self.pending_batch = Some((source, Some(destination), self.move_items.clone()));
            self.confirm_from = Screen::Move;
            self.screen = Screen::Confirm;
        }
        Ok(())
    }
    fn request_delete(&mut self) -> Result<()> {
        anyhow::ensure!(self.screen == Screen::Browse, "Choose a saved snippet from the list first");
        if !self.selected_ids.is_empty() {
            self.pending_batch = Some((self.file.as_ref().unwrap().id.clone(), None, self.selected_items()?));
            self.confirm_from = Screen::Browse; self.screen = Screen::Confirm; return Ok(());
        }
        let index = self.selected().context("Select a snippet to delete")?;
        let file = self.file.as_ref().context("Choose a file first")?;
        typerelay_client::sync::Sync::editable(self.settings.config_dir(), &self.store.directory, &file.name)?;
        self.pending_delete = Some(index);
        self.confirm_from = Screen::Browse;
        self.screen = Screen::Confirm;
        Ok(())
    }
    fn confirm(&mut self, choice: usize) -> Result<()> {
		if let Some((source,destination,_,source_version,destination_version))=self.pending_merge.clone(){if choice==0{let queued=typerelay_client::database::Database::open(&self.store.directory)?.merge_reviewed(&source,&destination,&source_version,&destination_version)?;if queued{let _=typerelay_client::sync::Sync::trigger(self.settings.config_dir());}self.reload_files(false)?;self.file_state.select(Some(0));self.screen=Screen::Files;self.message(if queued{"Merge queued"}else{"Libraries merged"},false);}else{self.screen=Screen::Files;}self.pending_merge=None;return Ok(());}
        if let Some((source, destination, items)) = self.pending_batch.clone() {
            if choice == 0 {
                let db = Database::open(&self.store.directory)?;
                let reviewed = destination.as_ref().map(|id| self.move_choices.iter().find(|row| row["_id"] == *id).context("Choose a destination again")).transpose()?;
                db.batch_reviewed(&source, reviewed, &items)?;
                self.file = Some(db.editor_id(&source)?);
                self.selected_ids.clear(); self.selection_anchor = None; self.snippets_state.select(Some(0));
                self.screen = Screen::Browse;self.rebuild_global_hits();
                self.message(if destination.is_some() { "Selected snippets moved" } else { "Selected snippets moved to Trash" }, false);
            } else { self.screen = self.confirm_from; }
            self.pending_batch = None;
            return Ok(());
        }
        if let Some((action, targets)) = self.pending_trash.clone() {
            if choice == 0 {
                let db = typerelay_client::database::Database::open(&self.store.directory)?;
                if action == "purge" { db.empty(&targets)?; } else { db.trash_action(&targets[0], &action)?; }
                self.message(if action == "restore" { "Restored" } else if action == "purge" { "Eligible Trash items removed" } else { "Library moved to Trash" }, false);
            }
            self.pending_trash = None;
            if self.confirm_from == Screen::Trash { self.load_trash()?; self.screen = Screen::Trash; }
            else if choice == 0 { self.file = None; self.apply(Destination::Files)?; }
            else { self.screen = self.confirm_from; }
            return Ok(());
        }
        if let Some(index) = self.pending_delete {
            if choice == 0 {
                let file = self.file.as_ref().context("Choose a file first")?;
                typerelay_client::sync::Sync::editable(self.settings.config_dir(), &self.store.directory, &file.name)?;
                let saved = self.store.delete(file, index)?;
                self.file = Some(saved);
                self.screen = Screen::Browse;self.rebuild_global_hits();
                let count = self.filtered().len();
                self.snippets_state.select(if count == 0 { None } else { Some(self.snippets_state.selected().unwrap_or(0).min(count - 1)) });
                self.message("Snippet moved to Trash. Enrolled libraries sync automatically.", false);
            }
            self.pending_delete = None;
            self.screen = Screen::Browse;
            return Ok(());
        }
        let destination = self.pending.unwrap_or(Destination::Browse);
        match choice {
            0 => { self.save()?; self.apply(destination) }
            1 => { self.discard_active()?; self.screen = Screen::Browse; self.apply(destination) },
            _ => { self.screen = self.confirm_from; self.pending = None; Ok(()) },
        }
    }
    fn record_copy(&self, characters: usize) {
        if let Some((library,snippet))=&self.copy_identity && let Err(error)=typerelay_client::database::Database::open(&self.store.directory).and_then(|db|db.usage(library,snippet,"copy","terminal",characters)) { eprintln!("TypeRelay usage could not be queued: {error}"); }
    }
    fn copy_status(rich:bool,cursor:bool,enter:usize,tab:usize)->&'static str {
        match (cursor,enter>0,tab>0) {
            (true,_,_)=>"Copied text; cursor positioning omitted",
            (false,true,true)=>"Copied; Enter and Tab key actions omitted",
            (false,true,false)=>"Copied; Enter key actions omitted",
            (false,false,true)=>"Copied; Tab key actions omitted",
            _ if rich=>"Copied rich text",
            _=>"Copied",
        }
    }
    fn copy_current(&mut self) -> Result<()> {
        if self.screen==Screen::Recovery { typerelay_client::clipboard::PasteJob::copy_text(Self::value(&self.recovery_text))?; self.message("Copied recovery records",false); return Ok(()); }
        self.copy_identity=match self.screen { Screen::Edit=>self.file.as_ref().and_then(|file|self.editing.and_then(|index|file.ids.get(index)).map(|id|(file.id.clone(),id.clone()))), Screen::Browse=>self.file.as_ref().and_then(|file|self.selected().and_then(|index|file.ids.get(index)).map(|id|(file.id.clone(),id.clone()))), Screen::Files=>self.selected_global().map(|hit|(hit.library_id.clone(),hit.snippet_id.clone())), _=>None };

        let (entry, base) = match self.screen {
            Screen::Edit => (self.draft(), self.file.as_ref().map(|file| (file.id.clone(), file.revision))),
            Screen::Browse => {
                let file = self.file.as_ref().context("Choose a library")?;
                (file.entries[self.selected().context("Select a snippet")?].clone(), Some((file.id.clone(), file.revision)))
            }
            Screen::Files => {
                let hit = self.selected_global().context("Select a snippet")?;
                let (file, entry) = hit.resolve(&self.files).context("Snippet changed. Search again")?;
                (entry.clone(), Some((file.id.clone(), file.revision)))
            }
            _ => return Ok(()),
        };
        if entry.kind == "rich_text" {
            let content = entry.value()["content"].clone();
            let (result, _) = typerelay_client::panel::Panel::rich_payload(&self.store.directory, &content, Default::default(), true)?;
            if result.fields.is_empty() {
                let (result, payload) = typerelay_client::panel::Panel::rich_payload(&self.store.directory, &content, Default::default(), false)?;
                typerelay_client::clipboard::PasteJob::copy_payload(payload)?;self.record_copy(result.characters);
                self.message(Self::copy_status(true,false,result.enter_actions,result.tab_actions), false);
            } else {
                self.fill_base = base;
                self.rich_fill = Some(content);
                self.template_dialog = Some(crate::template_dialog::Dialog::fill(typerelay_core::template::Template { text: entry.replace, variables: entry.variables })?);
            }
        } else if entry.kind == "template" {
            let template = typerelay_core::template::Template { text: entry.replace.clone(), variables: entry.variables.clone() };
            if template.fields().map_err(anyhow::Error::msg)?.is_empty() {
                let rendered = typerelay_client::templates::Templates::render(&entry.value()["content"], Default::default(), false)?;
                let characters=rendered.text.chars().count();typerelay_client::clipboard::PasteJob::copy_text(rendered.text)?;self.record_copy(characters);
                self.message(Self::copy_status(false,rendered.cursor.is_some(),rendered.enter_actions,rendered.tab_actions), false);
            } else {
                self.fill_base = base;
                self.template_dialog = Some(crate::template_dialog::Dialog::fill(template)?);
            }
        } else {
            let characters=entry.replace.chars().count();typerelay_client::clipboard::PasteJob::copy_text(entry.replace)?;self.record_copy(characters);
            self.message("Copied", false);
        }
        Ok(())
    }
    fn can_copy(&self) -> bool {
        match self.screen {
            Screen::Files => self.selected_global().and_then(|hit| hit.resolve(&self.files)).is_some(),
            Screen::Browse => self.selected().is_some(),
            Screen::Edit | Screen::Recovery => true,
            _ => false,
        }
    }
    fn toolbar_action(&mut self, index: usize) -> Result<()> {
        match index {
            0 => self.leave(Destination::Files),
            1 if self.screen == Screen::Browse => self.edit(true),
            1 => { self.message("Choose a library first", false); Ok(()) },
            2 => { typerelay_client::sync::Sync::trigger(self.settings.config_dir())?; self.message("Sync requested.", false); Ok(()) },
            3 => self.leave(Destination::Settings),
            4 => self.request_delete(),
            5 => self.leave(Destination::Trash),
            6 if self.can_copy() => self.copy_current(),
            7 => self.leave(Destination::Quit),
            8 => self.leave(Destination::Recovery),
            _ => Ok(()),
        }
    }
    fn move_selection(&mut self, down: bool) {
        let count = if self.screen == Screen::Files { if self.global_active() { self.global_hits.len() } else { self.files.len() + 1 } } else { self.filtered().len() };
        let state = if self.screen == Screen::Files { if self.global_active() { &mut self.global_state } else { &mut self.file_state } } else { &mut self.snippets_state };
        if count == 0 { state.select(None); return; }
        let next = state.selected().map_or(0, |current| if down { (current + 1).min(count - 1) } else { current.saturating_sub(1) });
        state.select(Some(next));
    }
    fn abbreviation_input(&mut self, event: Event) {
        match event {
            Event::Key(key) if key.code == KeyCode::Char(self.settings.settings.trigger_prefix.chars().next().unwrap_or(Engine::DEFAULT_PREFIX)) => (),
            Event::Paste(text) => Self::single_input(&mut self.trigger, Event::Paste(text.strip_prefix(self.settings.settings.trigger_prefix.as_str()).unwrap_or(&text).to_owned())),
            other => Self::single_input(&mut self.trigger, other),
        }
    }
    fn single_input(field: &mut TextArea<'static>, event: Event) {
        if let Event::Key(key) = &event
            && matches!(key.code, KeyCode::Enter | KeyCode::Tab) { return; }
        if let Event::Paste(text) = event { field.insert_str(text.replace(['\r', '\n', '\t'], " ")); } else { field.input(event); }
    }
    pub fn handle(&mut self, event: Event) {
        if matches!(self.screen,Screen::Files|Screen::Browse) { self.ai_tick(); }
        if let Err(error) = self.handle_inner(event) { self.message(format!("{error:#}"), true); }
        if self.writing.as_ref().is_some_and(|(_,base,_,_)|self.screen!=Screen::Edit||*base!=self.draft()){self.cancel_writing();}
        self.ai_tick();
        if let Err(error)=self.persist_draft(false) { self.message(format!("Draft NOT saved: {error}"),true); }
    }
    fn handle_inner(&mut self, event: Event) -> Result<()> {
        if self.workflow.is_some() { return self.workflow_event(event); }
        if let Some(dialog)=&mut self.template_dialog {
            if let Some(outcome)=dialog.event(event) { match outcome {
                crate::template_dialog::Outcome::Cancel=>(),
                crate::template_dialog::Outcome::Definition{name,variable,insert}=>{
                    if let Some(variable)=variable{self.variables.insert(name.clone(),variable);if !self.rich{self.template=true;}}
                    if insert {
                        let token=format!("{{{{{name}}}}}");
                        if self.rich&&matches!(name.as_str(),"key:enter"|"key:tab") {
                            let cursor=self.expansion.cursor();
                            let (start,end)=self.expansion.selection_range().unwrap_or(((cursor.0,cursor.1),(cursor.0,cursor.1)));
                            let lines=self.expansion.lines();
                            let before=if start.1>0 {"\n\n"} else if start.0>0&&!lines[start.0-1].trim().is_empty() {"\n"} else {""};
                            let after=if end.1<lines[end.0].chars().count() {"\n\n"} else if lines.get(end.0+1).is_some_and(|line|!line.trim().is_empty()) {"\n"} else {""};
                            self.expansion.insert_str(format!("{before}{token}{after}"));
                        } else {
                            self.expansion.insert_str(token);
                        }
                    }
                },
				crate::template_dialog::Outcome::Copy{rendered,values}=>{
					if let Some((id,revision))=&self.fill_base{let current=Database::open(&self.store.directory)?.editor_id(id)?;anyhow::ensure!(current.revision==*revision,"Library changed; reopen the template before copying");}
					if let Some(content)=&self.rich_fill{let(result,payload)=typerelay_client::panel::Panel::rich_payload(&self.store.directory,content,values,false)?;typerelay_client::clipboard::PasteJob::copy_payload(payload)?;self.record_copy(result.characters);self.message(Self::copy_status(true,false,result.enter_actions,result.tab_actions),false);}else{let characters=rendered.text.chars().count();typerelay_client::clipboard::PasteJob::copy_text(rendered.text)?;self.record_copy(characters);self.message(Self::copy_status(false,rendered.cursor.is_some(),rendered.enter_actions,rendered.tab_actions),false);}
				}
			} self.template_dialog=None; self.fill_base=None;self.rich_fill=None; } return Ok(());
        }
        if matches!(&event, Event::Key(key) if key.kind!=KeyEventKind::Release && key.modifiers.contains(KeyModifiers::CONTROL) && key.code==KeyCode::Char('p')) {
            anyhow::ensure!(self.screen != Screen::Image, "Finish adding the image or press Esc to cancel");
            self.workflow=Some(if self.draft_gate||self.screen==Screen::Edit||self.effective_screen()==Screen::Edit{Workflow::editor_commands()}else{Workflow::commands()}); return Ok(()); }

        if let Some(dialog)=&mut self.ai_dialog {if dialog.event(event).is_some(){self.ai_dialog=None;}return Ok(());}
        if matches!(&event,Event::Key(key) if key.kind!=KeyEventKind::Release&&key.code==KeyCode::Esc)&&self.writing.is_some(){self.cancel_writing();return Ok(());}
        if matches!(&event,Event::Key(key) if key.kind!=KeyEventKind::Release&&key.modifiers.contains(KeyModifiers::CONTROL)&&key.code==KeyCode::Char('g')) {
            if self.screen==Screen::Edit{return self.write_action(0);}
            if self.screen==Screen::Settings{self.ai_dialog=Some(crate::ai_dialog::Dialog::new(self.settings.config_dir().to_path_buf()));return Ok(());}
        }
        if self.screen==Screen::Edit&&matches!(&event,Event::Key(key) if key.kind!=KeyEventKind::Release&&key.modifiers.contains(KeyModifiers::CONTROL)&&key.code==KeyCode::Char('z')){return self.write_action(1);}
        if let Event::Key(key) = event {
            if key.kind == KeyEventKind::Release { return Ok(()); }
            if self.screen == Screen::Move {
                match key.code {
                    KeyCode::Esc => self.screen = self.move_from,
                    KeyCode::Enter => self.choose_move()?,
                    KeyCode::Down => self.move_state.select(Some((self.move_state.selected().unwrap_or(0)+1).min(self.move_choices.len().saturating_sub(1)))),
                    KeyCode::Up => self.move_state.select(Some(self.move_state.selected().unwrap_or(0).saturating_sub(1))),
                    _ => (),
                }
                return Ok(());
            }
            if self.screen == Screen::Confirm {
				if self.pending_merge.is_some(){return if key.code==KeyCode::Char('m'){self.confirm(0)}else if matches!(key.code,KeyCode::Esc|KeyCode::Enter){self.confirm(1)}else{Ok(())};}
                if let Some((_, destination, _)) = &self.pending_batch {
                    return if key.code == KeyCode::Char(if destination.is_some() { 'm' } else { 'd' }) { self.confirm(0) } else if matches!(key.code, KeyCode::Esc | KeyCode::Enter) { self.confirm(1) } else { Ok(()) };
                }
                if let Some((action, _)) = &self.pending_trash {
                    let expected = if action == "restore" { 'r' } else if action == "purge" { 'e' } else { 'd' };
                    return if key.code == KeyCode::Char(expected) { self.confirm(0) } else if matches!(key.code, KeyCode::Esc | KeyCode::Enter | KeyCode::Char('c')) { self.confirm(1) } else { Ok(()) };
                }
                if self.pending_delete.is_some() { return match key.code { KeyCode::Char('d') => self.confirm(0), KeyCode::Esc | KeyCode::Enter | KeyCode::Char('c') => self.confirm(1), _ => Ok(()) }; }
                return match key.code { KeyCode::Char('q') => self.quit_preserving(), KeyCode::Char('s') => self.confirm(0), KeyCode::Char('d') => self.confirm(1), KeyCode::Char('c') | KeyCode::Esc | KeyCode::Enter => self.confirm(2), _ => Ok(()) };
            }
            if matches!(key.code, KeyCode::Char('c' | 'C')) && key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::SUPER | KeyModifiers::META) {
                return if self.can_copy() { self.copy_current() } else { Ok(()) };
            }
            if key.modifiers.contains(KeyModifiers::CONTROL) {
                match key.code {
					KeyCode::Char('s') if self.screen==Screen::Image=>return self.image(),
                    KeyCode::Char('a') if self.screen == Screen::Browse && !self.search_focused => {
                        let file = self.file.as_ref().context("Choose a library")?;
                        typerelay_client::database::Database::open(&self.store.directory)?.editable(&file.id)?;
                        self.selected_ids = self.filtered().iter().map(|index|file.ids[*index].clone()).collect(); self.selection_anchor = None; return Ok(());
                    }
                    KeyCode::Char('d') if self.screen == Screen::Browse && !self.search_focused => { self.selected_ids.clear(); self.selection_anchor = None; return Ok(()); }
                    KeyCode::Char('m') if self.screen == Screen::Edit => return self.request_move(),
                    KeyCode::Char('q') => return self.leave(Destination::Quit),
                    KeyCode::Char('s') => return self.save(),
                    KeyCode::Char('t') if self.screen == Screen::Edit && self.editor_focus == 1 => { self.expansion.insert_str("\t"); return Ok(()); }
                    _ => (),
                }
            }
            match key.code {
                KeyCode::F(1) => return self.toolbar_action(0),
                KeyCode::F(2) if self.screen == Screen::Edit => { self.next_editor_field(key.modifiers.contains(KeyModifiers::SHIFT)); return Ok(()); }
                KeyCode::F(9) if self.screen == Screen::Edit => { if self.rich{self.rich=false;self.code=false;}else if self.code{self.code=false;self.rich=true;}else{self.code=true;self.rich=false;}self.template=false;self.rich_preview=false;self.message(if self.rich{"Type: Rich text"}else if self.code { "Type: Code" } else { "Type: Text" }, false); return Ok(()); }
				KeyCode::F(12) if self.screen==Screen::Edit&&self.rich=>{self.rich_preview = !self.rich_preview;self.rich_image=if self.rich_preview{self.preview_image()?}else{None};self.message(if self.rich_preview{"Rich-text preview"}else{"Rich-text Markdown source"},false);return Ok(());}
				KeyCode::F(11) if self.screen == Screen::Edit && !self.code => { self.template_dialog=Some(crate::template_dialog::Dialog::variables(typerelay_core::template::Template{text:Self::value(&self.expansion),variables:self.variables.clone()})?);return Ok(()); }
                KeyCode::F(10) if matches!(self.screen, Screen::Edit | Screen::Browse) || (self.screen == Screen::Files && self.global_active()) => return self.copy_current(),
                KeyCode::F(2) if self.screen != Screen::Image => return self.toolbar_action(1),
                KeyCode::F(5) => return self.toolbar_action(2),
                KeyCode::F(6) => return self.toolbar_action(3),
                KeyCode::F(8) => return self.request_move(),
                KeyCode::F(12) if self.screen!=Screen::Edit => return self.leave(Destination::Recovery),
                KeyCode::F(7) => return self.toolbar_action(5),
				KeyCode::F(4) if self.screen==Screen::Edit&&self.rich=>{self.image_source=TextArea::default();self.image_alt=TextArea::default();self.image_title=TextArea::default();self.image_width=Self::text("640");self.image_focus=0;self.screen=Screen::Image;self.message("Add a local or remote image",false);return Ok(());}
                KeyCode::F(4) if self.screen == Screen::Browse => return self.trash_request("trash"),
                KeyCode::F(3) => return self.toolbar_action(4),
                _ => (),
            }
            match self.screen {
                Screen::Recovery => match key.code { KeyCode::Esc=>self.apply(Destination::Files)?, KeyCode::Up|KeyCode::Down|KeyCode::Left|KeyCode::Right|KeyCode::PageUp|KeyCode::PageDown|KeyCode::Home|KeyCode::End=>{self.recovery_text.input(Event::Key(key));}, _=>() },
                Screen::Trash => match key.code {
                    KeyCode::Esc => self.apply(Destination::Files)?,
                    KeyCode::Char('r') | KeyCode::Enter => self.trash_request("restore")?,
                    KeyCode::Char('e') => self.trash_request("purge")?,
                    KeyCode::Down => { if !self.trash_rows.is_empty() { self.trash_state.select(Some((self.trash_state.selected().unwrap_or(0)+1).min(self.trash_rows.len()-1))); } }
                    KeyCode::Up => self.trash_state.select(Some(self.trash_state.selected().unwrap_or(0).saturating_sub(1))),
                    _ => (),
                },
                Screen::Files => match key.code {
                    KeyCode::Right if self.global_active() && !self.global_search_focused => self.preview_x = self.preview_x.saturating_add(4),
                    KeyCode::Left if self.global_active() && !self.global_search_focused => self.preview_x = self.preview_x.saturating_sub(4),
                    KeyCode::Down => self.move_selection(true),
                    KeyCode::Up => self.move_selection(false),
                    KeyCode::Esc if self.global_search_focused => self.global_search_focused = false,
                    KeyCode::Esc => self.leave(Destination::Quit)?,
                    KeyCode::Enter if self.global_search_focused => self.global_search_focused = false,
                    KeyCode::Enter if self.global_active() => self.open_global_hit()?,
                    KeyCode::Enter => self.open_selected_file()?,
                    KeyCode::Char('/') if !self.global_search_focused => self.global_search_focused = true,
                    KeyCode::Tab => self.global_search_focused = !self.global_search_focused,
                    _ if self.global_search_focused => { Self::single_input(&mut self.global_search, Event::Key(key)); }
                    KeyCode::Char('j') => self.move_selection(true),
                    KeyCode::Char('k') => self.move_selection(false),
					KeyCode::Char('m') if !self.global_active() => self.request_merge()?,
                    _ => (),
                },
                Screen::Browse => match key.code {
                    KeyCode::Down | KeyCode::Up if key.modifiers.contains(KeyModifiers::SHIFT) && !self.search_focused => {
                        if self.selection_anchor.is_none() { self.selection_anchor = self.selected().map(|index|self.file.as_ref().unwrap().ids[index].clone()); }
                        self.move_selection(key.code == KeyCode::Down); self.select_row(true)?;
                    }
                    KeyCode::Right if !self.search_focused => self.preview_x = self.preview_x.saturating_add(4),
                    KeyCode::Left if !self.search_focused => self.preview_x = self.preview_x.saturating_sub(4),
                    KeyCode::Char(' ') if !self.search_focused => self.select_row(false)?,
                    KeyCode::Down => self.move_selection(true), KeyCode::Up => self.move_selection(false),
                    KeyCode::Esc if self.search_focused => self.search_focused = false,
                    KeyCode::Esc => self.leave(Destination::Files)?,
                    KeyCode::Enter if self.search_focused => self.search_focused = false,
                    KeyCode::Enter => self.edit(false)?,
                    KeyCode::Delete if !self.search_focused => self.request_delete()?,
                    KeyCode::Char('/') if !self.search_focused => self.search_focused = true,
                    KeyCode::Tab => self.search_focused = !self.search_focused,
                    _ if self.search_focused => {
                        Self::single_input(&mut self.search, Event::Key(key));
                        if Self::value(&self.search) != self.search_query { self.snippets_state.select(Some(0)); }
                    }
                    _ => (),
                },
                Screen::Edit => match key.code {
                    KeyCode::Enter if self.editor_focus>=5=>return self.handle_inner(Event::Key(KeyEvent::new(KeyCode::F([8,9,11,12,4][self.editor_focus-5]),KeyModifiers::NONE))),
                    KeyCode::Enter if self.editor_focus>=3=>self.write_action(self.editor_focus-3)?,
                    _ if self.editor_focus>=3&&!matches!(key.code,KeyCode::Tab|KeyCode::BackTab|KeyCode::Esc)=>(),
                    KeyCode::Esc => self.leave(if self.global_edit { Destination::Files } else { Destination::Browse })?,
                    KeyCode::Tab if self.editor_focus == 1 && self.code && key.modifiers.is_empty() => { self.expansion.insert_str(&self.indent); }
                    KeyCode::Tab | KeyCode::BackTab => self.next_editor_field(key.code == KeyCode::BackTab || key.modifiers.contains(KeyModifiers::SHIFT)),
                    KeyCode::Enter if self.editor_focus == 1 && self.code => {
                        let cursor = self.expansion.cursor();
                        let (row, column) = self.expansion.selection_range().map(|range| range.0).unwrap_or((cursor.0, cursor.1));
                        let indent: String = self.expansion.lines()[row].chars().take(column).take_while(|c| matches!(c, ' ' | '\t')).collect();
                        self.expansion.insert_str(format!("\n{indent}"));
                    }
                    KeyCode::Enter if self.editor_focus == 0 => self.editor_focus = 1,
                    _ if self.editor_focus == 0 => self.abbreviation_input(Event::Key(key)),
                    _ if self.editor_focus == 2 => Self::single_input(&mut self.title, Event::Key(key)),
					_ if self.rich_preview=>(),
                    _ => { self.expansion.input(Event::Key(key)); }
                },
				Screen::Image=>match key.code{KeyCode::Esc=>self.screen=Screen::Edit,KeyCode::Tab|KeyCode::BackTab|KeyCode::F(2)=>{let backwards=key.code==KeyCode::BackTab||key.modifiers.contains(KeyModifiers::SHIFT);self.image_focus=if backwards{(self.image_focus+3)%4}else{(self.image_focus+1)%4};},KeyCode::Enter if self.image_focus==3=>self.image()?,_=>match self.image_focus{0=>Self::single_input(&mut self.image_source,Event::Key(key)),1=>Self::single_input(&mut self.image_alt,Event::Key(key)),2=>Self::single_input(&mut self.image_title,Event::Key(key)),_=>Self::single_input(&mut self.image_width,Event::Key(key))}},
                Screen::NewFile => match key.code { KeyCode::Enter => self.save()?, KeyCode::Esc => self.apply(Destination::Files)?, _ => Self::single_input(&mut self.name, Event::Key(key)) },
                Screen::Settings => match key.code { KeyCode::Esc => self.leave(Destination::Browse)?, KeyCode::Tab | KeyCode::BackTab => self.editor_focus = 1 - self.editor_focus, _ if self.editor_focus == 0 => Self::single_input(&mut self.url, Event::Key(key)), _ => Self::single_input(&mut self.prefix, Event::Key(key)) },
                Screen::Confirm | Screen::Move => (),
            }
        } else if let Event::Paste(text) = event {
            match self.screen {
				Screen::Image=>match self.image_focus{0=>Self::single_input(&mut self.image_source,Event::Paste(text)),1=>Self::single_input(&mut self.image_alt,Event::Paste(text)),2=>Self::single_input(&mut self.image_title,Event::Paste(text)),_=>Self::single_input(&mut self.image_width,Event::Paste(text))},
				Screen::Edit if self.editor_focus == 1&&!self.rich_preview => { self.expansion.insert_str(text.replace("\r\n", "\n").replace('\r', "\n")); }
                Screen::Edit if self.editor_focus == 2 => Self::single_input(&mut self.title, Event::Paste(text)),
                Screen::Edit if self.editor_focus==0 => self.abbreviation_input(Event::Paste(text)),
                Screen::Settings if self.editor_focus == 0 => Self::single_input(&mut self.url, Event::Paste(text)),
                Screen::Settings => Self::single_input(&mut self.prefix, Event::Paste(text)),
                Screen::NewFile => Self::single_input(&mut self.name, Event::Paste(text)),
                Screen::Files if self.global_search_focused => { Self::single_input(&mut self.global_search, Event::Paste(text)); }
                Screen::Browse if self.search_focused => {
                    Self::single_input(&mut self.search, Event::Paste(text));
                    if Self::value(&self.search) != self.search_query {
                        self.snippets_state.select(Some(0));
                        self.rebuild_global_hits();
                    }
                }
                _ => (),
            }
        } else if let Event::Mouse(mouse) = event {
            let position = Position::new(mouse.column, mouse.row);
            if mouse.kind == MouseEventKind::Down(MouseButton::Left) {
                if self.screen == Screen::Confirm {
                    if let Some(index) = self.confirm_buttons.iter().position(|area| area.contains(position)) { self.confirm(index)?; }
                    return Ok(());
                }
                if self.screen == Screen::Move {
                    if let Some(index)=self.move_buttons.iter().position(|area|area.contains(position)){return self.handle_inner(Event::Key(KeyEvent::new(if index==0{KeyCode::Enter}else{KeyCode::Esc},KeyModifiers::NONE)));}
                    if self.list_area.contains(position) {
                        let index = usize::from(mouse.row.saturating_sub(self.list_area.y+1)) + self.move_state.offset();
                        if index < self.move_choices.len() { self.move_state.select(Some(index)); self.choose_move()?; }
                    }
                    return Ok(());
                }
				if self.screen==Screen::Files&&!self.global_active()&&self.merge_button.contains(position){return self.request_merge();}
                if self.screen==Screen::Browse&& let Some(index)=self.selection_buttons.iter().position(|area|area.contains(position)){self.search_focused=false;let(code,modifiers)=[(KeyCode::Char(' '),KeyModifiers::NONE),(KeyCode::Char('a'),KeyModifiers::CONTROL),(KeyCode::Char('d'),KeyModifiers::CONTROL),(KeyCode::Enter,KeyModifiers::NONE)][index];return self.handle_inner(Event::Key(KeyEvent::new(code,modifiers)));}
                if self.screen == Screen::Browse && let Some(index) = self.bulk_buttons.iter().position(|area|area.contains(position)) {
                    return if index == 0 { self.request_move() } else { self.request_delete() };
                }
                if self.screen == Screen::Trash {
                    if let Some(index) = self.trash_buttons.iter().position(|area| area.contains(position)) { return if index==2{self.apply(Destination::Files)}else{self.trash_request(if index==0{"restore"}else{"purge"})}; }
                    if self.list_area.contains(position) { let index = usize::from(mouse.row.saturating_sub(self.list_area.y + 1)) + self.trash_state.offset(); if index < self.trash_rows.len() { self.trash_state.select(Some(index)); } return Ok(()); }
                }
                if self.screen==Screen::Settings&&self.model_button.contains(position){return self.handle_inner(Event::Key(KeyEvent::new(KeyCode::Char('g'),KeyModifiers::CONTROL)));}
                if self.screen==Screen::Edit&& let Some(index)=self.editor_buttons.iter().position(|area|area.contains(position)){self.editor_focus=index+5;return self.handle_inner(Event::Key(KeyEvent::new(KeyCode::F([8,9,11,12,4][index]),KeyModifiers::NONE)));}
                if self.screen==Screen::Edit&& let Some(index)=self.writing_buttons.iter().position(|area|area.contains(position)){self.editor_focus=index+3;return self.write_action(index);}
                if let Some(index) = self.toolbar.iter().position(|area| area.contains(position)) { return self.toolbar_action(index); }
				if self.save_area.contains(position) { return if self.screen==Screen::Image{self.image()}else{self.save()}; }
				if self.cancel_area.contains(position) {if self.writing.is_some(){self.cancel_writing();return Ok(());}
				if self.screen==Screen::Image{self.screen=Screen::Edit;return Ok(());}return self.leave(if self.screen == Screen::NewFile || self.screen == Screen::Edit && self.global_edit { Destination::Files } else { Destination::Browse }); }
                if let Some(index) = self.field_areas.iter().position(|area| area.contains(position)) {
					if self.screen == Screen::Browse { self.search_focused = true; }else if self.screen == Screen::Files { self.global_search_focused = true; }else if self.screen==Screen::Image{self.image_focus=index;} else { self.editor_focus = index; }
                }
                if self.list_area.contains(position) {
                    let row = usize::from(mouse.row.saturating_sub(self.list_area.y + 1));
                    if self.screen == Screen::Files {
                        if self.global_active() {
                            let index = row + self.global_state.offset();
                            if index < self.global_hits.len() { self.global_state.select(Some(index)); self.global_search_focused = false; }
                        } else {
                            let index = row + self.file_state.offset();
                            if index <= self.files.len() { self.file_state.select(Some(index)); self.open_selected_file()?; }
                        }
                    } else if self.screen == Screen::Browse {
                        let index = row + self.snippets_state.offset();
                        if index < self.filtered().len() { self.snippets_state.select(Some(index)); self.search_focused = false; self.select_row(mouse.modifiers.contains(KeyModifiers::SHIFT))?; }
                    }
                }
            } else if matches!(mouse.kind, MouseEventKind::ScrollDown | MouseEventKind::ScrollUp) {
                if matches!(self.screen, Screen::Files | Screen::Browse) { self.move_selection(mouse.kind == MouseEventKind::ScrollDown); }
                else if self.screen == Screen::Edit && self.editor_focus == 1 { self.expansion.input(Event::Mouse(mouse)); }
            }
        }
        Ok(())
    }

    fn border(title: impl Into<Line<'static>>, focused: bool) -> Block<'static> { Block::default().borders(Borders::ALL).title(title).border_style(Style::default().fg(if focused { Color::Cyan } else { Color::DarkGray })) }
    pub(crate) fn button(frame: &mut Frame, area: Rect, title: &str, enabled: bool) {
        frame.render_widget(Paragraph::new(title.to_owned()).centered().block(Self::border("", false)).style(Style::default().fg(if enabled { Color::Cyan } else { Color::DarkGray })), area);
    }
    pub(crate) fn button_layout(area: Rect, labels: &[&str]) -> Vec<Rect> {
        let mut x=area.x;let mut y=area.y;let mut rows=Vec::new();for label in labels{let width=(label.chars().count() as u16+2).min(area.width);if x>area.x&&x+width>area.right(){x=area.x;y+=3;}rows.push(Rect::new(x,y,width,3));x+=width;}rows
    }
    pub fn refresh(&mut self) {
        if let Ok(details) = Database::open(&self.store.directory).and_then(|db| SyncDetails::load(&db)) { self.sync_details = details; }
        if let Err(error)=self.refresh_draft() { self.message(error.to_string(),true); }
        if self.screen == Screen::Trash { let _ = self.load_trash(); }
        else if self.screen == Screen::Files { let _ = self.reload_files(true); }
        else if self.screen == Screen::Browse && let Some(file) = &self.file {
            let selected = self.selected().and_then(|index| file.ids.get(index)).cloned();
            match Database::open(&self.store.directory).and_then(|db| db.editor_id(&file.id)) {
                Ok(current) => {
                    if typerelay_client::database::Database::open(&self.store.directory).and_then(|db|db.editable(&current.id)).is_err() { self.selected_ids.clear(); self.selection_anchor = None; }
                    self.search_selection = selected.map(|id| (current.id.clone(), id));
                    self.search_done = false;
                    self.file = Some(current);
                    self.retain_selection();
                    self.rebuild_search(true);
                }
                Err(_) => { self.file = None; let _ = self.apply(Destination::Files); }
            }
        }
    }
    fn sync_status(&self, brief: bool) -> String {
        let worker = std::fs::read_to_string(self.settings.config_dir().join("sync/status")).ok();
        let failure = self.sync_details.failure.as_deref().unwrap_or_default();
        let draft = if self.draft_record.as_ref().is_some_and(|draft|draft.entry==self.draft()&&draft.destination==self.move_destination&&draft.destination_audience==self.move_audience) { "Draft stored locally · " } else if self.draft_record.is_some() { "Latest changes NOT stored · " } else { "" };
        if let Some(reason) = &self.sync_details.recovery {
            let editing = self.effective_screen() == Screen::Edit;
            let duplicate_failure = self.sync_details.recovery_reports_failure && failure == reason;
            let current_error = worker.as_deref().filter(|status| !status.starts_with("Synced.")).map(|status| status.trim_start_matches("Sync: ")).or_else(|| (!failure.is_empty() && !duplicate_failure).then_some(failure));
            let count = self.sync_details.conflicts;
            let label = if count == 1 { "conflict" } else { "conflicts" };
            if brief {
                let action = if editing { "Recovery (Ctrl+P)" } else { "Recovery (F12)" };
                let error = if current_error.is_some() { " · Sync error" } else { "" };
                let conflicts = if count > 0 { format!(" · {count} {label}") } else { String::new() };
                let draft = draft.trim_end_matches(" · ");
                return format!("{action}{error}{conflicts}\n{draft}");
            }
            let action = if editing { "Leave the editor for Recovery (F12)." } else { "Open Recovery (F12)." };
            let reason_summary = reason.char_indices().nth(120).map_or_else(|| reason.clone(), |(end, _)| format!("{}…", &reason[..end]));
            let mut status = format!("{draft}Sync: {action} {reason_summary}");
            if let Some(error) = current_error {
                status.push_str(&format!("\n{error}"));
            }
            if count > 0 {
                let destination = self.identity["server"].as_str().map_or_else(|| "Open Conflicts from Commands.".into(), |server| format!("Resolve: {server}/"));
                status.push_str(&format!("\n{count} {label}. {destination}"));
            }
            return status;
        }
        let mut worker = worker.unwrap_or_else(|| "local only / waiting for connection".into());
        // A worker status written before dismissal can still contain the old last failure.
        if worker.starts_with("Synced. ") && let Some((summary, destination)) = worker.rsplit_once(" Resolve: ")
            && let Some((prefix, _)) = summary.split_once(" conflicts. ") {
            worker = format!("{prefix} conflicts. {failure} Resolve: {destination}");
        }
        format!("{draft}Sync: {worker}")
    }
    pub fn draw(&mut self, frame: &mut Frame) {
        if let Some(dialog)=&mut self.ai_dialog {dialog.draw(frame);return;}
        self.selection_buttons.clear();self.move_buttons.clear();self.writing_buttons.clear();self.editor_buttons.clear();self.model_button=Rect::default();self.toolbar.clear(); self.trash_buttons.clear(); self.bulk_buttons.clear(); self.field_areas.clear(); self.list_area = Rect::default(); self.save_area = Rect::default(); self.cancel_area = Rect::default(); self.merge_button = Rect::default();
        let area = frame.area();
        if self.workflow.is_some() { self.draw_workflow(frame,area); return; }
        if let Some(dialog)=&mut self.template_dialog {dialog.draw(frame,area);return;}
        let toolbar_labels=["Libraries (f1)","Add (f2)","Sync (f5)","Settings (f6)","Move to Trash (f3)","Trash (f7)","Copy (ctrl+c)","Quit (ctrl+q)","Recovery (f12)"];
        let toolbar_height=Self::button_layout(Rect::new(0,0,area.width,0),&toolbar_labels).last().map(|rect|rect.bottom()).unwrap_or(3);
        let editor_labels=["Destination (f8)","Type (f9)","Variables (f11)","Preview (f12)","Image (f4)"];
        let action_labels=Self::EDITOR_ACTIONS;
        let controls_height=Self::button_layout(Rect::new(0,0,area.width,0),&editor_labels).last().unwrap().bottom();let actions_height=Self::button_layout(Rect::new(0,0,area.width,0),&action_labels).last().unwrap().bottom();
        let browse_labels=["Select (space)","Select all (ctrl+a)","Clear (ctrl+d)","Edit (enter)","Move (f8)","Trash (f3)"];let browse_height=Self::button_layout(Rect::new(0,0,area.width,0),&browse_labels).last().unwrap().bottom();
        let editing = self.effective_screen() == Screen::Edit;
        let recovery_visible = self.sync_details.recovery.is_some();
        let minimum_height=if editing{2+toolbar_height+6+3+2+1+controls_height+actions_height+2}else if self.effective_screen()==Screen::Browse{2+toolbar_height+3+browse_height+3+2}else if self.effective_screen()==Screen::Settings{2+toolbar_height+12+2}else if self.effective_screen()==Screen::Image{2+toolbar_height+17+2}else{20};
        if area.width<60||area.height<minimum_height { self.draw_compact(frame,area); return; }
        let expanded_height = if editing { 5 } else { 6 };
        let expanded_recovery = recovery_visible && area.height >= minimum_height + expanded_height - 2;
        let footer_height = if expanded_recovery { expanded_height } else { 2 };
        let rows=Layout::vertical([Constraint::Length(2),Constraint::Length(toolbar_height),Constraint::Min(8),Constraint::Length(footer_height)]).split(area);
        let title = if self.effective_screen() == Screen::Files { "TypeRelay  /  Snippet editor · Commands (ctrl+p)".into() } else { self.file.as_ref().map(|file| format!("TypeRelay  /  {} · Commands (ctrl+p)", file.name)).unwrap_or("TypeRelay  /  Snippet editor · Commands (ctrl+p)".into()) };
        frame.render_widget(Paragraph::new(title).style(Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD)), rows[0]);
        self.toolbar=Self::button_layout(rows[1],&toolbar_labels);
        for(index,title)in toolbar_labels.iter().enumerate(){Self::button(frame,self.toolbar[index],title,if index==6{self.can_copy()}else{!matches!(index,1|4)||(self.screen==Screen::Browse&&(index!=4||self.selected().is_some()))});}
        let body = rows[2];
        match self.effective_screen() {
            Screen::Recovery => { self.recovery_text.set_block(Self::border("Recovered edits · arrows scroll · ctrl+c copies all · esc returns",true)); frame.render_widget(&self.recovery_text,body); }
            Screen::Trash => {
                let parts = Layout::vertical([Constraint::Min(5), Constraint::Length(3)]).split(body);
                self.list_area = parts[0];
                let items = self.trash_rows.iter().map(|row| ListItem::new(format!("{} · {}", row["name"].as_str().unwrap_or("Item"), row["type"].as_str().unwrap_or("")))).collect::<Vec<_>>();
                frame.render_stateful_widget(List::new(items).block(Self::border("Trash · 30 days · esc returns", true)).highlight_style(Style::default().bg(Color::DarkGray)), parts[0], &mut self.trash_state);
                self.trash_buttons = Layout::horizontal([Constraint::Ratio(1,3),Constraint::Ratio(1,3),Constraint::Ratio(1,3)]).split(parts[1]).to_vec();
                Self::button(frame,self.trash_buttons[2],"Back (esc)",true);
                Self::button(frame, self.trash_buttons[0], "Restore (r)", !self.trash_rows.is_empty());
                Self::button(frame, self.trash_buttons[1], &format!("Empty {} (e)", self.trash_rows.iter().filter(|row|row["can_purge"] == true).count()), self.trash_rows.iter().any(|row|row["can_purge"] == true));
            }
            Screen::Files => {
                let parts = Layout::vertical([Constraint::Length(3), Constraint::Min(3)]).split(body);
                self.global_search.set_block(Self::border("Search trigger or expansion  /", self.global_search_focused));
                frame.render_widget(&self.global_search, parts[0]); self.field_areas.push(parts[0]);
                if self.global_active() {
                    let columns = Layout::horizontal([Constraint::Percentage(40), Constraint::Percentage(60)]).split(parts[1]);
                    self.list_area = columns[0];
                    let items = self.global_hits.iter().filter(|_|self.search_done).map(|hit| {
                        match hit.resolve(&self.files) {
                            Some((file, entry)) => ListItem::new(format!("{} · {}", file.name, entry.label())),
                            None => ListItem::new("Snippet unavailable"),
                        }
                    }).collect::<Vec<_>>();
                    frame.render_stateful_widget(List::new(items).block(Self::border(if !self.search_done{"Searching…".into()}else{format!("{} snippets — enter to edit", self.global_hits.len())}, !self.global_search_focused)).highlight_style(Style::default().bg(Color::DarkGray)).highlight_symbol("› "), columns[0], &mut self.global_state);
                    let preview = self.selected_global().and_then(|hit| hit.resolve(&self.files)).map(|(_, entry)| entry.replace.clone()).unwrap_or_else(||if !self.search_done{"Searching…".into()}else if self.global_hits.is_empty(){"No matching snippets.".into()}else{"Select a snippet.".into()});
                    frame.render_widget(Paragraph::new(preview).scroll((0, self.preview_x)).block(Self::border("Preview · ←/→ scroll · ctrl+c Copy", false)), columns[1]);
                } else {
                    let rows = Layout::vertical([Constraint::Min(3), Constraint::Length(3)]).split(parts[1]);
                    let items = std::iter::once(ListItem::new("+ New library")).chain(self.files.iter().map(|file| ListItem::new(self.library_label(file)))).collect::<Vec<_>>();
                    self.list_area = rows[0];
                    frame.render_stateful_widget(List::new(items).block(Self::border("Choose a library", !self.global_search_focused)).highlight_style(Style::default().bg(Color::DarkGray)).highlight_symbol("› "), rows[0], &mut self.file_state);
                    self.merge_button = rows[1];
                    Self::button(frame, rows[1], "Merge selected library (m)", self.file_state.selected().unwrap_or(0) > 0);
                }
            }
            Screen::Move => {
                let move_parts=Layout::vertical([Constraint::Min(3),Constraint::Length(3)]).split(body);self.list_area=move_parts[0];self.move_buttons=Self::button_layout(move_parts[1],&["Choose (enter)","Cancel (esc)"]);Self::button(frame,self.move_buttons[0],"Choose (enter)",!self.move_choices.is_empty());Self::button(frame,self.move_buttons[1],"Cancel (esc)",true);
				let items=self.move_choices.iter().map(|library|ListItem::new(if self.move_from==Screen::Files{format!("{} · {} · {} snippets · {}",if library["shared"]==true{"Shared"}else{"Personal"},library["merge_sync"].as_str().unwrap_or("Local only"),library["merge_count"].as_u64().unwrap_or(0),library["name"].as_str().unwrap_or("Library"))}else{format!("{} · {}",if library["shared"]==true{"Shared"}else{"Personal"},library["name"].as_str().unwrap_or("Library"))})).collect::<Vec<_>>();let title=if self.move_from==Screen::Files{"Merge destination"}else{"Destination"};frame.render_stateful_widget(List::new(items).block(Self::border(title,true)).highlight_style(Style::default().bg(Color::DarkGray)).highlight_symbol("› "),move_parts[0],&mut self.move_state);
            }
            Screen::Browse => {
                let parts=Layout::vertical([Constraint::Length(3),Constraint::Length(browse_height),Constraint::Min(3)]).split(body);let actions=Self::button_layout(parts[1],&browse_labels);self.selection_buttons=actions[..4].to_vec();self.bulk_buttons=actions[4..].to_vec();for(index,label)in browse_labels.iter().enumerate(){Self::button(frame,actions[index],label,index==2||self.selected().is_some());}
                self.search.set_block(Self::border("Search trigger or expansion  /", self.search_focused));
                frame.render_widget(&self.search, parts[0]); self.field_areas.push(parts[0]);
                let columns = Layout::horizontal([Constraint::Percentage(40), Constraint::Percentage(60)]).split(parts[2]);
                self.list_area = columns[0];
                let filtered = self.filtered();
                let entries = self.file.as_ref().map(|file| file.entries.as_slice()).unwrap_or(&[]);
                let items = filtered.iter().map(|index| ListItem::new(format!("[{}] {}", if self.selected_ids.contains(&self.file.as_ref().unwrap().ids[*index]) { "x" } else { " " }, entries[*index].label()))).collect::<Vec<_>>();
                frame.render_stateful_widget(List::new(items).block(Self::border(if !self.search_done{"Searching…".into()}else{format!("{} snippets — enter to edit", filtered.len())}, !self.search_focused)).highlight_style(Style::default().bg(Color::DarkGray)).highlight_symbol("› "), columns[0], &mut self.snippets_state);
                let preview = self.selected().map(|index| self.file.as_ref().unwrap().entries[index].replace.clone()).unwrap_or_else(||if !self.search_done{"Searching…".into()}else if filtered.is_empty(){"No matching snippets.".into()}else{"Select a snippet.".into()});
                frame.render_widget(Paragraph::new(preview).scroll((0, self.preview_x)).block(Self::border("Preview · ←/→ scroll · ctrl+c Copy", false)), columns[1]);
            }
			Screen::Image=>{let parts=Layout::vertical([Constraint::Length(3),Constraint::Length(3),Constraint::Length(3),Constraint::Length(3),Constraint::Min(2),Constraint::Length(3)]).split(body);self.image_source.set_block(Self::border("Local path or HTTP/HTTPS URL",self.image_focus==0));self.image_alt.set_block(Self::border("Alt text",self.image_focus==1));self.image_title.set_block(Self::border("Title",self.image_focus==2));self.image_width.set_block(Self::border("Display width (32–2048)",self.image_focus==3));frame.render_widget(&self.image_source,parts[0]);frame.render_widget(&self.image_alt,parts[1]);frame.render_widget(&self.image_title,parts[2]);frame.render_widget(&self.image_width,parts[3]);frame.render_widget(Paragraph::new("PNG, JPEG, WebP, and GIF · 5 MiB input · remote images are cached for offline insertion"),parts[4]);self.field_areas.extend([parts[0],parts[1],parts[2],parts[3]]);self.form_buttons(frame,parts[5]);}
            Screen::Edit => {
                let parts = Layout::vertical([Constraint::Length(3),Constraint::Length(3),Constraint::Min(3),Constraint::Length(2),Constraint::Length(1),Constraint::Length(controls_height),Constraint::Length(actions_height)]).split(body);
                let metadata = Layout::horizontal([Constraint::Percentage(80), Constraint::Percentage(20)]).split(parts[0]);
                let title_area = metadata[0];
                frame.render_widget(Paragraph::new(if self.rich{"Rich"}else if self.code { "Code" } else { "Text" }).style(Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD)).block(Self::border("Type", false)), metadata[1]);
                let trigger_row = Layout::horizontal([Constraint::Length(5), Constraint::Length(1), Constraint::Min(1)]).split(parts[1]);
                frame.render_widget(Paragraph::new(self.settings.settings.trigger_prefix.clone()).centered().block(Self::border("", false)).style(Style::default().fg(Color::Gray)), trigger_row[0]);
                self.trigger.set_block(Self::border("Abbreviation (optional)", self.editor_focus == 0));
                self.expansion.set_block(Self::border(if self.rich{"Rich Markdown"}else if self.code { "Code" } else { "Text" }, self.editor_focus == 1));
                self.title.set_block(Self::border("Title (optional)", self.editor_focus == 2));
                frame.render_widget(&self.title, title_area);
				frame.render_widget(&self.trigger, trigger_row[2]);if self.rich&&self.rich_preview{if let Some(image)=&self.rich_image{let preview=Layout::horizontal([Constraint::Percentage(65),Constraint::Percentage(35)]).split(parts[2]);frame.render_widget(Paragraph::new(tui_markdown::from_str(&Self::value(&self.expansion))).wrap(Wrap{trim:false}).block(Self::border("Rich preview",false)),preview[0]);frame.render_widget(ratatui_image::Image::new(image),preview[1]);}else{frame.render_widget(Paragraph::new(tui_markdown::from_str(&Self::value(&self.expansion))).wrap(Wrap{trim:false}).block(Self::border("Rich preview",false)),parts[2]);}}else{frame.render_widget(&self.expansion, parts[2]);}
                self.field_areas.extend([trigger_row[2], parts[2], title_area]);
                frame.render_widget(Paragraph::new(self.status.as_str()).wrap(Wrap{trim:false}).style(Style::default().fg(if self.error{Color::Red}else{Color::Gray})),parts[3]);
                let destination = self.move_destination.as_ref().map(|id| self.move_choices.iter().find(|library|library["_id"] == *id).and_then(|library|library["name"].as_str()).unwrap_or(id)).unwrap_or("Current library");
                let sharing = match self.move_audience.as_deref() { Some("personal") => "Personal", Some(_) => "Shared", None => "Review sharing" };
                let label = if self.conflict_copy() { "Save as New only" } else { "Library" };
                frame.render_widget(Paragraph::new(format!("{label}: {sharing} · {destination}")),parts[4]);
                self.editor_buttons=Self::button_layout(parts[5],&editor_labels);for(index,label)in editor_labels.iter().enumerate(){Self::button(frame,self.editor_buttons[index],label,match index{2=>!self.code,3|4=>self.rich,_=>true});if self.editor_focus==index+5{frame.render_widget(Block::default().borders(Borders::ALL).border_style(Style::default().fg(Color::Cyan)),self.editor_buttons[index]);}}
                self.form_buttons(frame,parts[6]);
            }
            Screen::NewFile => {
                let parts = Layout::vertical([Constraint::Length(3), Constraint::Min(3), Constraint::Length(3)]).split(body);
                self.name.set_block(Self::border("New library name", true)); frame.render_widget(&self.name, parts[0]);
                frame.render_widget(Paragraph::new("Creates a local-only library."), parts[1]);
                self.field_areas.push(parts[0]); self.form_buttons(frame, parts[2]);
            }
            Screen::Settings => {
                let parts = Layout::vertical([Constraint::Length(3), Constraint::Length(3), Constraint::Min(3), Constraint::Length(3)]).split(body);
                self.url.set_block(Self::border("URL to sync with", self.editor_focus == 0));
                self.prefix.set_block(Self::border("Trigger prefix · e.g. , or ;", self.editor_focus == 1));
                frame.render_widget(&self.url, parts[0]); frame.render_widget(&self.prefix, parts[1]);
                self.model_button=Self::button_layout(parts[2],&["AI models (ctrl+g)"])[0];Self::button(frame,self.model_button,"AI models (ctrl+g)",true);
                self.field_areas.extend([parts[0], parts[1]]); self.form_buttons(frame, parts[3]);
            }
            Screen::Confirm => (),
        }
        let footer_style = Style::default().fg(if self.error { Color::Red } else { Color::Gray });
        if !editing && recovery_visible {
            let footer = Layout::vertical([Constraint::Length(1), Constraint::Min(1)]).split(rows[3]);
            frame.render_widget(Paragraph::new(self.status.as_str()).style(footer_style), footer[0]);
            frame.render_widget(Paragraph::new(self.sync_status(!expanded_recovery)).wrap(Wrap { trim: false }), footer[1]);
        } else {
            let status = if editing { self.sync_status(!expanded_recovery) } else { format!("{}\n{}", self.status, self.sync_status(false)) };
            frame.render_widget(Paragraph::new(status).style(footer_style).wrap(Wrap { trim: false }), rows[3]);
        }
        if self.screen == Screen::Confirm {
            let dialog = Rect::new(area.x + (area.width - 56) / 2, area.y + (area.height - 7) / 2, 56, 7);
            frame.render_widget(Clear, dialog);
			let prompt=if let Some((source,destination,count,..))=&self.pending_merge{let db=typerelay_client::database::Database::open(&self.store.directory);let source_name=db.as_ref().ok().and_then(|db|db.library(source).ok()).and_then(|library|library["name"].as_str().map(str::to_owned)).unwrap_or_else(||"source".into());let destination_name=db.as_ref().ok().and_then(|db|db.library(destination).ok()).and_then(|library|library["name"].as_str().map(str::to_owned)).unwrap_or_else(||"destination".into());format!("Merge {count} snippets from {source_name} into {destination_name}?\nDestination sharing applies. Source moves to Trash.")}else if let Some((_, destination, items)) = &self.pending_batch {
                if let Some(id) = destination {
                    let name = self.move_choices.iter().find(|library|library["_id"] == *id).and_then(|library|library["name"].as_str()).unwrap_or("destination");
                    format!("Move {} snippets to {name}?\nDestination sharing permissions apply.", items.len())
                } else { format!("Move {} selected snippets to Trash?", items.len()) }
            } else if let Some((action, targets)) = &self.pending_trash {
                if action == "purge" { format!("Permanently remove {} eligible Trash items?\\nThis cannot be undone.", targets.len()) } else if action == "restore" { format!("Restore '{}'?", targets[0]["name"].as_str().unwrap_or("item")) } else { "Move this library and its active snippets to Trash?".into() }
            } else if let Some(index) = self.pending_delete { format!("Move abbreviation to Trash '{}'?", self.file.as_ref().unwrap().entries[index].trigger) } else { "Unsaved changes · q quits preserving draft\nSave, discard, or cancel?".into() };
            frame.render_widget(Paragraph::new(prompt).wrap(Wrap { trim: false }).block(Self::border("Confirm", true)), dialog);
            let buttons = Rect::new(dialog.x + 2, dialog.y + 3, dialog.width - 4, 3);
            self.confirm_buttons = Layout::horizontal([Constraint::Ratio(1, 3), Constraint::Ratio(1, 3), Constraint::Ratio(1, 3)]).split(buttons).to_vec();
			if self.pending_delete.is_some()||self.pending_trash.is_some()||self.pending_batch.is_some()||self.pending_merge.is_some(){self.confirm_buttons=vec![self.confirm_buttons[2],self.confirm_buttons[0]];}
			let titles:&[&str]=if self.pending_merge.is_some(){&["Merge (m)","Cancel (esc)"]}else if let Some((_,destination,_))=&self.pending_batch{if destination.is_some(){&["Move (m)","Cancel (esc)"]}else{&["Trash (d)","Cancel (esc)"]}}else if let Some((action,_))=&self.pending_trash{if action=="restore"{&["Restore (r)","Cancel (esc)"]}else if action=="purge"{&["Empty (e)","Cancel (esc)"]}else{&["Trash (d)","Cancel (esc)"]}}else if self.pending_delete.is_some(){&["Trash (d)","Cancel (esc)"]}else{&["Save (s)","Discard (d)","Cancel (esc)"]};
            for (index, title) in titles.iter().enumerate() { Self::button(frame, self.confirm_buttons[index], title, true); }
        }
    }
    fn form_buttons(&mut self, frame: &mut Frame, area: Rect) {
        if self.screen==Screen::Edit {
            let mut labels=Self::EDITOR_ACTIONS;if self.writing.is_some(){labels[1]="Refining… (ctrl+g)";}let mut parts=Self::button_layout(area,&Self::EDITOR_ACTIONS);parts[3].x=area.right().saturating_sub(parts[3].width);self.cancel_area=parts[0];self.save_area=parts[3];self.writing_buttons=vec![parts[1],parts[2]];
            let enabled=!Self::value(&self.expansion).trim().is_empty()&&self.writing_available();
            for(index,label)in labels.iter().enumerate(){Self::button(frame,parts[index],label,index!=1||enabled&&self.writing.is_none());if (index==1||index==2)&&self.editor_focus==index+2{frame.render_widget(Block::default().borders(Borders::ALL).border_style(Style::default().fg(Color::Cyan)),parts[index]);}}
            return;
        }
        let parts = Layout::horizontal([Constraint::Length(16), Constraint::Min(0), Constraint::Length(18)]).split(area);
        self.cancel_area = parts[0]; self.save_area = parts[2];
        Self::button(frame, parts[0], "Cancel (esc)", true); Self::button(frame, parts[2], "Save (ctrl+s)", true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::crossterm::event::KeyEvent;
    #[test]
    fn recovery_status_is_visible_and_recovery_resumes_exact_tab_source() {
        let temp = tempfile::tempdir().unwrap();
        let sync_dir = temp.path().join("sync");
        std::fs::create_dir(&sync_dir).unwrap();
        std::fs::write(sync_dir.join("credentials.json"), r#"{"server":"https://example.test","account":"account"}"#).unwrap();
        let mut app = Fixture::app(temp.path());
        let db = typerelay_client::database::Database::open(&app.store.directory).unwrap();
        let file = db.import("Synced", "matches: [{trigger: str, replace: '$task-router'}]").unwrap();
        app.file = Some(file.clone());
        app.screen = Screen::Browse;
        app.snippets_state.select(Some(0));
        app.status = "Saved locally. Enrolled-library changes are queued for background sync.".into();
        let source = "$task-router{{key:tab}}";
        let reason = "Server 422: Use a variable name such as {{name}}, {{key:enter}}, or {{cursor:here}}";
        let edit = Match { trigger: "str".into(), kind: "template".into(), replace: source.into(), ..Default::default() };
        db.record_failed_operation(&serde_json::json!({"kind":"edit","library":file.id,"body":{"changes":[{"id":file.ids[0],"value":edit.value()}]}}), reason).unwrap();
        db.set_meta("conflicts", &serde_json::json!([{"library":file.id,"snippet":file.ids[0]}])).unwrap();
        let status_file = sync_dir.join("status");
        let worker_status = format!("Synced. 1 conflicts. {reason} Resolve: https://example.test/");
        std::fs::write(&status_file, &worker_status).unwrap();
        app.refresh();
        assert!(app.sync_status(false).contains(reason));
        assert!(!app.sync_status(false).contains("Synced."));
        assert!(app.sync_status(false).contains("1 conflict. Resolve: https://example.test/"));
        std::fs::write(&status_file, "Sync: Connection timed out").unwrap();

        for (width, height) in [(140, 40), (60, 30), (48, 12)] {
            let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(width, height)).unwrap();
            terminal.draw(|frame| app.draw(frame)).unwrap();
            let text = screen_text(&terminal, width);
            assert!(text.contains("Open Recovery (F12)"), "{width}×{height}");
            assert!(text.contains(reason), "{width}×{height}");
            assert!(text.contains("Connection timed out"), "{width}×{height}");
            assert!(text.contains("1 conflict. Resolve: https://example.test/"), "{width}×{height}");
        }
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 19)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let text = screen_text(&terminal, 100);
        assert!(text.contains("Preview") && text.contains("$task-router"));
        assert!(text.contains("Recovery (F12) · Sync error · 1 conflict"));
        Fixture::key(&mut app, KeyCode::F(12), KeyModifiers::NONE);
        assert!(app.workflow.is_some());
        Fixture::key(&mut app, KeyCode::Char('r'), KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Edit, "{}", app.status);
        assert_eq!(app.draft().replace, source);
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let text = screen_text(&terminal, 100);
        assert!(text.contains("Abbreviation") && text.contains(source));
        assert!(text.contains("Recovery (Ctrl+P) · Sync error · 1 conflict"));
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(60, 48)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        assert!(!app.field_areas.is_empty(), "must exercise the normal editor layout");
        let text = screen_text(&terminal, 60);
        assert!(text.contains("Leave the editor for Recovery"));
        assert!(text.contains(reason));
        let rows = db.recovery().unwrap();
        assert_eq!(rows.len(), 1);
        db.dismiss_recovery(rows[0]["id"].as_str().unwrap()).unwrap();
        app.refresh();
        assert!(!app.sync_status(false).contains("Open Recovery"));
        assert!(app.sync_status(false).contains("Connection timed out"));
        std::fs::write(&status_file, worker_status).unwrap();
        let mut reopened = Fixture::app(temp.path());
        assert!(!reopened.sync_status(false).contains(reason));
        assert!(reopened.sync_status(false).contains("1 conflicts.  Resolve: https://example.test/"));
        db.set_meta("last_failure", &serde_json::json!("A later change was denied")).unwrap();
        reopened.refresh();
        assert!(reopened.sync_status(false).contains("A later change was denied"));
        db.recover(&file.id, Some(&file.ids[0]), &serde_json::json!({"value":edit.value()}), reason).unwrap();
        db.set_meta("last_failure", &serde_json::json!(reason)).unwrap();
        reopened.refresh();
        assert_eq!(reopened.sync_status(false).matches(reason).count(), 2);
        assert!(reopened.sync_status(true).contains("Sync error"));

        fn screen_text(terminal: &ratatui::Terminal<ratatui::backend::TestBackend>, width: u16) -> String {
            terminal.backend().buffer().content().chunks(usize::from(width)).map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>()).map(|line| line.trim().to_owned()).collect::<Vec<_>>().join(" ")
        }
    }
    #[test]
    fn editor_shows_shortcuts_on_buttons_and_status_once() {
        let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());app.screen=Screen::Edit;app.status="Text refined.".into();let mut terminal=ratatui::Terminal::new(ratatui::backend::TestBackend::new(140,40)).unwrap();terminal.draw(|frame|app.draw(frame)).unwrap();let text=terminal.backend().buffer().content().iter().map(|cell|cell.symbol()).collect::<String>();assert_eq!(text.matches("Text refined.").count(),1);assert_eq!(text.matches("Save (ctrl+s)").count(),1);assert!(text.contains("Refine with AI (ctrl+g)"));assert!(text.contains("Undo (ctrl+z)"));assert!(text.contains("Variables (f11)"));assert!(!text.contains("Ctrl+"));assert!(!text.contains("saves"));let area=app.editor_buttons[1];app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent{kind:MouseEventKind::Down(MouseButton::Left),column:area.x+1,row:area.y+1,modifiers:KeyModifiers::NONE}));assert!(app.code);
    }
    #[test]
    fn button_rows_wrap_without_clipping_or_overlap() {
        let labels=["Cancel (esc)","Refine with AI (ctrl+g)","Undo (ctrl+z)","Save (ctrl+s)"];for width in [60,80,100,140]{let rows=App::button_layout(Rect::new(0,0,width,20),&labels);for(index,rect)in rows.iter().enumerate(){assert!(rect.right()<=width);assert!(rect.bottom()<=20);for other in rows.iter().skip(index+1){assert!(rect.intersection(*other).is_empty());}}}
    }
    #[test]
    fn editor_exposes_one_refinement_action_and_undo() {
        let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());app.screen=Screen::Edit;let mut terminal=ratatui::Terminal::new(ratatui::backend::TestBackend::new(100,30)).unwrap();terminal.draw(|frame|app.draw(frame)).unwrap();let text=terminal.backend().buffer().content().iter().map(|cell|cell.symbol()).collect::<String>();assert!(text.contains("Refine with AI"));assert!(!text.contains("Rewrite"));assert!(!text.contains("Create"));assert_eq!(app.writing_buttons.len(),2);app.editor_focus=3;app.next_editor_field(false);assert_eq!(app.editor_focus,4);app.next_editor_field(false);assert_eq!(app.editor_focus,2);assert!(app.write_action(0).unwrap_err().to_string().contains("enter text to refine"));
    }
    #[test]
    fn writing_replaces_in_place_and_undo_restores_editor_history() {
        let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());app.screen=Screen::Edit;app.expansion=App::text("Write a greeting");app.title=App::text("Title");app.trigger=App::text("greeting");let original=app.draft();let mut proposal=original.clone();proposal.replace="Hello there!".into();let(sender,receiver)=std::sync::mpsc::channel();app.writing=Some(("test".into(),original.clone(),"create".into(),receiver));sender.send(Ok(proposal)).unwrap();app.ai_tick();assert_eq!(App::value(&app.expansion),"Hello there!");assert_eq!(app.draft().title,original.title);assert_eq!(app.draft().trigger,original.trigger);assert_eq!(app.screen,Screen::Edit);app.write_action(1).unwrap();assert_eq!(app.draft(),original);
    }
    #[test]
    fn unchanged_writing_preserves_cursor_and_history() {
        let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());app.screen=Screen::Edit;app.expansion=App::text("Hello");app.expansion.move_cursor(ratatui_textarea::CursorMove::End);app.expansion.insert_str("!");let cursor=app.expansion.cursor();let original=app.draft();let(sender,receiver)=std::sync::mpsc::channel();app.writing=Some(("unchanged".into(),original.clone(),"rewrite".into(),receiver));sender.send(Ok(original.clone())).unwrap();app.ai_tick();assert_eq!(app.status,"No changes suggested.");assert_eq!(app.draft(),original);assert_eq!(app.expansion.cursor(),cursor);assert!(app.writing_undo.is_empty());assert!(!app.error);app.expansion.undo();assert_eq!(App::value(&app.expansion),"Hello");
    }
    #[test]
    fn invalid_writing_keeps_original_and_reports_failure() {
        let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());app.screen=Screen::Edit;app.expansion=App::text("Hello {{name}}");let original=app.draft();let(sender,receiver)=std::sync::mpsc::channel();app.writing=Some(("invalid".into(),original.clone(),"rewrite".into(),receiver));sender.send(Ok(Match{replace:"Hello {{other}}".into(),..original.clone()})).unwrap();app.ai_tick();assert!(app.error);assert!(app.status.contains("template variables"));assert_eq!(app.draft(),original);assert!(app.writing_undo.is_empty());
    }
    #[test]
    fn failed_and_stale_writing_preserves_current_text() {
        let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());app.screen=Screen::Edit;app.expansion=App::text("Original");let(sender,receiver)=std::sync::mpsc::channel();app.writing=Some(("failed".into(),app.draft(),"rewrite".into(),receiver));sender.send(Err(anyhow::anyhow!("Failure"))).unwrap();app.ai_tick();assert_eq!(App::value(&app.expansion),"Original");assert!(app.error);
        let(sender,receiver)=std::sync::mpsc::channel();let original=app.draft();app.writing=Some(("stale".into(),original.clone(),"rewrite".into(),receiver));app.expansion=App::text("New user text");sender.send(Ok(Match{replace:"Stale result".into(),..original})).unwrap();app.ai_tick();assert_eq!(App::value(&app.expansion),"New user text");assert!(app.writing.is_none());assert!(app.writing_undo.is_empty());
    }
    #[test]
    fn escape_cancels_writing_without_leaving_editor() {
        let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());app.screen=Screen::Edit;app.expansion=App::text("Original");let(_sender,receiver)=std::sync::mpsc::channel();app.writing=Some(("cancel".into(),app.draft(),"rewrite".into(),receiver));Fixture::key(&mut app,KeyCode::Esc,KeyModifiers::NONE);assert_eq!(app.screen,Screen::Edit);assert_eq!(App::value(&app.expansion),"Original");assert!(app.writing.is_none());
    }
    #[test]
    fn tab_picker_inserts_a_renderable_action() {
        for (rich,source,steps,expected) in [
            (false,"FirstSecond",5,"First{{key:tab}}Second"),
            (true,"FirstSecond",5,"First\n\n{{key:tab}}\n\nSecond"),
            (true,"First\nSecond",6,"First\n\n{{key:tab}}\n\nSecond"),
            (true,"First\n\nSecond",7,"First\n\n{{key:tab}}\n\nSecond"),
        ] {
            let root=tempfile::tempdir().unwrap();
            let mut app=Fixture::app(root.path());
            app.screen=Screen::Edit;
            app.rich=rich;
            app.expansion=App::text(source);
            for _ in 0..steps {app.expansion.move_cursor(ratatui_textarea::CursorMove::Forward);}
            Fixture::key(&mut app,KeyCode::F(11),KeyModifiers::NONE);
            for _ in 0..6 {Fixture::key(&mut app,KeyCode::Down,KeyModifiers::NONE);}
            Fixture::key(&mut app,KeyCode::Enter,KeyModifiers::NONE);
            let expansion=App::value(&app.expansion);
            assert_eq!(expansion,expected);
            if rich {
                use typerelay_core::rich_text::{RichRequest, RichText};
                let rendered=RichText::render(RichRequest { markdown:expansion, ..Default::default() }).unwrap();
                assert_eq!(rendered.tab_actions,1);
            }
        }
    }

    #[test]
    fn code_enter_retains_exact_leading_whitespace() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        app.screen = Screen::Edit; app.editor_focus = 1;
        for prefix in ["\t", "    ", "\t  ", ""] {
            for code in [false, true] {
                app.code = code; app.expansion = App::text(&format!("{prefix}example"));
                app.expansion.move_cursor(ratatui_textarea::CursorMove::End);
                Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
                assert_eq!(App::value(&app.expansion), format!("{prefix}example\n{}", if code { prefix } else { "" }));
            }
        }
    }
    #[test]
    fn editor_layout_and_navigation_reach_every_field_in_both_modes() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        app.file = Some(app.store.create("Layout").unwrap()); app.screen = Screen::Browse;
        app.edit(true).unwrap();
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        for code in [false, true] {
            app.code = code;
            terminal.draw(|frame| app.draw(frame)).unwrap();
            assert!(app.field_areas[2].y < app.field_areas[0].y);
            assert_eq!(app.field_areas.len(), 3);
            let before = app.field_areas.clone(); let focus = app.editor_focus;
            app.error = true;
            Fixture::key(&mut app, KeyCode::F(9), KeyModifiers::NONE);
            terminal.draw(|frame| app.draw(frame)).unwrap();
            assert_eq!(before, app.field_areas); assert_eq!(focus, app.editor_focus);
            assert!(app.status.starts_with("Type:")); assert!(!app.error);
            Fixture::key(&mut app, KeyCode::F(9), KeyModifiers::NONE);
            let order = [2, 0, 1, 5, 6, 7, 8, 9, 3, 4];
            app.editor_focus = order[0];
            for expected in order.into_iter().cycle().skip(1).take(order.len()) {
                let key = if code && app.editor_focus == 1 { KeyCode::F(2) } else { KeyCode::Tab };
                Fixture::key(&mut app, key, KeyModifiers::NONE);
                assert_eq!(app.editor_focus, expected);
            }
            for expected in order.into_iter().rev() {
                Fixture::key(&mut app, KeyCode::BackTab, KeyModifiers::SHIFT);
                assert_eq!(app.editor_focus, expected);
            }
            for field in 0..3 {
                let area = app.field_areas[field];
                app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: area.x + 1, row: area.y + 1, modifiers: KeyModifiers::NONE }));
                assert_eq!(app.editor_focus, field);
            }
        }
    }
    #[test]
    fn code_editor_keeps_tabs_and_metadata_without_abbreviation() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        app.file = Some(app.store.create("Code").unwrap()); app.screen = Screen::Browse;
        Fixture::key(&mut app, KeyCode::F(2), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::F(9), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::F(2), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Tab, KeyModifiers::NONE);
        app.handle(Event::Paste("  {{ λ }}  \n\n".into()));
        assert_eq!(app.editor_focus, 1);
        Fixture::key(&mut app, KeyCode::F(2), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::BackTab, KeyModifiers::SHIFT);
        Fixture::key(&mut app, KeyCode::BackTab, KeyModifiers::SHIFT);
        Fixture::key(&mut app, KeyCode::BackTab, KeyModifiers::SHIFT);
        app.handle(Event::Paste("Code title".into()));
        Fixture::key(&mut app, KeyCode::F(2), KeyModifiers::NONE);
        app.language = "Rust".into();
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        let entry = &app.store.open("Code").unwrap().entries[0];
        assert_eq!(entry.replace, "\t  {{ λ }}  \n\n");
        assert_eq!(entry.title, "Code title"); assert_eq!(entry.language, "Rust"); assert_eq!(entry.kind, "code"); assert!(entry.trigger.is_empty());
    }
	#[test]
	fn rich_source_preview_and_image_dialog_persist_assets(){let temp=tempfile::tempdir().unwrap();let png=base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap();use base64::Engine as _;let path=temp.path().join("dot.png");std::fs::write(&path,png).unwrap();let mut app=Fixture::app(temp.path());app.file=Some(app.store.create("Rich").unwrap());app.screen=Screen::Browse;app.edit(true).unwrap();for _ in 0..2{Fixture::key(&mut app,KeyCode::F(9),KeyModifiers::NONE);}assert!(app.rich);app.expansion=App::text("# Heading\n\n| A | B |\n|---|---|\n| C | D |");Fixture::key(&mut app,KeyCode::F(12),KeyModifiers::NONE);assert!(app.rich_preview);let mut terminal=ratatui::Terminal::new(ratatui::backend::TestBackend::new(100,30)).unwrap();terminal.draw(|frame|app.draw(frame)).unwrap();Fixture::key(&mut app,KeyCode::F(12),KeyModifiers::NONE);app.image_source=App::text(path.to_str().unwrap());app.image_alt=App::text("Dot");app.image_title=App::text("Tiny");app.image_width=App::text("64");app.screen=Screen::Image;app.image().unwrap();assert!(App::value(&app.expansion).contains("typerelay-asset:"));app.save().unwrap();let entry=&app.store.open("Rich").unwrap().entries[0];assert_eq!(entry.kind,"rich_text");assert_eq!(entry.value()["content"]["assets"].as_array().unwrap().len(),1);}
    #[test]
    fn settings_prefix_changes_form_but_saved_trigger_is_bare() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        app.file = Some(app.store.create("mine").unwrap()); app.screen = Screen::Browse;
        Fixture::key(&mut app, KeyCode::F(6), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Tab, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Delete, KeyModifiers::NONE);
        app.handle(Event::Paste(";".into()));
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        assert_eq!(app.settings.settings.trigger_prefix, ";");
        Fixture::key(&mut app, KeyCode::F(2), KeyModifiers::NONE);
        app.handle(Event::Paste(";new".into()));
        Fixture::key(&mut app, KeyCode::Tab, KeyModifiers::NONE);
        app.handle(Event::Paste("New expansion".into()));
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        assert_eq!(app.store.open("mine").unwrap().entries[0].trigger, "new");
    }
    struct Fixture;
    impl Fixture {
        fn app(directory: &std::path::Path) -> App { App::new(EditorStore::new(directory.join("snippets")).unwrap(), SettingsStore::open(directory.join("settings.yml")).unwrap()).unwrap() }
        fn key(app: &mut App, code: KeyCode, modifiers: KeyModifiers) { app.handle(Event::Key(KeyEvent::new(code, modifiers))); }
    }
    #[test]
    fn image_dialog_cannot_leave_a_draft_attached_to_the_next_edit() {
        let root = tempfile::tempdir().unwrap();
        let mut app = Fixture::app(root.path());
        let db = Database::open(&app.store.directory).unwrap();
        let file = db.import("Local", "matches: [{type: rich_text, replace: First}, {replace: Second}]").unwrap();
        app.file = Some(file.clone());
        app.screen = Screen::Browse;
        app.snippets_state.select(Some(0));
        app.edit(false).unwrap();
        Fixture::key(&mut app, KeyCode::F(4), KeyModifiers::NONE);
        assert!(app.draft_record.is_none());
        Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE);
        app.expansion = App::text("First edit");
        for key in [KeyCode::F(4), KeyCode::F(1), KeyCode::Char('s')] {
            Fixture::key(&mut app, key, KeyModifiers::NONE);
            assert_eq!(app.screen, Screen::Image);
        }
        assert!(app.pending.is_none());
        assert!(app.edit(true).is_err());
        Fixture::key(&mut app, KeyCode::Char('p'), KeyModifiers::CONTROL);
        assert!(app.workflow.is_none());
        Fixture::key(&mut app, KeyCode::F(2), KeyModifiers::NONE);
        assert_eq!(app.image_focus, 1);
        Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE);
        app.editing = Some(1);
        app.expansion = App::text("Wrong target");
        assert!(app.save().is_err());
        assert_eq!(db.drafts(&app.identity).unwrap()[0].entry.replace, "First edit");
        app.editing = Some(0);
        app.expansion = App::text("First edit");
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.draft().replace, "Second");
        app.expansion = App::text("Second edit");
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        let saved = db.editor_id(&file.id).unwrap();
        assert_eq!(saved.entries[0].replace, "First edit");
        assert_eq!(saved.entries[1].replace, "Second edit");
        assert!(db.drafts(&app.identity).unwrap().is_empty());
    }

    #[test]
    fn unchanged_plain_text_stays_literal_and_new_template_syntax_is_recognized() {
        let root = tempfile::tempdir().unwrap();
        let mut app = Fixture::app(root.path());
        let db = Database::open(&app.store.directory).unwrap();
        let file = db.import("Local", "matches: [{trigger: demo, type: plain_text, replace: 'Literal {{key:enter}}'}]").unwrap();
        app.file = Some(file.clone());
        app.screen = Screen::Browse;
        app.snippets_state.select(Some(0));
        for title in ["", "New title"] {
            app.edit(false).unwrap();
            assert!(!app.dirty());
            app.title = App::text(title);
            Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
            let saved = db.editor_id(&file.id).unwrap().entries.remove(0);
            assert_eq!(saved.title, title);
            assert_eq!(saved.kind, "plain_text");
            assert_eq!(saved.replace, "Literal {{key:enter}}");
        }
        app.edit(false).unwrap();
        app.expansion = App::text(r"Escaped \{{key:enter}} then {{key:enter}}");
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        let saved = db.editor_id(&file.id).unwrap().entries.remove(0);
        assert_eq!(saved.kind, "template");
        let rendered = typerelay_client::templates::Templates::render(&saved.value()["content"], Default::default(), false).unwrap();
        assert_eq!(rendered.enter_actions, 1);
        assert_eq!(rendered.text, "Escaped {{key:enter}} then ");
    }

    #[test]
    fn launcher_opens_exact_snippet_despite_duplicate_titles_and_reordering() {
        let root = tempfile::tempdir().unwrap();
        let mut app = Fixture::app(root.path());
        let db = Database::open(&app.store.directory).unwrap();
        let library = db.import("Mine", "matches: [{title: Same, replace: First}, {title: Same, replace: Target}]").unwrap();
        db.import("Other", "matches: [{title: Same, replace: Unrelated}]").unwrap();
        let hit = Panel::search(&app.store.directory, "Same", None).unwrap().into_iter().find(|hit|hit.id==library.ids[1]).unwrap();
        db.edit(&library, Some(0), None).unwrap();
        assert!(app.open_launcher_hit(&EditTarget::from(&hit)));
        assert_eq!(app.screen, Screen::Edit);
        let file = app.file.as_ref().unwrap();
        assert_eq!((&file.id, &file.ids[app.editing.unwrap()]), (&hit.library, &hit.id));
        assert_eq!(app.draft().replace, "Target");
    }

    #[test]
    fn launcher_rejects_changed_moved_or_read_only_targets() {
        let root = tempfile::tempdir().unwrap();
        let mut app = Fixture::app(root.path());
        let db = Database::open(&app.store.directory).unwrap();
        let library = db.import("Mine", "matches: [{replace: First}, {replace: Target}]").unwrap();
        let other = db.create("Other").unwrap();
        let hit = Panel::search(&app.store.directory, "Target", None).unwrap().remove(0);
        let target = EditTarget::from(&hit);
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.edit',json('false')) WHERE id=?1", [&library.id]).unwrap();
        assert!(app.open_launcher_hit(&target));
        assert!(app.status.contains("read-only"));
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.edit',json('true')) WHERE id=?1", [&library.id]).unwrap();
        db.connection.execute("UPDATE snippets SET data=json_set(data,'$.content.text','Other text') WHERE id=?1", [&hit.id]).unwrap();
        assert!(app.open_launcher_hit(&target));
        assert!(app.status.contains("Snippet changed"));
        db.connection.execute("UPDATE snippets SET library=?2 WHERE id=?1", [&hit.id, &other.id]).unwrap();
        assert!(app.open_launcher_hit(&target));
        assert!(app.status.contains("Snippet moved or was removed"));
        assert_eq!(app.screen, Screen::Files);
        assert!(app.file.is_none());
    }

    #[test]
    fn launcher_waits_for_draft_recovery_before_opening_the_requested_snippet() {
        let root = tempfile::tempdir().unwrap();
        let mut app = Fixture::app(root.path());
        let db = Database::open(&app.store.directory).unwrap();
        let library = db.import("Mine", "matches: [{replace: First}, {replace: Target}]").unwrap();
        let hit = Panel::search(&app.store.directory, "Target", None).unwrap().remove(0);
        let target = EditTarget::from(&hit);
        app.edit_hit(library.clone(), &library.ids[0]).unwrap();
        app.expansion = App::text("Unsaved draft");
        app.persist_draft(true).unwrap();
        drop(app);
        let mut app = Fixture::app(root.path());
        assert!(!app.open_launcher_hit(&target));
        assert_eq!(db.drafts(&serde_json::Value::Null).unwrap()[0].entry.replace, "Unsaved draft");
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.draft().replace, "Unsaved draft");
        assert!(!app.open_launcher_hit(&target));
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        assert!(app.open_launcher_hit(&target));
        assert_eq!(app.draft().replace, "Target");
        assert_eq!(db.editor_id(&library.id).unwrap().entries[0].replace, "Unsaved draft");
    }

    #[test]
    fn global_search_rebuilds_after_sync_removes_an_open_hit_and_rejects_stale_indices() {
        use serde_json::json;
        let root = tempfile::tempdir().unwrap();
        let mut app = Fixture::app(root.path());
        let db = Database::open(&app.store.directory).unwrap();
        let file = db.import("Synced", "matches: [{trigger: find, replace: First}, {trigger: other, replace: Second}]").unwrap();
        let mut remote = db.library(&file.id).unwrap();
        remote["records"] = json!(db.records(&file.id).unwrap());
        db.apply(&json!({"library": remote}), None).unwrap();
        app.refresh();
        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
        app.handle(Event::Paste("find".into()));
        let hit = app.selected_global().unwrap().clone();
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Edit);
        remote["revision"] = json!(2);
        remote["records"][0]["state"] = json!("trashed");
        db.apply(&json!({"library": remote}), None).unwrap();
        app.refresh();
        Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Files);
        assert!(app.global_hits.is_empty());
        assert!(app.selected_global().is_none());
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        for stale in [hit.clone(), GlobalHit { entry_index: 9, ..hit.clone() }, GlobalHit { file_index: 9, ..hit }] {
            app.global_hits = vec![stale];
            app.global_state.select(Some(0));
            terminal.draw(|frame| app.draw(frame)).unwrap();
            assert!(!app.can_copy());
            assert!(app.copy_current().is_err());
        }
    }

    #[test]
    fn global_search_renders_counts_results_preview_and_returns_after_save() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let alpha = app.store.create("Alpha").unwrap();
        let alpha = app.store.save(&alpha, None, Match { trigger: "shared-alpha".into(), replace: "Alpha preview".into(), ..Match::default() }).unwrap();
        app.store.save(&alpha, None, Match { trigger: "other".into(), replace: "Other text".into(), ..Match::default() }).unwrap();
        let beta = app.store.create("Beta").unwrap();
        app.store.save(&beta, None, Match { trigger: "shared-beta".into(), replace: "Beta preview".into(), ..Match::default() }).unwrap();
        app.store.create("Empty").unwrap();
        app.refresh();
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let screen = terminal.backend().buffer().content().iter().map(|cell| cell.symbol()).collect::<String>();
        assert!(screen.contains("Search trigger or expansion"));
        assert!(screen.contains("+ New library"));
        assert!(screen.contains("Alpha (2)")); assert!(screen.contains("Beta (1)")); assert!(screen.contains("Empty (0)"));
        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
        app.handle(Event::Paste("shared".into()));
        assert_eq!(app.global_hits.len(), 2);
        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let screen = terminal.backend().buffer().content().iter().map(|cell| cell.symbol()).collect::<String>();
        assert!(screen.contains("Alpha · shared-alpha")); assert!(screen.contains("Beta · shared-beta")); assert!(screen.contains("Beta preview"));
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Files);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Edit);
        assert_eq!(app.file.as_ref().unwrap().name, "Beta");
        app.expansion = App::text("Beta updated");
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        assert_eq!(app.screen, Screen::Files);
        assert_eq!(App::value(&app.global_search), "shared");
        assert_eq!(app.selected_global().unwrap().library_id, beta.id);
        assert_eq!(app.store.open("Beta").unwrap().entries[0].replace, "Beta updated");
    }
    #[test]
    fn global_search_requires_reselection_after_sync_removes_the_highlighted_match() {
        use serde_json::json;
        use typerelay_client::database::Database;

        let temp = tempfile::tempdir().unwrap();
        let mut app = Fixture::app(temp.path());
        let db = Database::open(&app.store.directory).unwrap();
        let first = db.import("First", "matches: [{trigger: find-first, replace: First}]").unwrap();
        let second = db.import("Second", "matches: [{trigger: find-second, replace: Second}]").unwrap();
        let mut remote = db.library(&second.id).unwrap();
        remote["records"] = json!(db.records(&second.id).unwrap());
        db.apply(&json!({"library": remote}), None).unwrap();
        app.refresh();

        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
        app.handle(Event::Paste("find".into()));
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
        assert_eq!(app.selected_global().unwrap().snippet_id, second.ids[0]);

        remote["revision"] = json!(2);
        remote["records"] = json!([]);
        db.apply(&json!({"library": remote}), None).unwrap();
        for _ in 0..2 {
            app.refresh();
            assert_eq!(app.global_hits.len(), 1);
            Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
            assert_eq!(app.screen, Screen::Files);
            assert!(app.selected_global().is_none());
            assert_eq!(app.status, "Select a snippet");
        }

        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Left, KeyModifiers::NONE);
        app.handle(Event::Paste(String::new()));
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Files);
        assert!(app.selected_global().is_none());

        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Edit);
        assert_eq!(app.file.as_ref().unwrap().ids[app.editing.unwrap()], first.ids[0]);
    }
    #[test]
    fn global_search_refreshes_stable_selection_and_active_counts() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let first = app.store.create("First").unwrap();
        app.store.save(&first, None, Match { trigger: "find-first".into(), replace: "One".into(), ..Match::default() }).unwrap();
        let second = app.store.create("Second").unwrap();
        app.store.save(&second, None, Match { trigger: "find-second".into(), replace: "Two".into(), ..Match::default() }).unwrap();
        app.refresh();
        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
        app.handle(Event::Paste("find".into()));
        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
        let selected = app.selected_global().unwrap().snippet_id.clone();
        let latest_first = app.store.open("First").unwrap();
        app.store.delete(&latest_first, 0).unwrap();
        app.refresh();
        assert_eq!(app.global_hits.len(), 1);
        assert_eq!(app.selected_global().unwrap().snippet_id, selected);
        assert_eq!(app.library_label(&app.files[0]), "First (0)");
        let latest_second = app.store.open("Second").unwrap();
        app.store.delete(&latest_second, 0).unwrap();
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Files);
        assert!(app.error);
        assert!(app.status.contains("removed"));
        app.refresh();
        assert!(app.global_hits.is_empty()); assert_eq!(app.global_state.selected(), None);
        assert_eq!(app.library_label(&app.files[1]), "Second (0)");
        let db = typerelay_client::database::Database::open(&app.store.directory).unwrap();
        db.queue(&serde_json::json!({"kind":"merge_local","source":first.id})).unwrap();
        assert_eq!(app.library_label(&app.files[0]), "First (0)");
        app.refresh();
        assert_eq!(app.library_label(&app.files[0]), "First (0) · Merge pending");
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let screen = terminal.backend().buffer().content().iter().map(|cell| cell.symbol()).collect::<String>();
        assert!(screen.contains("No matching snippets."));
    }
    #[test]
    fn global_search_mouse_focus_and_escape_preserve_library_search() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let file = app.store.create("Mine").unwrap();
        app.store.save(&file, None, Match { trigger: "needle".into(), replace: "Preview".into(), ..Match::default() }).unwrap();
        app.refresh();
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let field = app.field_areas[0];
        app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: field.x + 1, row: field.y + 1, modifiers: KeyModifiers::NONE }));
        assert!(app.global_search_focused);
        app.handle(Event::Paste("needle".into()));
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let list = app.list_area;
        app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: list.x + 2, row: list.y + 1, modifiers: KeyModifiers::NONE }));
        assert_eq!(app.global_state.selected(), Some(0)); assert!(!app.global_search_focused);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Edit);
        Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Files);
        assert_eq!(App::value(&app.global_search), "needle");
        app.global_search = App::text(""); app.rebuild_global_hits();
        app.file_state.select(Some(1));
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Browse);
        assert_eq!(App::value(&app.search), "");
        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
        app.handle(Event::Paste("needle".into()));
        assert_eq!(App::value(&app.search), "needle");
        assert_eq!(App::value(&app.global_search), "");
    }
    #[test]
    fn undo_in_fill_dialog_only_changes_the_answer() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        app.file = Some(app.store.create("Templates").unwrap()); app.screen = Screen::Browse;
        app.edit(true).unwrap();
        app.expansion.insert_str("Hello {{name}}");
        Fixture::key(&mut app, KeyCode::F(10), KeyModifiers::NONE);
        app.handle(Event::Paste("Alice".into()));
        Fixture::key(&mut app, KeyCode::Char('z'), KeyModifiers::CONTROL);
        assert_eq!(App::value(&app.expansion), "Hello {{name}}");
        app.handle(Event::Paste("Bob".into()));
        let dialog = app.template_dialog.as_mut().unwrap();
        let result = dialog.event(Event::Key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)));
        assert!(matches!(result, Some(crate::template_dialog::Outcome::Copy { rendered, .. }) if rendered.text=="Hello Bob"));
    }

    #[test]
    fn invalid_link_keeps_rich_copy_mode_for_retry() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        app.file = Some(app.store.create("Templates").unwrap()); app.screen = Screen::Browse;
        app.edit(true).unwrap(); app.rich = true;
        app.expansion = App::text("[Profile]({{url}})");
        app.variables.insert("url".into(), typerelay_core::template::Variable { default:"https://example.test".into(), ..Default::default() });
        Fixture::key(&mut app, KeyCode::F(10), KeyModifiers::NONE);
        assert!(app.rich_fill.is_some(), "{}", app.status);
        app.handle(Event::Paste("oops".into()));
        for _ in 0..2 {
            Fixture::key(&mut app, KeyCode::Char('c'), KeyModifiers::CONTROL);
            assert!(app.status.contains("Template link values"), "{}", app.status);
            assert!(app.template_dialog.is_some() && app.rich_fill.is_some());
        }
    }

    #[test]
    fn fill_and_refresh_stay_with_original_library_after_name_reuse() {
        let temp = tempfile::tempdir().unwrap();
        let mut app = Fixture::app(temp.path());
        let db = Database::open(&app.store.directory).unwrap();
        let file = db.create("Templates").unwrap();
        let file = db.edit(&file, None, Some(Match { replace: "Hello {{name}}".into(), kind: "template".into(), ..Match::default() })).unwrap();
        app.file = Some(file.clone());
        app.screen = Screen::Browse;
        app.snippets_state.select(Some(0));
        app.copy_current().unwrap();
        app.handle(Event::Paste("Alice".into()));
        db.connection.execute("UPDATE libraries SET name='Renamed',version=version+1 WHERE id=?1", [&file.id]).unwrap();
        let replacement = db.create("Templates").unwrap();
        let replacement = db.edit(&replacement, None, Some(Match { replace: "Unrelated".into(), ..Match::default() })).unwrap();
        assert_eq!(replacement.revision, file.revision);
        app.refresh();
        assert_eq!(app.file.as_ref().unwrap().id, file.id);
        let result = app.handle_inner(Event::Key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)));
        assert!(result.unwrap_err().to_string().contains("Library changed"));
    }
    #[test]
    fn global_search_f10_opens_the_existing_fill_dialog() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let file = app.store.create("Templates").unwrap();
        app.store.save(&file, None, Match { trigger: "welcome".into(), replace: "Hello {{name}}".into(), kind: "template".into(), ..Match::default() }).unwrap();
        app.refresh();
        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
        app.handle(Event::Paste("welcome".into()));
        Fixture::key(&mut app, KeyCode::F(10), KeyModifiers::NONE);
        assert!(app.template_dialog.is_some());
        assert_eq!(app.fill_base.as_ref().unwrap().0, file.id);
        assert_eq!(app.screen, Screen::Files);
    }
    #[test]
    fn copy_shortcuts_use_highlighted_global_result_while_search_has_focus() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let alpha = app.store.create("Alpha").unwrap();
        app.store.save(&alpha, None, Match { trigger: "shared-alpha".into(), replace: "Alpha {{name}}".into(), kind: "template".into(), ..Match::default() }).unwrap();
        let beta = app.store.create("Beta").unwrap();
        app.store.save(&beta, None, Match { trigger: "shared-beta".into(), replace: "Beta {{name}}".into(), kind: "template".into(), ..Match::default() }).unwrap();
        app.refresh();
        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
        app.handle(Event::Paste("shared".into()));
        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
        assert!(app.global_search_focused);
        for modifiers in [KeyModifiers::CONTROL, KeyModifiers::SUPER, KeyModifiers::META] {
            Fixture::key(&mut app, KeyCode::Char('c'), modifiers);
            assert!(app.template_dialog.is_some());
            assert_eq!(app.fill_base.as_ref().unwrap().0, beta.id);
            assert_eq!(app.screen, Screen::Files);
            assert_eq!(app.global_state.selected(), Some(1));
            assert_eq!(App::value(&app.global_search), "shared");
            assert!(!app.quit);
            Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE);
        }
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let screen = terminal.backend().buffer().content().iter().map(|cell| cell.symbol()).collect::<String>();
        assert!(screen.contains("Copy (ctrl+c)"));
        let button = app.toolbar[6];
        app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: button.x + 1, row: button.y + 1, modifiers: KeyModifiers::NONE }));
        assert_eq!(app.fill_base.as_ref().unwrap().0, beta.id);
    }
    #[test]
    fn copy_uses_highlighted_filtered_row_not_checked_rows() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let file = app.store.create("Mine").unwrap();
        let file = app.store.save(&file, None, Match { trigger: "first".into(), replace: "First {{name}}".into(), kind: "template".into(), ..Match::default() }).unwrap();
        let first_id = file.ids[0].clone();
        app.file = Some(app.store.save(&file, None, Match { trigger: "second".into(), replace: "Second {{name}}".into(), kind: "template".into(), ..Match::default() }).unwrap());
        app.screen = Screen::Browse;
        app.selected_ids.insert(first_id.clone());
        app.search = App::text("second"); app.search_focused = true; app.snippets_state.select(Some(0));
        Fixture::key(&mut app, KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(app.template_dialog.is_some());
        assert!(app.selected_ids.contains(&first_id));
        assert_eq!(App::value(&app.search), "second");
        assert!(app.search_focused);
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let screen = terminal.backend().buffer().content().iter().map(|cell| cell.symbol()).collect::<String>();
        assert!(screen.contains("Second"));
        assert!(!screen.contains("First {{name}}"));
    }
    #[test]
    fn copy_without_a_result_does_not_quit_and_ctrl_q_does() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        app.global_search = App::text("missing"); app.rebuild_global_hits(); app.global_search_focused = true;
        Fixture::key(&mut app, KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(!app.quit);
        assert_eq!(App::value(&app.global_search), "missing");
        let file = app.store.create("Empty").unwrap();
        app.file = Some(file); app.screen = Screen::Browse;
        Fixture::key(&mut app, KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(!app.quit);
        Fixture::key(&mut app, KeyCode::Char('q'), KeyModifiers::CONTROL);
        assert!(app.quit);
    }
    #[test]
    fn delete_selected_filtered_snippet_requires_confirmation_and_keeps_file() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let file = app.store.create("mine").unwrap();
        let file = app.store.save(&file, None, Match { variables: Default::default(), trigger: "first".into(), replace: "Keep\nthis".into(), ..Match::default() }).unwrap();
        app.file = Some(app.store.save(&file, None, Match { variables: Default::default(), trigger: "second".into(), replace: "Remove".into(), ..Match::default() }).unwrap());
        app.screen = Screen::Browse;
        app.search = App::text("second");
        app.snippets_state.select(Some(0));
        Fixture::key(&mut app, KeyCode::F(3), KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Confirm);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.store.open("mine").unwrap().entries.len(), 2);
        Fixture::key(&mut app, KeyCode::F(3), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Char('d'), KeyModifiers::NONE);
        assert_eq!(app.file.as_ref().unwrap().entries[0].trigger, "first");
        assert!(app.filtered().is_empty());
        app.search = App::text("");
        app.snippets_state.select(Some(0));
        Fixture::key(&mut app, KeyCode::Delete, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Char('d'), KeyModifiers::NONE);
        assert!(app.store.open("mine").unwrap().entries.is_empty());
        assert_eq!(app.screen, Screen::Browse);
    }
    #[test]
    fn delete_conflict_keeps_confirmation_and_search_delete_edits_query() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let file = app.store.create("mine").unwrap();
        app.file = Some(app.store.save(&file, None, Match { variables: Default::default(), trigger: "first".into(), replace: "Keep".into(), ..Match::default() }).unwrap());
        app.screen = Screen::Browse; app.search_focused = true;
        Fixture::key(&mut app, KeyCode::Delete, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Browse);
        Fixture::key(&mut app, KeyCode::F(3), KeyModifiers::NONE);
        let concurrent = app.store.open("mine").unwrap(); app.store.delete(&concurrent, 0).unwrap();
        Fixture::key(&mut app, KeyCode::Char('d'), KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Confirm);
        assert!(app.error);
        assert_eq!(app.file.as_ref().unwrap().entries.len(), 1);
        Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Browse);
    }
    #[test]
    fn mouse_delete_and_readonly_permissions() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let file = app.store.create("mine").unwrap();
        app.file = Some(app.store.save(&file, None, Match { variables: Default::default(), trigger: "first".into(), replace: "Keep".into(), ..Match::default() }).unwrap());
        app.screen = Screen::Browse;
        let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(80, 24)).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let button = app.toolbar[4];
        app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: button.x + 1, row: button.y + 1, modifiers: KeyModifiers::NONE }));
        assert_eq!(app.screen, Screen::Confirm);
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let button = app.confirm_buttons[0];
        app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: button.x + 1, row: button.y + 1, modifiers: KeyModifiers::NONE }));
        assert!(app.file.as_ref().unwrap().entries.is_empty());
        app.file = Some(app.store.save(app.file.as_ref().unwrap(), None, Match { variables: Default::default(), trigger: "shared".into(), replace: "Read only".into(), ..Match::default() }).unwrap());
        let db = typerelay_client::database::Database::open(&app.store.directory).unwrap();
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.edit',json('false'))", []).unwrap();
        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::F(3), KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Browse);
        assert!(app.status.contains("read-only"));
        assert_eq!(app.store.open("mine").unwrap().entries.len(), 1);
    }
    #[test]
    fn trash_page_restores_and_empties_with_confirmation() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let file = app.store.create("Local").unwrap();
        app.file = Some(app.store.save(&file, None, Match { variables: Default::default(), trigger: "hello".into(), replace: "Hello".into(), ..Match::default() }).unwrap());
        app.screen = Screen::Browse;
        Fixture::key(&mut app, KeyCode::F(3), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Char('d'), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::F(7), KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Trash);
        assert_eq!(app.trash_rows.len(), 1);
        Fixture::key(&mut app, KeyCode::Char('r'), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.trash_rows.len(), 1);
        Fixture::key(&mut app, KeyCode::Char('r'), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Char('r'), KeyModifiers::NONE);
        assert!(app.trash_rows.is_empty());
        app.file = Some(app.store.open("Local").unwrap()); app.screen = Screen::Browse;
        Fixture::key(&mut app, KeyCode::F(4), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Char('d'), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::F(7), KeyModifiers::NONE);
        assert_eq!(app.trash_rows[0]["type"], "library");
        Fixture::key(&mut app, KeyCode::Char('e'), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Char('e'), KeyModifiers::NONE);
        assert!(app.trash_rows.is_empty());
        assert!(app.store.files().unwrap().is_empty());
    }
    #[test]
    fn create_add_search_edit_and_dirty_confirmation() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        app.handle(Event::Paste("sales".into())); Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::F(2), KeyModifiers::NONE);
        assert_eq!(App::value(&app.trigger), "");
        app.handle(Event::Paste(";hello".into()));
        assert_eq!(App::value(&app.trigger), "hello");
        assert_eq!(app.draft().trigger, "hello");
        Fixture::key(&mut app, KeyCode::Tab, KeyModifiers::NONE);
        app.handle(Event::Paste("Hello\nworld\n".into()));
        Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE); assert_eq!(app.screen, Screen::Confirm);
        Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE); assert_eq!(app.screen, Screen::Edit);
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL); assert_eq!(app.screen, Screen::Browse);
        Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE); app.handle(Event::Paste("WORLD".into())); assert_eq!(app.filtered(), vec![0]);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE); Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(App::value(&app.trigger), "hello");
        assert!(!app.dirty());
        app.expansion.insert_str("changed"); Fixture::key(&mut app, KeyCode::F(1), KeyModifiers::NONE); Fixture::key(&mut app, KeyCode::Char('d'), KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Files); assert_eq!(app.store.open("sales").unwrap().entries[0].replace, "Hello\nworld\n");
    }
    #[test]
    fn enter_requires_a_new_selection_after_sync_removes_the_highlighted_snippet() {
        use serde_json::json;
        use typerelay_client::database::Database;

        for query in ["", "shared"] {
            let temp = tempfile::tempdir().unwrap();
            let mut app = Fixture::app(temp.path());
            let db = Database::open(&app.store.directory).unwrap();
            let file = db.import("Synced", "matches: [{replace: Shared first}, {replace: Shared second}]").unwrap();
            let mut remote = db.library(&file.id).unwrap();
            remote["records"] = json!(db.records(&file.id).unwrap());
            db.apply(&json!({"library": remote}), None).unwrap();
            app.file = Some(db.editor_id(&file.id).unwrap());
            app.screen = Screen::Browse;
            app.search = App::text(query);
            app.rebuild_global_hits();
            Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
            let removed = app.file.as_ref().unwrap().ids[app.selected().unwrap()].clone();
            let records = remote["records"].as_array_mut().unwrap();
            records.retain(|row| row["id"] != removed);
            let remaining = records[0]["id"].as_str().unwrap().to_owned();
            remote["revision"] = json!(2);
            db.apply(&json!({"library": remote}), None).unwrap();

            for _ in 0..2 {
                app.refresh();
                Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
                assert_eq!(app.screen, Screen::Browse);
                assert_eq!(app.selected(), None);
                assert_eq!(app.status, "Select a snippet");
            }
            Fixture::key(&mut app, KeyCode::Char('/'), KeyModifiers::NONE);
            Fixture::key(&mut app, KeyCode::Left, KeyModifiers::NONE);
            app.handle(Event::Paste(String::new()));
            Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
            Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
            assert_eq!(app.screen, Screen::Browse);
            assert_eq!(app.selected(), None);

            Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
            Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
            assert_eq!(app.screen, Screen::Edit);
            assert_eq!(app.file.as_ref().unwrap().ids[app.editing.unwrap()], remaining);
        }
    }
    #[test]
    fn back_to_back_saves_survive_background_sync() {
        use serde_json::json;
        use typerelay_client::database::Database;

        let tab_source = "$task-router{{key:tab}}";
        for ack_before_second_save in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let mut app = Fixture::app(temp.path());
            let db = Database::open(&app.store.directory).unwrap();
            let file = db.import("Synced", "matches: [{trigger: str, replace: '$task-router'}, {replace: Second}]").unwrap();
            let mut remote = db.library(&file.id).unwrap();
            remote["records"] = json!(db.records(&file.id).unwrap());
            db.apply(&json!({"library": remote}), None).unwrap();
            app.file = Some(db.editor_id(&file.id).unwrap());
            app.screen = Screen::Browse;

            app.snippets_state.select(Some(0));
            Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
            app.expansion = App::text(tab_source);
            Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
            assert_eq!(app.screen, Screen::Browse, "{}", app.status);
            assert_eq!(db.editor_id(&file.id).unwrap().entries[0].replace, tab_source);
            let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(100, 30)).unwrap();
            terminal.draw(|frame| app.draw(frame)).unwrap();
            let screen = terminal.backend().buffer().content().iter().map(|cell| cell.symbol()).collect::<String>();
            assert!(screen.contains(tab_source));
            let (first_seq, first_op) = db.pending().unwrap().remove(0);
            let first_change = &first_op["body"]["changes"][0];
            assert_eq!(first_change["id"], file.ids[0]);
            assert_eq!(first_change["base_revision"], remote["records"][0]["revision"]);
            assert_eq!(first_change["value"]["content"]["type"], "template");
            assert_eq!(first_change["value"]["content"]["text"], tab_source);

            Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
            app.refresh();
            Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
            assert_eq!(app.draft().replace, "Second");
            app.expansion = App::text("Second edit");
            app.persist_draft(false).unwrap();

            remote["revision"] = json!(2);
            remote["records"][0]["revision"] = json!(2);
            remote["records"][0]["content"] = first_change["value"]["content"].clone();
            let acknowledge_first = || db.apply(&json!({"library": remote}), Some((first_seq, &first_op))).unwrap();
            if ack_before_second_save {
                acknowledge_first();
                app.refresh();
            }
            Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
            assert_eq!(app.screen, Screen::Browse, "{}", app.status);
            assert_eq!(db.editor_id(&file.id).unwrap().entries[1].replace, "Second edit");
            if !ack_before_second_save {
                assert_eq!(db.pending().unwrap().len(), 2);
                acknowledge_first();
            }
            assert_eq!(db.editor_id(&file.id).unwrap().entries[1].replace, "Second edit");

            let pending = db.pending().unwrap();
            assert_eq!(pending.len(), 1);
            let (second_seq, second_op) = &pending[0];
            let second_change = &second_op["body"]["changes"][0];
            assert_eq!(second_change["id"], file.ids[1]);
            assert_eq!(second_change["base_revision"], remote["records"][1]["revision"]);
            assert_eq!(second_change["value"]["content"]["text"], "Second edit");
            remote["revision"] = json!(3);
            remote["records"][1]["revision"] = json!(2);
            remote["records"][1]["content"] = second_change["value"]["content"].clone();
            db.apply(&json!({"library": remote}), Some((*second_seq, second_op))).unwrap();
            assert!(db.pending().unwrap().is_empty());
            let saved = db.editor_id(&file.id).unwrap();
            assert_eq!(saved.entries[0].replace, tab_source);
            assert_eq!(saved.entries[1].replace, "Second edit");

            Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
            remote["records"][0]["position"] = json!(2);
            db.apply(&json!({"library": remote}), None).unwrap();
            app.refresh();
            assert_eq!(app.file.as_ref().unwrap().ids[app.selected().unwrap()], file.ids[1]);
        }
    }
    #[test]
    fn disconnected_sync_settings_and_failed_save_keep_draft() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        Fixture::key(&mut app, KeyCode::F(5), KeyModifiers::NONE); assert!(app.status.contains("Connect first"));
        Fixture::key(&mut app, KeyCode::F(6), KeyModifiers::NONE); app.handle(Event::Paste("https://example.invalid/sync".into()));
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL); assert!(temp.path().join("settings.yml").exists());
        app.file = Some(app.store.create("mine").unwrap()); app.screen = Screen::Browse; app.edit(true).unwrap();
        app.trigger = App::text("invalid space"); app.expansion = App::text("My draft");
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL); assert_eq!(app.screen, Screen::Edit); assert!(app.error); assert_eq!(app.draft().replace, "My draft");
    }
    #[test]
    fn sync_settings_show_connect_and_disconnect_commands() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        Fixture::key(&mut app, KeyCode::F(6), KeyModifiers::NONE);
        let backend = ratatui::backend::TestBackend::new(100, 30); let mut terminal = ratatui::Terminal::new(backend).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let screen = terminal.backend().buffer().content().iter().map(|cell|cell.symbol()).collect::<String>();
        assert!(screen.contains("Commands (ctrl+p)"));
        Fixture::key(&mut app, KeyCode::Char('p'), KeyModifiers::CONTROL);
        terminal.draw(|frame| app.draw(frame)).unwrap();
        let screen=terminal.backend().buffer().content().iter().map(|cell|cell.symbol()).collect::<String>();
        assert!(screen.contains("Connect"));assert!(screen.contains("Disconnect"));
    }
    #[test]
    fn renders_and_mouse_opens_new_file() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let backend = ratatui::backend::TestBackend::new(100, 30); let mut terminal = ratatui::Terminal::new(backend).unwrap();
        terminal.draw(|frame| app.draw(frame)).unwrap();
        app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: app.list_area.x + 2, row: app.list_area.y + 1, modifiers: KeyModifiers::NONE }));
        assert_eq!(app.screen, Screen::NewFile);
    }
    #[test]
    fn batch_confirmation_rejects_same_revision_peer_replacements() {
        for moving in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let mut app = Fixture::app(temp.path());
            let peer = Database::open(&app.store.directory).unwrap();
            let source = peer.import("Source", "matches: [{trigger: a, replace: Alpha}, {trigger: b, replace: Beta}]").unwrap();
            peer.create("Destination").unwrap();
            app.file = Some(source.clone());
            app.screen = Screen::Browse;
            app.selected_ids.extend(source.ids.clone());
            if moving { app.request_move().unwrap(); app.choose_move().unwrap(); }
            else { app.request_delete().unwrap(); }
            assert_eq!(app.screen, Screen::Confirm);
            peer.connection.execute("UPDATE snippets SET data=json_set(data,'$.content.text','Peer replacement') WHERE id=?1", [&source.ids[1]]).unwrap();
            assert!(app.confirm(0).unwrap_err().to_string().contains("changed"));
            assert!(app.selected_items().is_err());
            let retained = peer.editor("Source").unwrap();
            assert_eq!(retained.ids, source.ids);
            assert_eq!(retained.entries[1].replace, "Peer replacement");
            assert!(peer.editor("Destination").unwrap().entries.is_empty());
            assert!(peer.pending().unwrap().is_empty());
        }
    }
    #[test]
    fn selection_range_filtered_all_move_and_edit_destination() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let db = typerelay_client::database::Database::open(&app.store.directory).unwrap();
        let source = db.import("Source", "matches: [{trigger: a, replace: Alpha}, {trigger: b, replace: Beta}, {trigger: c, replace: Gamma}]").unwrap();
        db.create("Destination").unwrap();
        app.file = Some(source); app.screen = Screen::Browse; app.snippets_state.select(Some(0));
        Fixture::key(&mut app, KeyCode::Char(' '), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::SHIFT);
        assert_eq!(app.selected_ids.len(), 2);
        Fixture::key(&mut app, KeyCode::Char('d'), KeyModifiers::CONTROL);
        assert!(app.selected_ids.is_empty());
        app.search = App::text("Beta"); app.snippets_state.select(Some(0));
        Fixture::key(&mut app, KeyCode::Char('a'), KeyModifiers::CONTROL);
        assert_eq!(app.selected_ids.len(), 1);
        Fixture::key(&mut app, KeyCode::F(8), KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Move);
        Fixture::key(&mut app, KeyCode::Esc, KeyModifiers::NONE);
        assert_eq!(app.screen, Screen::Browse);
        assert_eq!(app.selected_ids.len(), 1);
        Fixture::key(&mut app, KeyCode::F(8), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Char('m'), KeyModifiers::NONE);
        assert_eq!(db.editor("Destination").unwrap().entries[0].trigger, "b");
        assert!(app.selected_ids.is_empty());
        app.search = App::text(""); app.snippets_state.select(Some(0));
        app.edit(false).unwrap();
        app.expansion = App::text("Edited in form");
        Fixture::key(&mut app, KeyCode::Char('m'), KeyModifiers::CONTROL);
        assert_eq!(app.screen, Screen::Move);
        Fixture::key(&mut app, KeyCode::Down, KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert!(app.move_destination.is_some());
        assert!(app.dirty());
        Fixture::key(&mut app, KeyCode::Char('s'), KeyModifiers::CONTROL);
        assert_eq!(app.screen, Screen::Browse);
        assert!(db.editor("Destination").unwrap().entries.iter().any(|entry|entry.trigger == "a" && entry.replace == "Edited in form"));
        assert_eq!(db.snapshot().unwrap().len(), 3);
    }
	#[test]
    fn library_picker_refuses_to_merge_after_destination_changes() {
        let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());let db=typerelay_client::database::Database::open(&app.store.directory).unwrap();
        let destination=db.import("Destination","matches: [{trigger: first, replace: First}]").unwrap();
        let source=db.import("Source","matches: [{trigger: second, replace: Second}]").unwrap();
        app.refresh();
        let index=app.files.iter().position(|file|file.name=="Source").unwrap()+1;
        app.file_state.select(Some(index));
        Fixture::key(&mut app,KeyCode::Char('m'),KeyModifiers::NONE);
        Fixture::key(&mut app,KeyCode::Enter,KeyModifiers::NONE);
        assert_eq!(app.screen,Screen::Confirm);
        db.edit(&destination,Some(0),None).unwrap();
        assert!(app.confirm(0).unwrap_err().to_string().contains("Library changed"));
        assert_eq!(db.library(&source.id).unwrap()["state"],"active");
        assert!(db.editor("Destination").unwrap().entries.is_empty());
    }
    #[test]
    fn library_picker_merges_selected_source_and_supports_confirmation_cancel() {
		let temp=tempfile::tempdir().unwrap();let mut app=Fixture::app(temp.path());let db=typerelay_client::database::Database::open(&app.store.directory).unwrap();db.import("Destination","matches: [{trigger: first, replace: First}]").unwrap();let source=db.import("Recovered","matches: [{trigger: second, replace: Second}]").unwrap();app.refresh();let index=app.files.iter().position(|file|file.name=="Recovered").unwrap()+1;app.file_state.select(Some(index));Fixture::key(&mut app,KeyCode::Char('m'),KeyModifiers::NONE);assert_eq!(app.screen,Screen::Move);Fixture::key(&mut app,KeyCode::Enter,KeyModifiers::NONE);assert_eq!(app.screen,Screen::Confirm);Fixture::key(&mut app,KeyCode::Esc,KeyModifiers::NONE);assert_eq!(app.screen,Screen::Files);app.file_state.select(Some(index));let mut terminal=ratatui::Terminal::new(ratatui::backend::TestBackend::new(100,30)).unwrap();terminal.draw(|frame|app.draw(frame)).unwrap();app.handle(Event::Mouse(ratatui::crossterm::event::MouseEvent{kind:MouseEventKind::Down(MouseButton::Left),column:app.merge_button.x+1,row:app.merge_button.y+1,modifiers:KeyModifiers::NONE}));assert_eq!(app.screen,Screen::Move);Fixture::key(&mut app,KeyCode::Enter,KeyModifiers::NONE);Fixture::key(&mut app,KeyCode::Char('m'),KeyModifiers::NONE);assert_eq!(app.screen,Screen::Files);assert_eq!(app.status,"Libraries merged");assert_eq!(db.library(&source.id).unwrap()["state"],"trashed");assert_eq!(db.editor("Destination").unwrap().entries.len(),2);
	}
    #[test]
    fn bulk_trash_uses_selection_and_readonly_cannot_select() {
        let temp = tempfile::tempdir().unwrap(); let mut app = Fixture::app(temp.path());
        let db = typerelay_client::database::Database::open(&app.store.directory).unwrap();
        let source = db.import("Source", "matches: [{trigger: a, replace: A}, {trigger: b, replace: B}]").unwrap();
        app.file = Some(source); app.screen = Screen::Browse; app.snippets_state.select(Some(0));
        Fixture::key(&mut app, KeyCode::Char('a'), KeyModifiers::CONTROL);
        Fixture::key(&mut app, KeyCode::F(3), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.selected_ids.len(), 2);
        assert_eq!(db.snapshot().unwrap().len(), 2);
        Fixture::key(&mut app, KeyCode::F(3), KeyModifiers::NONE);
        Fixture::key(&mut app, KeyCode::Char('d'), KeyModifiers::NONE);
        assert_eq!(db.trash().unwrap().len(), 2);
        db.trash_action(&db.trash().unwrap()[0], "restore").unwrap();
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.edit',json('false'))", []).unwrap();
        app.refresh();
        Fixture::key(&mut app, KeyCode::Char(' '), KeyModifiers::NONE);
        assert!(app.selected_ids.is_empty());
        assert!(app.status.contains("read-only"));
    }

}

mod app;
mod ai_dialog;
mod template_dialog;
mod terminal;
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use clap::Parser;
use ratatui::crossterm::event::{self, Event, KeyEventKind, MouseEventKind};
use std::{io::IsTerminal, path::PathBuf, sync::{Arc, atomic::{AtomicBool, Ordering}}, time::{Duration, Instant}};
use typerelay_client::{editor::{EditorStore, Paths}, panel::EditTarget, settings::SettingsStore};

#[derive(Parser)]
#[command(name = "typerelay-tui", version = env!("TYPERELAY_VERSION"), about = "Edit TypeRelay snippet files")]
struct Cli {
    #[arg(long)] dir: Option<PathBuf>,
    #[arg(long, hide = true, requires = "config_dir")] launcher_edit: Option<String>,
    #[arg(long, hide = true, requires = "launcher_edit", conflicts_with = "dir")] config_dir: Option<PathBuf>,
}

impl Cli {
    fn run(self) -> Result<()> {
        ensure!(std::io::stdin().is_terminal() && std::io::stdout().is_terminal(), "Run typerelay-tui in an interactive terminal");
        let running = Arc::new(AtomicBool::new(true));
        let signal = running.clone();
        ctrlc::set_handler(move || signal.store(false, Ordering::SeqCst))?;
        let mut target: Option<EditTarget> = self.launcher_edit.as_deref().map(|payload| {
            let bytes = URL_SAFE_NO_PAD.decode(payload).context("Invalid launcher edit target")?;
            serde_json::from_slice(&bytes).context("Invalid launcher edit target")
        }).transpose()?;
        let config = match self.config_dir { Some(path) => path, None => Paths::config_dir()? };
        let store = EditorStore::new(self.dir.unwrap_or(config.join("snippets")))?;
        let settings = SettingsStore::open(config.join("settings.yml"))?;
        typerelay_client::sync::Sync::worker(config.clone(), store.directory.clone());
        let database = typerelay_client::database::Database::open(&store.directory)?;
        let mut generation = database.generation()?;
        let mut app = app::App::new(store, settings)?;
        #[cfg(target_os = "linux")]
        let _registration = if typerelay_client::desktop::Hyprland::session_active() {
            Some(typerelay_client::desktop::Registration::current_window()?)
        } else {
            None
        };
        let (_guard, mut terminal) = terminal::TerminalSession::enter()?;
        let interval = Duration::from_millis(33);
        let mut last_draw = Instant::now() - interval;
        let mut dirty = true;
        let mut sync_status = Vec::new();
        while !app.quit && running.load(Ordering::SeqCst) && terminal::TerminalSession::connected() {
            if app.ai_tick() { dirty = true; }
            if let Ok(next) = database.generation() && next != generation { generation = next; app.refresh(); dirty = true; }
            if target.as_ref().is_some_and(|hit| app.open_launcher_hit(hit)) { target = None; dirty = true; }
            let next_status = std::fs::read(config.join("sync/status")).unwrap_or_default();
            if next_status != sync_status { sync_status = next_status; dirty = true; }
            if dirty && last_draw.elapsed() >= interval {
                terminal.draw(|frame| app.draw(frame))?;
                dirty = false;
                last_draw = Instant::now();
            }
            let timeout = if dirty { interval.saturating_sub(last_draw.elapsed()) } else { Duration::from_millis(250) };
            if event::poll(timeout)? {
                let input = terminal::TerminalSession::normalize(event::read()?);
                if matches!(&input, Event::Mouse(mouse) if mouse.kind == MouseEventKind::Moved) || matches!(&input, Event::Key(key) if key.kind == KeyEventKind::Release) { continue; }
                app.handle(input);
                dirty = true;
            }
        }
        app.quit_preserving()?;
        Ok(())
    }
}

fn main() -> Result<()> {
    let interactive = std::io::stdin().is_terminal();
    Cli::parse().run().or_else(|error| if interactive && !terminal::TerminalSession::connected() { Ok(()) } else { Err(error) })
}

use typerelay_client::config;
#[cfg(target_os = "linux")]
mod omarchy;
#[cfg(target_os = "linux")]
use typerelay_client::clipboard;
#[cfg(target_os = "linux")]
use typerelay_client::installation;

use anyhow::Result;
use clap::{Args, Parser, Subcommand, ValueEnum};
use typerelay_client::settings::{EU_SERVER, SettingsStore, US_SERVER};
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "typerelay", version = env!("TYPERELAY_VERSION"), about = "TypeRelay command-line tools for snippets and synchronization")]
struct Cli { #[command(subcommand)] command: Commands }

#[derive(Args)]
struct ConfigSource {
    #[arg(long, conflicts_with = "dir")]
    file: Option<PathBuf>,
    #[arg(long)]
    dir: Option<PathBuf>,
}

impl ConfigSource {
    fn path(self) -> Result<PathBuf> {
        if let Some(path) = self.file.or(self.dir) { return Ok(path); }
        Ok(typerelay_client::editor::Paths::config_dir()?.join("snippets"))
    }
}

#[derive(Clone, ValueEnum)]
enum Region { Us, Eu }

#[derive(Subcommand)]
enum Commands {
    /// Validate snippet files or the local library database.
    Validate { #[command(flatten)] source: ConfigSource },
    #[command(hide = true)]
    ImportEspanso { source: PathBuf, destination: PathBuf },
    /// Upgrade legacy comma-prefixed YAML triggers to bare abbreviations.
    #[command(long_about = "Upgrade legacy YAML triggers (for example, ,hello becomes hello) and add the local trigger_prefix setting if missing. Existing settings are preserved. Changed files are backed up before writing. This does not import libraries into the database. Use --check to preview without writing.")]
    Migrate { #[command(flatten)] source: ConfigSource, #[arg(long)] check: bool, #[arg(long)] settings: Option<PathBuf>, #[arg(long)] json: bool },
    #[cfg(target_os = "linux")]
    #[command(hide = true)]
    PruneStorageBackups,
    #[cfg(target_os = "linux")]
    /// Check the Omarchy session and required tools.
    Doctor,
    /// Connect this device to a TypeRelay server.
    Connect {
        /// Select the US or EU hosted server.
        #[arg(long, conflicts_with = "server")] region: Option<Region>,
        /// Use a custom server origin. Without a server or region, use the saved server or the US.
        #[arg(long)] server: Option<String>,
        #[arg(long)] no_browser: bool,
    },
    /// Queue a local library for synchronization.
    Enroll { filename: String },
    /// Synchronize now and print the resulting status.
    Sync,
    /// Disconnect this device and keep local libraries.
    Disconnect,
    /// Import snippets; choose yaml, bundle, or espanso.
    Import { #[command(subcommand)] format: ImportFormat },
    /// Export a library as YAML or a .typerelay.zip bundle.
    Export { name: String, destination: PathBuf },
	/// Merge every active snippet into another library and move the source to Trash.
	Merge { source: String, destination: String },
    #[command(hide = true)]
    Inspect,
    #[command(hide = true)]
    DatabaseEdit { name: String, trigger: String, #[arg(long)] text: Option<String>, #[arg(long)] trash: bool },
    #[command(hide = true)]
    DatabaseReplay { operation: String },
    #[command(hide = true)]
    DatabaseBatch { source: String, #[arg(long)] destination: Option<String>, #[arg(long, num_args=1..)] triggers: Vec<String> },
    /// List edits the server rejected, or dismiss one after copying its content.
    Recovery { #[arg(long)] dismiss: Option<String> },
    /// List, restore, or permanently empty trashed items.
    Trash { #[arg(long)] restore: Option<String>, #[arg(long)] empty: bool, #[arg(long)] yes: bool },
    #[cfg(target_os = "linux")]
    #[command(hide = true)]
    ClipboardServe,
    #[cfg(target_os = "linux")]
    /// Run the text expansion engine.
    Run { #[command(flatten)] source: ConfigSource, #[arg(long, default_value = "auto")] device_name: String },
    #[cfg(target_os = "linux")]
    #[command(hide = true)]
    InputAccess { #[arg(long)] device_name: String },
    #[cfg(all(target_os = "linux", feature = "legacy-install"))]
    /// Install the Omarchy service and device access.
    Install { #[arg(long)] dry_run: bool, #[arg(long)] device_name: Option<String> },
	#[cfg(all(target_os = "linux", feature = "legacy-install"))]
	/// Remove the Omarchy installation.
	Uninstall { #[arg(long)] dry_run: bool },
	#[cfg(all(target_os = "linux", feature = "legacy-install"))]
	#[command(hide = true)]
	Update,
	#[cfg(all(target_os = "linux", feature = "legacy-install"))]
	#[command(hide = true)]
	Setup { #[arg(long)] panel_launcher: std::path::PathBuf, #[arg(long)] check: bool, #[arg(long)] automatic: bool },
}

#[derive(Subcommand)]
enum ImportFormat {
    /// Import TypeRelay YAML into a local library.
    Yaml { source: PathBuf, #[arg(long)] name: String },
    /// Import a TypeRelay ZIP bundle, including images, into a local library.
    Bundle { source: PathBuf, #[arg(long)] name: String },
    /// Convert static Espanso matches to a new TypeRelay YAML file.
    Espanso { source: PathBuf, destination: PathBuf },
}

impl Cli {
    fn execute(self) -> Result<()> {
        #[cfg(target_os = "linux")]
        if let Commands::InputAccess { device_name } = &self.command { return installation::Installer::grant_input_access(device_name); }
        let root = typerelay_client::editor::Paths::config_dir()?;
        match self.command {
            Commands::Connect { server, region, no_browser } => {
                let server = match (server, region) {
                    (Some(server), _) => server,
                    (_, Some(Region::Us)) => US_SERVER.into(),
                    (_, Some(Region::Eu)) => EU_SERVER.into(),
                    _ => {
                        let saved = SettingsStore::open(root.join("settings.yml"))?.settings.sync_url;
                        if saved.is_empty() { US_SERVER.into() } else { saved }
                    },
                };
                typerelay_client::sync::Sync::new(root.clone(), root.join("snippets"))?.connect(&server, !no_browser, false)?;
                println!("Connected to {server}.");
            },
            Commands::Enroll { filename } => { typerelay_client::sync::Sync::new(root.clone(), root.join("snippets"))?.enroll(&filename)?; println!("Library enrolled; changes queued for sync."); },
            Commands::Sync => { println!("Synchronizing…"); typerelay_client::sync::Sync::new(root.clone(), root.join("snippets"))?.cycle()?; println!("{}", std::fs::read_to_string(root.join("sync/status"))?); },
            Commands::Import { format } => match format {
                ImportFormat::Espanso { source, destination } => config::FileStore::import(&source, &destination)?,
                format => {
                    let bundle = matches!(format, ImportFormat::Bundle { .. });
                    let (ImportFormat::Yaml { source, name } | ImportFormat::Bundle { source, name }) = format else { unreachable!() };
                    let db = typerelay_client::database::Database::open(&root.join("snippets"))?;
                    if bundle { db.import_bundle(&name, &source)?; } else { db.import(&name, &std::fs::read_to_string(&source)?)?; }
                    println!("Imported {} into local library {name}.", source.display());
                }
            },
            Commands::Export { name, destination } => { typerelay_client::database::Database::open(&root.join("snippets"))?.export(&name, &destination)?; println!("Exported {name} to {}.", destination.display()); },
			Commands::Merge { source, destination } => { let db=typerelay_client::database::Database::open(&root.join("snippets"))?;let source_id=db.editor(&source)?.id;let destination_id=db.editor(&destination)?.id;let queued=db.merge(&source_id,&destination_id)?;if queued{typerelay_client::sync::Sync::trigger(&root)?;println!("Merge queued. Run typerelay sync to wait for completion.");}else{println!("Libraries merged. Source moved to Trash.");} },
            Commands::DatabaseEdit { name, trigger, text, trash } => { let db = typerelay_client::database::Database::open(&root.join("snippets"))?; let file = db.editor(&name)?; let index = file.entries.iter().position(|entry|entry.trigger == trigger); anyhow::ensure!(!trash || index.is_some(), "Snippet missing"); db.edit(&file, index, if trash { None } else { Some(config::Match { trigger, replace: text.ok_or_else(||anyhow::anyhow!("Text required"))?, ..index.map(|i|file.entries[i].clone()).unwrap_or_default() }) })?; },
            Commands::DatabaseBatch { source, destination, triggers } => {
                let db = typerelay_client::database::Database::open(&root.join("snippets"))?;
                let file = db.editor(&source)?;
                let ids: Vec<_> = file.entries.iter().enumerate().filter(|(_,entry)|triggers.contains(&entry.trigger)).map(|(index,_)|file.ids[index].clone()).collect();
                anyhow::ensure!(ids.len() == triggers.len(), "Selected snippet missing");
                let destination = destination.map(|name|db.editor(&name).map(|file|file.id)).transpose()?;
                db.batch(&file.id, destination.as_deref(), &db.batch_items(&file, &ids)?)?;
            },
            Commands::DatabaseReplay { operation } => { typerelay_client::database::Database::open(&root.join("snippets"))?.queue(&serde_json::from_str(&operation)?)?; },
            Commands::Inspect => { let db = typerelay_client::database::Database::open(&root.join("snippets"))?; let libraries: Vec<_> = db.libraries()?.into_iter().map(|mut library| { library["records"] = serde_json::json!(db.records(library["_id"].as_str().unwrap()).unwrap()); library }).collect(); println!("{}", serde_json::json!({"libraries":libraries,"pending":db.pending()?,"conflicts":db.meta("conflicts")?,"recovery":db.connection.query_row("SELECT count(*) FROM recovery", [], |row|row.get::<_, i64>(0))?})); },
            Commands::Recovery { dismiss } => {
                let directory = root.join("snippets");
                if let Some(id) = dismiss {
                    typerelay_client::panel::Panel::dismiss_recovery(&directory, &id)?;
                    println!("Dismissed recovery item {id}.");
                } else {
                    println!("{}", serde_json::to_string_pretty(&typerelay_client::panel::Panel::recovery(&directory)?)?);
                }
            },
            Commands::Trash { restore, empty, yes } => { let db = typerelay_client::database::Database::open(&root.join("snippets"))?; let rows = db.trash()?; if let Some(id) = restore { let target = rows.iter().find(|row| row["id"] == id).ok_or_else(||anyhow::anyhow!("Trash item not found"))?; db.trash_action(target, "restore")?; println!("Restored trash item {id}."); } else if empty { anyhow::ensure!(yes, "Pass --yes to permanently empty eligible Trash"); db.empty(&rows.into_iter().filter(|row| row["can_purge"] == true).collect::<Vec<_>>())?; println!("Emptied eligible trash items."); } else { println!("{}", serde_json::to_string_pretty(&rows)?); } },
            Commands::Disconnect => { typerelay_client::sync::Sync::new(root.clone(), root.join("snippets"))?.disconnect()?; println!("Disconnected. Local libraries retained."); },
            Commands::Validate { source } => {
                let path = source.path()?;
                let snapshot = if path.is_dir() && path.join("typerelay.sqlite").exists() { typerelay_client::database::Database::open(&path)?.snapshot()? } else { config::FileStore::open(path)?.snapshot };
                println!("Valid: {} snippets", snapshot.len());
            }
            Commands::ImportEspanso { source, destination } => config::FileStore::import(&source, &destination)?,
            Commands::Migrate { source, check, settings, json } => {
                let settings = settings.unwrap_or(typerelay_client::editor::Paths::config_dir()?.join("settings.yml"));
                let report = typerelay_client::migration::Migration::run(&source.path()?, &settings, check)?;
                if json { println!("{}", serde_json::to_string(&report)?); return Ok(()); }
                println!("{}: {} triggers, {} files", if check { "Migration preview" } else { "Migration complete" }, report.snippets, report.files);
                if let Some(backup) = report.backup { println!("Backups: {}", backup.display()); }
            }
            #[cfg(target_os = "linux")]
            Commands::ClipboardServe => clipboard::PasteJob::serve_clipboard()?,
            #[cfg(target_os = "linux")]
            Commands::InputAccess { .. } => unreachable!("Input access is handled before user data is opened"),
            #[cfg(target_os = "linux")]
            Commands::PruneStorageBackups => typerelay_client::storage_backups::prune()?,
            #[cfg(target_os = "linux")]
            Commands::Doctor => omarchy::Session::doctor()?,
            #[cfg(target_os = "linux")]
            Commands::Run { source, device_name } => {
                let path = source.path()?;
                anyhow::ensure!(path.is_dir(), "YAML runtime input is retired. Import a library, then run with --dir");
                typerelay_client::sync::Sync::worker(root, path.clone());
                omarchy::Session::run(typerelay_client::database::DatabaseSnapshot::open(&path)?, &device_name)?;
            },
            #[cfg(all(target_os = "linux", feature = "legacy-install"))]
            Commands::Install { dry_run, device_name } => installation::Installer::run("install", dry_run, device_name.as_deref(), None, false, false)?,
			#[cfg(all(target_os = "linux", feature = "legacy-install"))]
			Commands::Uninstall { dry_run } => installation::Installer::run("uninstall", dry_run, None, None, false, false)?,
			#[cfg(all(target_os = "linux", feature = "legacy-install"))]
			Commands::Update => installation::Installer::run("update", false, None, None, false, false)?,
			#[cfg(all(target_os = "linux", feature = "legacy-install"))]
			Commands::Setup { panel_launcher, check, automatic } => installation::Installer::run("setup", false, None, Some(&panel_launcher), check, automatic)?,
        }
        Ok(())
    }
}

fn main() -> std::process::ExitCode {
    match Cli::parse().execute() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Error: {error:#}");
            #[cfg(target_os = "linux")]
            if error.downcast_ref::<omarchy::Interference>().is_some() { return std::process::ExitCode::from(78); }
            std::process::ExitCode::FAILURE
        }
    }
}

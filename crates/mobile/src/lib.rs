//! Serialized native bridge. App storage and keyboard snapshots never contain OAuth credentials.
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, BTreeSet}, ffi::{CStr, CString, c_char}, fs, path::Path, sync::Arc};
use typerelay_client::{assets::Assets, config::Match, database::Database, editor::Paths, panel::Panel, sync::{Credentials, ServerError, Sync}, templates::Templates};
use typerelay_core::rich_text::{RichRequest, RichText};

#[cfg(unix)]
#[derive(Default)]
struct KeyboardCache(Option<(fs::File, Arc<Value>)>);

#[cfg(unix)]
static KEYBOARD_CACHE: std::sync::Mutex<KeyboardCache> = std::sync::Mutex::new(KeyboardCache(None));

#[cfg(unix)]
impl KeyboardCache {
    fn read(&mut self, shared: &Path) -> Result<Arc<Value>> {
        use std::{io::Read, os::unix::fs::MetadataExt};
        let marker = shared.join("keyboard.signed-out");
        if marker.try_exists()? { self.0 = None; return Ok(Arc::new(Mobile::signed_out_snapshot())); }
        let path = shared.join("keyboard.json");
        // Publication is atomic. Holding the old file open prevents inode reuse between reads.
        if let Some((file, snapshot)) = &self.0 {
            let current = fs::metadata(&path)?;
            let cached = file.metadata()?;
            if current.dev() == cached.dev() && current.ino() == cached.ino() { return Ok(Arc::clone(snapshot)); }
        }
        self.0 = None;
        let mut file = fs::File::open(path)?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        let snapshot = Arc::new(serde_json::from_slice(&bytes)?);
        if marker.try_exists()? { return Ok(Arc::new(Mobile::signed_out_snapshot())); }
        self.0 = Some((file, Arc::clone(&snapshot)));
        Ok(snapshot)
    }
}

pub struct Mobile;
#[derive(Debug)]
struct StaleKeyboardSnapshot;
impl std::fmt::Display for StaleKeyboardSnapshot {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { formatter.write_str("Snippets changed; select again") }
}
impl std::error::Error for StaleKeyboardSnapshot {}
impl Mobile {
    fn text<'a>(request: &'a Value, key: &str) -> Result<&'a str> { request[key].as_str().with_context(|| format!("Missing {key}")) }
    fn receipt_time() -> i64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|since| since.as_secs() as i64).unwrap_or(i64::MAX) }
    /// Keep receipts for 30 days from creation or first sight, and longer while a saved draft can retry the operation.
    fn prune_receipts(db: &Database) -> Result<()> {
        let now = Self::receipt_time();
        let cutoff = now - 30 * 24 * 60 * 60;
        db.connection.execute("UPDATE meta SET value=json_set(value,'$.at',?1) WHERE (key LIKE 'mobile-save-%' OR key LIKE 'mobile-delete-%' OR key LIKE 'mobile-trash-%') AND json_type(value)='object' AND json_extract(value,'$.at') IS NULL", [now])?;
        db.connection.execute("DELETE FROM meta WHERE (key LIKE 'mobile-save-%' OR key LIKE 'mobile-delete-%' OR key LIKE 'mobile-trash-%') AND CAST(json_extract(value,'$.at') AS INTEGER) < ?1
            AND key IS NOT (SELECT 'mobile-save-' || json_extract(value,'$.editing.operation_id') FROM meta WHERE key='mobile_draft')
            AND key IS NOT (SELECT 'mobile-save-' || json_extract(value,'$.editing.copy_operation') FROM meta WHERE key='mobile_draft')", [cutoff])?;
        Ok(())
    }
    fn signed_out_snapshot() -> Value { json!({"generation":"signed-out","libraries":[]}) }
    #[cfg(unix)]
    fn keyboard_snapshot(shared: &Path) -> Result<Arc<Value>> {
        KEYBOARD_CACHE.lock().unwrap_or_else(|error| error.into_inner()).read(shared)
    }
    #[cfg(not(unix))]
    fn keyboard_snapshot(shared: &Path) -> Result<Arc<Value>> {
        if shared.join("keyboard.signed-out").try_exists()? { return Ok(Arc::new(Self::signed_out_snapshot())); }
        Ok(Arc::new(serde_json::from_slice(&fs::read(shared.join("keyboard.json"))?)?))
    }
    fn clear_storage(directory: &Path, shared: &Path) -> Result<()> {
        let mut errors = Vec::new();
        let snapshot = Paths::atomic_write(&shared.join("keyboard.json"), &serde_json::to_vec(&Self::signed_out_snapshot())?, false);
        if let Err(error) = snapshot { errors.push(format!("keyboard snapshot: {error}")); }
        for path in [directory.to_path_buf(), shared.join("usage"), shared.join("assets")] {
            let result = fs::symlink_metadata(&path).and_then(|metadata| {
                if metadata.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) }
            });
            if let Err(error) = result && error.kind() != std::io::ErrorKind::NotFound {
                errors.push(format!("{}: {error}", path.file_name().unwrap_or_default().to_string_lossy()));
            }
        }
        ensure!(errors.is_empty(), "Could not clear mobile storage: {}", errors.join(", "));
        Ok(())
    }
    // Offline and server revisions can coincide after a conflict. Bind actions to the reviewed fields too.
    fn record_key(identity: &Value, library: &Value, record: &Value) -> Result<String> {
        let reviewed = (identity, &library["_id"], &library["permissions"], Database::audience(library), &record["id"], &record["revision"], &record["title"], &record["trigger"], &record["content"]);
        Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(&reviewed)?)))
    }
    fn reviewed(db: &Database, request: &Value) -> Result<bool> {
        let library = Self::text(request, "library")?;
        let record = db.record(library, Self::text(request, "id")?)?.context("Snippet no longer exists")?;
        let identity = db.meta("mobile_identity")?.or(db.meta("statistics_identity")?).unwrap_or_default();
        Ok(record["state"] == "active" && record["revision"] == request["record_revision"] && request["record_key"] == Self::record_key(&identity, &db.library(library)?, &record)?)
    }
    fn import_usage(db: &Database, shared: &Path) -> Result<()> {
        let path = shared.join("usage");
        if !path.try_exists()? { return Ok(()); }
        for file in fs::read_dir(path)? {
            let file = file?;
            if !file.file_type()?.is_file() || file.file_name().to_string_lossy().contains('.') { continue; }
            let bytes = fs::read(file.path())?;
            let value = serde_json::from_slice::<Value>(&bytes).ok().filter(|value| {
                let event = &value["event"];
                ["account","server","user"].iter().all(|key| value["identity"][key].as_str().is_some_and(|text| !text.is_empty()))
                    && event["event_id"].as_str().is_some_and(|id| (16..=80).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
                    && ["library","snippet","occurred_at"].iter().all(|key| event[key].as_str().is_some_and(|text| !text.is_empty()))
                    && matches!(event["action"].as_str(), Some("copy" | "insert")) && matches!(event["client"].as_str(), Some("mobile" | "ios" | "android"))
                    && event["characters"].is_u64()
            });
            let Some(value) = value else {
                // Even if quarantine fails, a malformed event must never block sync.
                let _ = fs::rename(file.path(), file.path().with_extension("invalid"));
                continue;
            };
            db.queue_usage(&value["identity"], &value["event"])?;
            fs::remove_file(file.path())?;
        }
        Ok(())
    }
    pub fn dispatch(directory: &Path, shared: &Path, request: &Value) -> Result<Value> {
        let action = Self::text(request, "action")?;
        // Extensions use only these read-only operations, without opening the SQLite database.
        if action == "keyboard" { return Ok(Arc::unwrap_or_clone(Self::keyboard_snapshot(shared)?)); }
        if action == "keyboard_matches" {
            let snapshot = Self::keyboard_snapshot(shared)?;
            ensure!(snapshot["generation"] == request["generation"], StaleKeyboardSnapshot);
            return Self::keyboard_matches(&snapshot, request);
        }
        if matches!(action, "keyboard_render" | "keyboard_usage") {
            let snapshot = Self::keyboard_snapshot(shared)?;
            let library = snapshot["libraries"].as_array().context("Invalid snapshot")?.iter().find(|library| library["_id"] == request["library"] && library["state"] == "active" && library["permissions"]["read"] == true).ok_or(StaleKeyboardSnapshot)?;
            let record = library["records"].as_array().context("Invalid library")?.iter().find(|record| record["id"] == request["id"] && record["state"] == "active").ok_or(StaleKeyboardSnapshot)?;
            if let Some(key) = request.get("record_key") { ensure!(key.is_string() && *key == record["record_key"], StaleKeyboardSnapshot); }
            // A verified render binds answers and delayed usage to one selection across unrelated syncs.
            let identity = &snapshot["statistics_identity"];
            let key = if request["selection_key"].is_string() && ["server", "account", "user"].iter().all(|field| identity[field].as_str().is_some_and(|value| !value.is_empty())) {
                format!("{:x}", Sha256::digest(serde_json::to_vec(&(identity, &library["_id"], &library["permissions"], record))?))
            } else { String::new() };
            ensure!(snapshot["generation"] == request["generation"] || (!key.is_empty() && request["selection_key"] == key), StaleKeyboardSnapshot);
            if action == "keyboard_usage" {
                if !identity["user"].is_string() || library["synced"] != true { return Ok(json!({})); }
                ensure!(matches!(request["kind"].as_str(), Some("copy" | "insert")), "Invalid usage action");
                let characters = request["characters"].as_u64().context("Missing character count")?;
                let client = if cfg!(target_os="ios") { "ios" } else if cfg!(target_os="android") { "android" } else { "mobile" };
                let event = Database::usage_event(Self::text(request,"library")?,Self::text(request,"id")?,library["shared"]==true,Self::text(request,"kind")?,client,characters as usize);
                let id = event["event_id"].as_str().context("Missing usage ID")?;
                fs::create_dir_all(shared.join("usage"))?;
                Paths::atomic_write(&shared.join("usage").join(id), &serde_json::to_vec(&json!({"identity":identity,"event":event}))?, false)?;
                return Ok(json!({}));
            }
            let content = &record["content"];
            // Only the containing app requests rich clipboard binaries; keyboard insertion stays lightweight.
            let mut assets = BTreeMap::new();
            if request["clipboard"] == true { for id in content["assets"].as_array().into_iter().flatten() {
                let id = id.as_str().context("Invalid asset ID")?;
                ensure!(id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()), "Invalid asset ID");
                assets.insert(id.into(), Self::shared_asset(&shared.join("assets").join(id),id)?);
            } }
            let mut rendered = Self::render(content, request, assets)?;
            if request["selection_key"].is_string() {
                rendered["selection_key"] = json!(key);
                rendered["generation"] = snapshot["generation"].clone();
            }
            return Ok(rendered);
        }
        let marker = shared.join("keyboard.signed-out");
        if action == "reset" {
            let blocked = Paths::atomic_write(&marker, b"signed out", false);
            #[cfg(unix)]
            { KEYBOARD_CACHE.lock().unwrap_or_else(|error| error.into_inner()).0 = None; }
            let cleaned = Self::clear_storage(directory, shared);
            blocked?;
            cleaned?;
            return Ok(json!({}));
        }
        let signed_out = marker.try_exists()?;
        if signed_out {
            if action == "state" {
                return Ok(json!({"mobile_bridge_version":3,"generation":"signed-out","libraries":[],"pending":0,"conflicts":[],"draft":null,"last_failure":null}));
            }
            ensure!(action == "bind", "Sign in again to connect this device.");
            // Finish any incomplete sign-out before accepting a new account.
            Self::clear_storage(directory, shared)?;
        }
        let db = Database::open(directory)?;
        let _ = Self::prune_receipts(&db);
        let publish_state = || Self::state(&db, shared, &request["editing"]);
        let result = match action {
            "state" => publish_state()?,
            "bind" | "check_binding" => {
                let user = Self::text(request, "user")?;
                ensure!(!user.is_empty(), "Missing user");
                let identity = json!({"server":Self::text(request,"server")?,"account":Self::text(request,"account")?,"user":user});
                let transaction = db.connection.unchecked_transaction()?;
                if let Some(previous) = db.meta("mobile_identity")? {
                    ensure!(previous["server"] == identity["server"] && previous["account"] == identity["account"], "Sign out before switching accounts; pending drafts belong to the previous account.");
                    if previous.get("user").is_none() {
                        // Never assign a legacy cache to a new login on account membership alone.
                        let synced = db.meta("statistics_identity")?.unwrap_or(Value::Null);
                        let verified = if synced["user"].is_string() { synced["account"] == identity["account"] && synced["user"] == user } else { action == "check_binding" && request["legacy_refresh"] == true };
                        ensure!(verified, "Reconnect with the original user to verify this device. Your drafts are preserved.");
                    } else {
                        ensure!(previous["user"] == user, "Sign out before switching users. Your drafts belong to the original user.");
                    }
                } else {
                    ensure!(action == "bind", "Sign in again to connect this device.");
                }
                db.set_meta("mobile_identity", &identity)?;
                transaction.commit()?;
                if signed_out { fs::remove_file(marker)?; }
                json!({})
            }
            "resolve" => {
                let id = Self::text(request, "id")?;
                let transaction = db.connection.unchecked_transaction()?;
                let conflict = db.review_conflicts()?.into_iter().find(|conflict| conflict["_id"] == id).context("Conflict is no longer available")?;
                let library_id = conflict["library"].as_str().context("Missing conflict library")?;
                db.editable(library_id)?;
                ensure!(matches!(request["choice"].as_str(), Some("server" | "local")), "Choose a resolution");
                if let Some((_, queued)) = db.pending()?.into_iter().find(|(_,operation)| operation["kind"] == "resolve" && operation["conflict"] == id) {
                    ensure!(queued["body"]["choice"] == request["choice"], "A different decision is already waiting to sync.");
                } else {
                    ensure!(request["base_library"] == library_id && request["base_revision"].is_u64() && request["base_revision"] == conflict["base_revision"], "This library changed. Reopen Conflicts to review the latest version.");
                    db.queue(&json!({"kind":"resolve","conflict":id,"library":library_id,"body":{"operation_id":Self::text(request,"operation_id")?,"choice":request["choice"],"base_library":library_id,"base_revision":request["base_revision"]}}))?;
                }
                transaction.commit()?;
                json!({"queued":true})
            }
            "trash" => json!(db.trash()?),
            "trash_action" => {
                let operation = Self::text(request, "operation_id")?;
                ensure!((16..=128).contains(&operation.len()) && operation.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'), "Invalid operation ID");
                let trash_action = Self::text(request, "trash_action")?;
                ensure!(matches!(trash_action, "restore" | "purge"), "Unknown Trash action");
                let key = format!("mobile-trash-{operation}");
                let signature = format!("{:x}", Sha256::digest(serde_json::to_vec(request)?));
                let transaction = db.connection.unchecked_transaction()?;
                if let Some(receipt) = db.meta(&key)? {
                    ensure!(receipt["signature"] == signature, "This Trash action already completed for another item.");
                } else {
                    db.trash_action(&request["target"], trash_action)?;
                    db.set_meta(&key, &json!({"signature":signature,"at":Self::receipt_time()}))?;
                }
                transaction.commit()?;
                json!({"completed":true,"items":db.trash()?})
            }
            "suspend" => { db.set_meta("keyboard_blocked", &json!(true))?; publish_state()?; json!({}) },
            "save" => {
                let operation = Self::text(request, "operation_id")?;
                ensure!((16..=128).contains(&operation.len()) && operation.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'), "Invalid operation ID");
                let key = format!("mobile-save-{operation}");
                // Exclude the retry capability so older exact-match receipts still replay.
                let mut fields = request.as_object().unwrap().iter().map(|(key, value)| (key.as_str(), value)).collect::<BTreeMap<_, _>>();
                fields.remove("resume");
                let signature = format!("{:x}", Sha256::digest(serde_json::to_vec(&fields)?));
                fields.remove("entry");
                let target = format!("{:x}", Sha256::digest(serde_json::to_vec(&fields)?));
                let transaction = db.connection.unchecked_transaction()?;
                ensure!(!db.mobile_draft_purged(request)?, "This draft was permanently deleted.");
                if let Some(source) = request["source_library"].as_str() {
                    if !request["id"].is_null() {
                        // Only the receipt for this copy may convert it into an edit.
                        let original = Self::text(request, "copy_operation")?;
                        let copy = db.meta(&format!("mobile-save-{original}"))?.context("Reopen the saved copy.")?;
                        ensure!(["library", "id", "source_library", "source_id", "record_key"].iter().all(|field| copy["baseline"][*field] == request[*field]), "Reopen the saved copy.");
                    }
                    let source = db.library(source).context("The draft library is no longer readable.")?;
                    ensure!(source["state"] == "active" && source["permissions"]["read"] == true, "The draft library is no longer readable.");
                }
                if let Some(receipt) = db.meta(&key)? {
                    if receipt["signature"] != signature {
                        // Hand back the committed baseline, never a newer version that wasn't reviewed.
                        ensure!(request["resume"] == true && receipt["target"] == target && receipt["baseline"].is_object(), "This save already completed with different content. Reopen the snippet.");
                        return Ok(json!({"rebase":receipt["baseline"]}));
                    }
                    transaction.commit()?;
                    publish_state()?;
                    return Ok(receipt["result"].clone());
                }
                let file = db.editor_id(Self::text(request, "library")?)?;
                ensure!(request["destination_audience"] == Database::audience(&db.library(&file.id)?), "Library sharing changed. Your draft is kept. Reopen it to review the destination.");
                let index = if let Some(id) = request["id"].as_str() { Some(file.ids.iter().position(|existing| existing == id).context("Snippet is no longer available")?) } else { None };
                if index.is_some() { ensure!(Self::reviewed(&db, request)?, "This snippet changed. Your draft is kept. Save as a new snippet to keep both versions."); }
                let entry: Match = serde_json::from_value(request["entry"].clone())?;
                let saved = db.edit(&file, index, Some(entry))?;
                let result = json!({"library": saved.id, "id": index.map(|index| saved.ids[index].clone()).unwrap_or_else(|| saved.ids.last().unwrap().clone())});
                let record = db.record(&saved.id, Self::text(&result, "id")?)?.context("Saved snippet unavailable")?;
                let identity = db.meta("mobile_identity")?.or(db.meta("statistics_identity")?).unwrap_or_default();
                let mut baseline = json!({"id":result["id"],"library":saved.id,"revision":saved.revision,"record_revision":record["revision"],"record_key":Self::record_key(&identity, &db.library(&saved.id)?, &record)?});
                if request["source_library"].is_string() {
                    baseline["source_library"] = request["source_library"].clone();
                    baseline["source_id"] = request["source_id"].clone();
                    baseline["copy_operation"] = json!(operation);
                }
                db.set_meta(&key, &json!({"signature":signature,"target":target,"baseline":baseline,"result":result,"at":Self::receipt_time()}))?;
                transaction.commit()?;
                result
            }
            "delete" => {
                let operation = Self::text(request, "operation_id")?;
                ensure!((16..=128).contains(&operation.len()) && operation.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'), "Invalid operation ID");
                let key = format!("mobile-delete-{operation}");
                let signature = format!("{:x}", Sha256::digest(serde_json::to_vec(request)?));
                if let Some(receipt) = db.meta(&key)? { ensure!(receipt["signature"] == signature, "This delete already completed for another snippet."); publish_state()?; return Ok(receipt["result"].clone()); }
                let transaction = db.connection.unchecked_transaction()?;
                let file = db.editor_id(Self::text(request, "library")?)?;
                let id = Self::text(request, "id")?;
                let index = file.ids.iter().position(|existing| existing == id).context("Snippet is no longer available")?;
                ensure!(Self::reviewed(&db, request)?, "This snippet changed. Reopen it before deleting.");
                db.edit(&file, Some(index), None)?;
                let result = json!({"library":file.id,"id":id,"deleted":true});
                db.set_meta(&key, &json!({"signature":signature,"result":result,"at":Self::receipt_time()}))?;
                transaction.commit()?;
                result
            }
            "sync" => {
                Self::import_usage(&db, shared)?;
                let server = Self::text(request, "server")?;
                let mut credentials = Credentials { server: server.into(), access_token: Self::text(request, "access_token")?.into(), refresh_token: String::new(), account:None, device:None, user:None };
                let sync = Sync::new(directory.to_owned(), directory.to_owned())?;
                let result = sync.cycle_authenticated(&mut credentials);
                // A partially completed cycle may have removed access or applied acknowledged writes.
                if result.is_ok() { db.set_meta("keyboard_blocked", &json!(false))?; }
                let state = publish_state()?;
                result?;
                state
            }
            "asset_fetch" => {
                let credentials = Credentials { server: Self::text(request,"server")?.into(), access_token: Self::text(request,"access_token")?.into(), refresh_token: String::new(), account:None, device:None, user:None };
                Sync::new(directory.to_owned(), directory.to_owned())?.download_asset(&credentials, &db, &request["metadata"])?;
                request["metadata"].clone()
            }
            "asset_import" => {
                let bytes = STANDARD.decode(Self::text(request, "base64")?)?;
                let (metadata, bytes) = Assets::normalize(&bytes, "")?;
                db.put_asset(&metadata, &bytes, false)?;
                metadata
            }
            "asset" => {
                let (metadata, bytes) = db.asset(Self::text(request, "id")?)?.context("Image unavailable offline")?;
                json!({"url": format!("data:{};base64,{}", metadata["mime_type"].as_str().unwrap(), STANDARD.encode(bytes))})
            }
            "render" => {
                let content = &request["content"];
                if content["type"] == "rich_text" {
                    serde_json::to_value(Panel::rich_render(directory, content, serde_json::from_value(request.get("values").cloned().unwrap_or(json!({})))?, request["preview"] == true, Templates::clock())?)?
                } else { Self::render(content, request, BTreeMap::new())? }
            }
            "recovery" => json!(db.recovery()?),
            "dismiss_recovery" => { db.dismiss_recovery(Self::text(request, "id")?)?; json!({}) }
            "draft" => {
                let transaction = db.connection.unchecked_transaction()?;
                let draft = &request["draft"];
                ensure!(!db.mobile_draft_purged(&draft["editing"])?, "This draft was permanently deleted.");
                db.set_meta("mobile_draft", draft)?;
                transaction.commit()?;
                json!({})
            }
            _ => anyhow::bail!("Unknown mobile action"),
        };
        if matches!(action, "save" | "delete" | "trash_action") { publish_state()?; }
        Ok(result)
    }
    fn keyboard_matches(snapshot: &Value, request: &Value) -> Result<Value> {
        let mode = Self::text(request, "mode")?;
        ensure!(mode == "typing" || mode == "search", "Unknown keyboard match mode");
        let mut input = Self::text(request, if mode == "typing" { "context" } else { "query" })?;
        // Typing context is the last 128 graphemes, which can exceed 512 bytes; only its tail matters.
        if mode == "typing" { let mut start = input.len().saturating_sub(512); while !input.is_char_boundary(start) { start += 1; } input = &input[start..]; }
        ensure!(input.len() <= 512, "Keyboard match input is too long");
        let fragment = if mode == "typing" {
            let start = input.char_indices().rev().take_while(|(_, character)| character.is_ascii_alphanumeric() || *character == '-').last().map(|(index, _)| index).unwrap_or(input.len());
            let preceding = input[..start].chars().last();
            if preceding.is_some_and(|character| character.is_alphanumeric() || character == '_') || input.len() - start > 63 { "" } else { &input[start..] }
        } else { input.trim() };
        struct Hit<'a> {
            rank: u8,
            lower_trigger: String,
            library: &'a Value,
            id: &'a Value,
            title: &'a str,
            trigger: &'a str,
            replacement: &'a str,
        }
        let needle = fragment.to_lowercase();
        let mut ranked = Vec::new();
        if mode == "search" || !needle.is_empty() {
            for library in snapshot["libraries"].as_array().context("Invalid keyboard snapshot")? {
                for record in library["records"].as_array().context("Invalid keyboard records")? {
                    if mode=="typing" && record["abbreviation_collision"]==true { continue; }
                    let trigger = record.get("effective_trigger").unwrap_or(&record["trigger"]).as_str().unwrap_or("");
                    let title = record["title"].as_str().filter(|title| !title.is_empty()).unwrap_or(trigger);
                    let content = &record["content"];
                    let replacement = content["text"].as_str().filter(|text| !text.trim().is_empty()).or_else(|| content["markdown"].as_str()).unwrap_or(title);
                    let lower_trigger = trigger.to_lowercase();
                    let rank = if mode == "typing" {
                        if trigger.is_empty() || !lower_trigger.starts_with(&needle) { continue; }
                        if lower_trigger == needle { 0 } else { 1 }
                    } else if needle.is_empty() { 3 }
                    else if lower_trigger == needle { 0 }
                    else if lower_trigger.starts_with(&needle) { 1 }
                    else if lower_trigger.contains(&needle) || title.to_lowercase().contains(&needle) { 2 }
                    else if replacement.to_lowercase().contains(&needle) { 3 }
                    else { continue; };
                    ranked.push(Hit { rank, lower_trigger, library: &library["_id"], id: &record["id"], title, trigger, replacement });
                }
            }
        }
        ranked.sort_by(|left, right| left.rank.cmp(&right.rank).then(left.lower_trigger.cmp(&right.lower_trigger)).then(left.library.as_str().cmp(&right.library.as_str())).then(left.id.as_str().cmp(&right.id.as_str())));
        let unique_exact = mode == "typing" && ranked.len() == 1 && ranked[0].rank == 0;
        let limit = if mode == "typing" { 3 } else { 60 };
        let truncated = ranked.len() > limit;
        let matches: Vec<_> = ranked.into_iter().take(limit).map(|hit| {
            let preview: String = hit.replacement.split_whitespace().enumerate()
                .flat_map(|(index, word)| (index > 0).then_some(' ').into_iter().chain(word.chars()))
                .take(240).collect();
            json!({"id":hit.id,"library":hit.library,"title":hit.title,"trigger":hit.trigger,"preview":preview})
        }).collect();
        let exact = unique_exact.then(|| &matches[0]);
        Ok(json!({"fragment":fragment,"matches":matches,"exact":exact,"truncated":truncated}))
    }
    fn render(content: &Value, request: &Value, assets: BTreeMap<String, String>) -> Result<Value> {
        let values = serde_json::from_value(request.get("values").cloned().unwrap_or(json!({})))?;
        let clock = Templates::clock();
        if content["type"] == "rich_text" {
            Ok(serde_json::to_value(RichText::render(RichRequest { markdown: Self::text(content, "markdown")?.into(), variables: serde_json::from_value(content.get("variables").cloned().unwrap_or(json!({})))?, values, preview: request["preview"] == true, assets, now_ms: clock.0, offset_minutes: clock.1 }).map_err(anyhow::Error::msg)?)?)
        } else { Ok(serde_json::to_value(Templates::render_at(content, values, request["preview"] == true, clock)?)?) }
    }
    fn state(db: &Database, shared: &Path, editing: &Value) -> Result<Value> {
        let transaction = db.connection.unchecked_transaction()?;
        let mut libraries = Vec::new();
        let mut revisions = Vec::new();
        let statistics_identity = db.meta("statistics_identity")?;
        let identity = db.meta("mobile_identity")?.or_else(|| statistics_identity.clone()).unwrap_or_default();
        for (mut library, mut records) in db.editor_libraries()? {
            for record in &mut records {
                record["record_key"] = json!(Self::record_key(&identity, &library, record)?);
            }
            library["records"] = Value::Array(records);
            library["audience"] = json!(Database::audience(&library));
            revisions.push(library.as_object_mut().unwrap().remove("editor_revision").context("Missing editor revision")?);
            libraries.push(library);
        }
        let mut hash = Sha256::new();
        serde_json::to_writer(&mut hash, &(&statistics_identity, &libraries))?;
        let generation = format!("{:x}", hash.finalize());
        let mut conflicts = db.review_conflicts()?;
        if !conflicts.is_empty() {
            let mut statement = db.connection.prepare("SELECT json_extract(operation,'$.conflict'), json_extract(operation,'$.body.choice') FROM outbox WHERE json_extract(operation,'$.kind')='resolve'")?;
            let choices = statement.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?)))?.collect::<Result<BTreeMap<_,_>,_>>()?;
            for row in &mut conflicts {
                if let Some(choice) = row["_id"].as_str().and_then(|id| choices.get(id)) { row["pending_choice"] = json!(choice); }
            }
        }
        let (recovery, failure, _) = db.latest_recovery_failure()?;
        let mut result = json!({"mobile_bridge_version":3,"generation":generation,"pending":db.pending_count()?,"conflicts":conflicts,"draft":db.meta("mobile_draft")?,"last_failure":failure.or(recovery)});
        // Reopening after process death must check the transaction receipt, even if no UI callback ran.
        if let Some(operation) = result["draft"]["editing"]["operation_id"].as_str() {
            let committed = db.meta(&format!("mobile-save-{operation}"))?.is_some();
            result["draft"]["destinationLocked"] = json!(committed);
        }
        if db.mobile_draft_purged(editing)? { result["purged_operation"] = editing["operation_id"].clone(); }
        let blocked = db.meta("keyboard_blocked")? == Some(json!(true));
        transaction.commit()?;
        // Publish the same tree used for the hash, then restore app-only revision counters.
        let mut snapshot = json!({"generation":generation,"statistics_identity":statistics_identity});
        snapshot["libraries"] = Value::Array(libraries);
        if blocked {
            Self::publish(db, shared, &json!({"generation":"suspended","libraries":[],"statistics_identity":statistics_identity}))?;
        } else {
            Self::publish(db, shared, &snapshot)?;
        }
        for (library, revision) in snapshot["libraries"].as_array_mut().unwrap().iter_mut().zip(revisions) { library["editor_revision"] = revision; }
        result["libraries"] = snapshot["libraries"].take();
        Ok(result)
    }
    fn shared_asset(path: &Path, id: &str) -> Result<String> {
        let file = fs::symlink_metadata(path)?;
        ensure!(file.is_file() && file.len() <= 3 * 1048576, "Invalid shared image");
        let content = fs::read_to_string(path)?;
        let (prefix, encoded) = content.split_once(";base64,").context("Invalid shared image")?;
        ensure!(matches!(prefix, "data:image/png" | "data:image/jpeg" | "data:image/webp" | "data:image/gif"), "Invalid shared image");
        ensure!(format!("{:x}", Sha256::digest(STANDARD.decode(encoded)?)) == id, "Shared image hash mismatch");
        Ok(content)
    }
    fn publish(db: &Database, shared: &Path, snapshot: &Value) -> Result<()> {
        let libraries = &snapshot["libraries"];
        let mut referenced = BTreeSet::new();
        let directory = shared.join("assets");
        fs::create_dir_all(&directory)?;
        // Only read a SQLite BLOB and encode it once per changed file, even across repeated state calls.
        #[cfg(unix)]
        static VERIFIED: std::sync::Mutex<BTreeMap<String, fs::Metadata>> = std::sync::Mutex::new(BTreeMap::new());
        #[cfg(unix)]
        let mut verified = VERIFIED.lock().unwrap_or_else(|error| error.into_inner());
        for library in libraries.as_array().unwrap() {
            for record in library["records"].as_array().unwrap() {
                for id in record["content"]["assets"].as_array().into_iter().flatten() {
                    let id = id.as_str().context("Invalid asset ID")?;
                    ensure!(id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()), "Invalid asset ID");
                    if !referenced.insert(id.to_owned()) { continue; }
                    let path = directory.join(id);
                    let file = fs::symlink_metadata(&path).ok().filter(fs::Metadata::is_file);
                    #[cfg(unix)]
                    if let (Some(current), Some(previous)) = (&file, verified.get(id)) {
                        use std::os::unix::fs::MetadataExt;
                        let stamp = |m: &fs::Metadata| (m.dev(), m.ino(), m.len(), m.ctime(), m.ctime_nsec(), m.mtime(), m.mtime_nsec());
                        if stamp(current) == stamp(previous) { continue; }
                    }
                    if let Some((metadata, bytes)) = db.asset(id)? && format!("{:x}", Sha256::digest(&bytes)) == id {
                        let content = format!("data:{};base64,{}", Self::text(&metadata, "mime_type")?, STANDARD.encode(bytes));
                        if file.is_none_or(|file| file.len() != content.len() as u64) || !fs::read(&path).is_ok_and(|bytes| bytes == content.as_bytes()) {
                            Paths::atomic_write(&path, content.as_bytes(), false)?;
                        }
                    } else if Self::shared_asset(&path,id).is_err() {
                        if file.is_some() { fs::remove_file(&path)?; }
                        continue;
                    }
                    #[cfg(unix)]
                    verified.insert(id.to_owned(), fs::metadata(&path)?);
                }
            }
        }
        #[cfg(unix)]
        verified.retain(|id, _| referenced.contains(id));
        if !Self::keyboard_snapshot(shared).is_ok_and(|current| current.as_ref() == snapshot) {
            Paths::atomic_write(&shared.join("keyboard.json"), &serde_json::to_vec(snapshot)?, false)?;
        }
        for file in fs::read_dir(directory)? { let file = file?; if !referenced.contains(&file.file_name().to_string_lossy().to_string()) && file.file_type()?.is_file() { fs::remove_file(file.path())?; } }
        Ok(())
    }
    pub fn call(directory: &str, shared: &str, request: &str) -> String {
        let result = std::panic::catch_unwind(|| -> Result<Value> { ensure!(request.len() <= 12 * 1048576, "Request too large"); Self::dispatch(Path::new(directory), Path::new(shared), &serde_json::from_str(request)?) });
        match result { Ok(Ok(value)) => { let mut response = json!({}); response["data"] = value; response }, Ok(Err(error)) => json!({"error":error.to_string(),"status":if error.is::<StaleKeyboardSnapshot>() { Some(409) } else { error.downcast_ref::<ServerError>().map(|error|error.status) }}), Err(_) => json!({"error":"Native operation failed"}) }.to_string()
    }
    /// # Safety
    /// Pointers must be valid NUL-terminated UTF-8 strings, owned by the caller for this call.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn typerelay_mobile_call(directory: *const c_char, shared: *const c_char, request: *const c_char) -> *mut c_char {
        let read = |pointer| unsafe { CStr::from_ptr(pointer) }.to_string_lossy().into_owned();
        CString::new(Self::call(&read(directory), &read(shared), &read(request))).unwrap().into_raw()
    }
    /// # Safety
    /// Release exactly once, using a pointer returned by typerelay_mobile_call.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn typerelay_mobile_free(pointer: *mut c_char) { if !pointer.is_null() { drop(unsafe { CString::from_raw(pointer) }); } }
    #[cfg(target_os = "android")]
    #[unsafe(no_mangle)]
    pub extern "system" fn Java_com_typerelay_mobile_NativeCore_call(mut env: jni::JNIEnv, _class: jni::objects::JClass, directory: jni::objects::JString, shared: jni::objects::JString, request: jni::objects::JString) -> jni::sys::jstring {
        let result = (|| -> jni::errors::Result<String> { Ok(Self::call(&String::from(env.get_string(&directory)?), &String::from(env.get_string(&shared)?), &String::from(env.get_string(&request)?))) })().unwrap_or_else(|_| "{\"error\":\"Invalid native request\"}".into());
        env.new_string(result).map(|value|value.into_raw()).unwrap_or(std::ptr::null_mut())
    }
}

#[cfg(test)]
mod tests;

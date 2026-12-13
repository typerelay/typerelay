use crate::{bridge::Bridge, config::{Document, Match}, editor::{OpenFile, Paths}};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{fs,io::{Read,Write}, path::{Path, PathBuf}, time::Duration as StdDuration};
use typerelay_core::Snapshot;
use uuid::Uuid;

const FAILURE_CTE: &str = "WITH failure AS (
    SELECT CASE json_type(stored.value) WHEN 'text' THEN json_extract(stored.value,'$') ELSE json_extract(stored.value,'$.message') END AS message,
        CASE WHEN json_type(stored.value)='object' THEN stored.value
            WHEN substr(stored.value,-1)=' ' AND json_extract(link.value,'$.stored_message')=stored.value THEN link.value
        END AS provenance
    FROM meta stored LEFT JOIN meta link ON link.key='last_failure_link' WHERE stored.key='last_failure'
)";
const LINKED_FAILURE_CTE: &str = ", linked AS (
    SELECT ids.value FROM failure, json_each(failure.provenance,'$.recovery_ids') ids
)";

pub struct Database {
    pub connection: Connection,
    directory: PathBuf,
    #[cfg(test)]
    record_scans: std::cell::Cell<usize>,
}

#[derive(Debug)]
pub(crate) struct MissingSnapshotImage;
impl std::fmt::Display for MissingSnapshotImage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { formatter.write_str("Rich text image is not available locally") }
}
impl std::error::Error for MissingSnapshotImage {}

#[derive(Debug)]
pub(crate) struct SnapshotLimit(&'static str);
impl std::fmt::Display for SnapshotLimit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { formatter.write_str(self.0) }
}
impl std::error::Error for SnapshotLimit {}
impl Database {
    pub fn open(directory: &Path) -> Result<Self> {
        fs::create_dir_all(directory)?;
        let connection = Connection::open(directory.join("typerelay.sqlite"))?;
        connection.busy_timeout(StdDuration::from_secs(3))?;
        connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS libraries(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,data TEXT NOT NULL,synced INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1);
            CREATE TABLE IF NOT EXISTS snippets(id TEXT PRIMARY KEY,library TEXT NOT NULL,data TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS snippet_library ON snippets(library);
            CREATE INDEX IF NOT EXISTS active_trigger ON snippets(library,json_extract(data,'$.trigger')) WHERE json_valid(data) AND json_extract(data,'$.state')='active';
            CREATE INDEX IF NOT EXISTS snippet_position ON snippets(library,json_extract(data,'$.position')) WHERE json_valid(data);
            CREATE TABLE IF NOT EXISTS departures(library TEXT,id TEXT,PRIMARY KEY(library,id));
            CREATE TABLE IF NOT EXISTS base_libraries(id TEXT PRIMARY KEY,data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS base_snippets(id TEXT PRIMARY KEY,library TEXT NOT NULL,data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS usage_events(id TEXT PRIMARY KEY,identity TEXT NOT NULL,event TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT,operation TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS outbox_merge_source ON outbox(json_extract(operation,'$.source')) WHERE json_valid(operation) AND json_extract(operation,'$.kind') IN ('merge_local','merge_synced');
            CREATE INDEX IF NOT EXISTS outbox_personal_snippet ON outbox(json_extract(operation,'$.snippet')) WHERE json_valid(operation) AND json_extract(operation,'$.kind')='personal';
            CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS recovery(id TEXT PRIMARY KEY,library TEXT,snippet TEXT,data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS tui_drafts(id TEXT PRIMARY KEY,identity TEXT NOT NULL,data TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS legacy_merge_drafts ON tui_drafts(id) WHERE json_extract(data,'$.origin_snippet') IS NULL AND json_type(data,'$.conflict')='text';
			CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY,mime_type TEXT NOT NULL,size INTEGER NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL,animated INTEGER NOT NULL DEFAULT 0,source_urls TEXT NOT NULL DEFAULT '[]',data BLOB NOT NULL,uploaded INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS library_asset_sources(library TEXT NOT NULL REFERENCES libraries(id) ON UPDATE CASCADE ON DELETE CASCADE,asset TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,urls TEXT NOT NULL,PRIMARY KEY(library,asset));
            CREATE TABLE IF NOT EXISTS snippet_assets(snippet TEXT NOT NULL,asset TEXT NOT NULL,PRIMARY KEY(snippet,asset));
            CREATE INDEX IF NOT EXISTS snippet_asset_asset ON snippet_assets(asset);
            CREATE TRIGGER IF NOT EXISTS remove_snippet_assets AFTER DELETE ON snippets BEGIN DELETE FROM snippet_assets WHERE snippet=OLD.id; END;")?;
        if !connection.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('recovery') WHERE name='reason')",[],|row|row.get::<_,bool>(0))? { connection.execute("ALTER TABLE recovery ADD COLUMN reason TEXT NOT NULL DEFAULT ''",[])?; }
        connection.execute("DELETE FROM meta WHERE key='staged'",[])?;
        let db = Self { connection, directory: directory.to_owned(), #[cfg(test)] record_scans: Default::default() };
        db.migrate()?;
        db.migrate_last_failure()?;
        db.link_legacy_merge_drafts()?;
        db.install_recovery_cleanup()?;
        Ok(db)
    }
    pub fn search_index(&self) -> Result<()> {
        if !self.connection.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='search_state')",[],|row|row.get::<_,bool>(0))? {
            let transaction=rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
            self.connection.execute_batch("CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(id UNINDEXED, library UNINDEXED, revision UNINDEXED, library_name UNINDEXED, abbreviation, title, body, tokenize='unicode61 remove_diacritics 2', prefix='2 3 4'); CREATE VIRTUAL TABLE IF NOT EXISTS search_vocab USING fts5vocab(search_fts, 'row'); CREATE TABLE IF NOT EXISTS search_state(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, built INTEGER NOT NULL); INSERT OR IGNORE INTO search_state VALUES(1,1,0);")?;
            for table in ["snippets","libraries","outbox"] { for operation in ["INSERT","UPDATE","DELETE"] { self.connection.execute_batch(&format!("CREATE TRIGGER IF NOT EXISTS search_dirty_{table}_{operation} AFTER {operation} ON {table} BEGIN UPDATE search_state SET version=version+1 WHERE id=1; END;"))?; } }
            transaction.commit()?;
        }
        if !self.connection.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='search_dirty_personal_UPDATE')",[],|row|row.get::<_,bool>(0))? {
            let transaction=rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
            for operation in ["INSERT","UPDATE","DELETE"] {
                self.connection.execute_batch(&format!("DROP TRIGGER IF EXISTS search_dirty_meta_{operation}; CREATE TRIGGER IF NOT EXISTS search_dirty_personal_{operation} AFTER {operation} ON meta WHEN {} BEGIN UPDATE search_state SET version=version+1 WHERE id=1; END;",match operation {"INSERT"=>"NEW.key='personal_abbreviations'","DELETE"=>"OLD.key='personal_abbreviations'",_=>"(OLD.key='personal_abbreviations' OR NEW.key='personal_abbreviations') AND (OLD.key<>NEW.key OR OLD.value<>NEW.value)"}))?;
            }
            transaction.commit()?;
        }
        if !self.connection.query_row("SELECT version!=built FROM search_state WHERE id=1",[],|row|row.get::<_,bool>(0))? {return Ok(());}
        let transaction=rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        if self.connection.query_row("SELECT version!=built FROM search_state WHERE id=1",[],|row|row.get::<_,bool>(0))? {
            self.connection.execute("DELETE FROM search_fts",[])?;
            let mut insert=self.connection.prepare("INSERT INTO search_fts(id,library,revision,library_name,abbreviation,title,body) VALUES(?1,?2,?3,?4,?5,?6,?7)")?;
            for library in self.libraries()?.iter().filter(|library|library["state"]=="active"&&library["permissions"]["read"]==true) {
                let id=library["_id"].as_str().context("Invalid library ID")?;
                for record in self.effective_records(id)?.iter().filter(|record|record["state"]=="active") {
                    insert.execute(params![record["id"].as_str(),id,record["revision"].as_i64().unwrap_or(0),library["name"].as_str().unwrap_or(""),record["effective_trigger"].as_str().unwrap_or(""),record["title"].as_str().unwrap_or(""),record["content"]["text"].as_str().or(record["content"]["markdown"].as_str()).unwrap_or("")])?;
                }
            }
            self.connection.execute("UPDATE search_state SET built=version WHERE id=1",[])?;
        }
        transaction.commit()?;Ok(())
    }
    pub fn meta(&self, key: &str) -> Result<Option<Value>> {
        let Some(text) = self.connection.query_row("SELECT value FROM meta WHERE key=?1", [key], |row| row.get::<_, String>(0)).optional()? else { return Ok(None); };
        let mut value: Value = serde_json::from_str(&text)?;
        if key == "last_failure" && value["message"].is_string() { value = value["message"].take(); }
        Ok(Some(value))
    }
    pub fn set_meta(&self, key: &str, value: &Value) -> Result<()> {
        self.set_meta_text(key, &value.to_string())
    }
    fn set_meta_text(&self, key: &str, value: &str) -> Result<()> {
        self.connection.execute("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value", params![key, value])?;
        Ok(())
    }
    fn write_last_failure(&self, message: &str, recovery_ids: &[String]) -> Result<()> {
        let mut stored_message = json!(message).to_string();
        // JSON whitespace keeps the text readable and distinguishes it from a legacy write.
        stored_message.push(' ');
        self.connection.execute("DELETE FROM meta WHERE key='legacy_failure_recovery'", [])?;
        self.connection.execute("DELETE FROM meta WHERE key='last_failure_recovery'", [])?;
        if recovery_ids.is_empty() {
            self.connection.execute("DELETE FROM meta WHERE key='last_failure_link'", [])?;
        } else {
            self.set_meta("last_failure_link", &json!({"stored_message":stored_message,"recovery_ids":recovery_ids}))?;
        }
        self.set_meta_text("last_failure", &stored_message)
    }
    fn link_legacy_merge_drafts(&self) -> Result<()> {
        // Recover legacy merge origins before a sync can retire the conflict metadata.
        if !self.connection.query_row("SELECT EXISTS(SELECT 1 FROM tui_drafts WHERE json_extract(data,'$.origin_snippet') IS NULL AND json_type(data,'$.conflict')='text')", [], |row| row.get::<_,bool>(0))? { return Ok(()); }
        self.connection.execute("UPDATE tui_drafts AS draft SET data=json_set(data,'$.origin_snippet',c.snippet)
            FROM (SELECT json_extract(row.value,'$._id') AS conflict, json_extract(row.value,'$.library') AS library,
                         min(json_extract(row.value,'$.snippet')) AS snippet
                  FROM meta, json_each(meta.value) row WHERE meta.key='conflicts' AND row.type='object'
                  GROUP BY conflict,library HAVING count(DISTINCT json_extract(row.value,'$.snippet'))=1) c
            WHERE json_extract(draft.data,'$.origin_snippet') IS NULL AND json_extract(draft.data,'$.conflict')=c.conflict
              AND json_extract(draft.data,'$.origin_library')=c.library AND typeof(c.snippet)='text' AND length(c.snippet)>0", [])?;
        Ok(())
    }
    fn migrate_last_failure(&self) -> Result<()> {
        let Some(stored) = self.connection.query_row("SELECT value FROM meta WHERE key='last_failure' AND substr(value,1,1)='{'", [], |row| row.get::<_, String>(0)).optional()? else { return Ok(()); };
        let Ok(value) = serde_json::from_str::<Value>(&stored) else { return Ok(()); };
        let Some(message) = value["message"].as_str() else { return Ok(()); };
        let recovery_ids: Vec<String> = serde_json::from_value(value["recovery_ids"].clone()).unwrap_or_default();
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        if transaction.query_row("SELECT EXISTS(SELECT 1 FROM meta WHERE key='last_failure' AND value=?1)", [&stored], |row| row.get::<_, bool>(0))? {
            self.write_last_failure(message, &recovery_ids)?;
        }
        transaction.commit()?;
        Ok(())
    }
    fn install_recovery_cleanup(&self) -> Result<()> {
        let installed = "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='legacy_failure_write')";
        if self.connection.query_row(installed, [], |row| row.get::<_, bool>(0))? { return Ok(()); }
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        if !transaction.query_row(installed, [], |row| row.get::<_, bool>(0))? {
            let clear_failure = |linked| format!("DELETE FROM meta WHERE key='last_failure' AND EXISTS(
                {FAILURE_CTE}{LINKED_FAILURE_CTE}
                SELECT 1 WHERE {linked} AND NOT EXISTS(SELECT 1 FROM linked JOIN recovery ON recovery.id=linked.value)
            )");
            transaction.execute(&clear_failure("EXISTS(SELECT 1 FROM linked)"), [])?;
            transaction.execute("DELETE FROM meta WHERE key='last_failure_link' AND changes()>0", [])?;
            transaction.execute_batch(&format!("DROP TRIGGER IF EXISTS recovery_clear_failure;
                CREATE TRIGGER recovery_clear_failure AFTER DELETE ON recovery BEGIN
                    {};
                    DELETE FROM meta WHERE key='last_failure_link' AND changes()>0;
                END;", clear_failure("OLD.id IN (SELECT value FROM linked)")))?;
            // Legacy clients recover the rejected operation, delete it from the outbox, then write the warning.
            // Match its saved content here, including rows that the older client reused instead of inserting.
            transaction.execute_batch(include_str!("legacy_failure.sql"))?;
        }
        transaction.commit()?;
        Ok(())
    }
    pub fn usage(&self, library: &str, snippet: &str, action: &str, client: &str, characters: usize) -> Result<()> {
        if !self.synced(library)? { return Ok(()); }
        let Some(identity) = self.meta("statistics_identity")?.filter(|value| value["user"].is_string()) else { return Ok(()); };
        let event = Self::usage_event(library, snippet, self.library(library)?["shared"]==true, action, client, characters);
        self.queue_usage(&identity, &event)
    }
    pub fn usage_event(library: &str, snippet: &str, shared: bool, action: &str, client: &str, characters: usize) -> Value { json!({"event_id":Uuid::new_v4().to_string(),"library":library,"snippet":snippet,"action":action,"client":client,"occurred_at":Utc::now().to_rfc3339(),"characters":characters,"shared":shared}) }
    pub fn queue_usage(&self, identity: &Value, event: &Value) -> Result<()> { self.connection.execute("INSERT OR IGNORE INTO usage_events(id,identity,event) VALUES(?1,?2,?3)", params![event["event_id"].as_str().context("Missing usage ID")?, identity.to_string(), event.to_string()])?; Ok(()) }
    pub fn pending_usage(&self, identity: &Value) -> Result<Vec<Value>> {
        let mut statement = self.connection.prepare("SELECT event FROM usage_events WHERE identity=?1 ORDER BY rowid LIMIT 100")?;
        statement.query_map([identity.to_string()], |row| row.get::<_, String>(0))?.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }
    /// Drops queued usage that belongs to another identity (or to none when disconnected).
    pub fn retain_usage(&self, identity: Option<&Value>) -> Result<()> { self.connection.execute("DELETE FROM usage_events WHERE ?1 IS NULL OR identity<>?1", [identity.map(Value::to_string)])?; Ok(()) }
    pub fn acknowledge_usage(&self, ids: &[Value]) -> Result<()> { for id in ids { self.connection.execute("DELETE FROM usage_events WHERE id=?1", [id.as_str().context("Invalid usage acknowledgment")?])?; } Ok(()) }
    pub fn libraries(&self) -> Result<Vec<Value>> {
        let mut statement = self.connection.prepare("SELECT data FROM libraries ORDER BY name,id")?;
        statement.query_map([], |row| row.get::<_, String>(0))?.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }
    pub fn audience(library: &Value) -> &str {
        if library["shared"] == true { library["audience"].as_str().unwrap_or("shared") } else { "personal" }
    }
    pub(crate) fn check_audience(&self, id: &str, reviewed: &str) -> Result<()> {
        ensure!(Self::audience(&self.library(id)?) == reviewed, "Destination sharing changed. Review the destination again.");
        Ok(())
    }
    pub fn library(&self, id: &str) -> Result<Value> {
        let text: String = self.connection.query_row("SELECT data FROM libraries WHERE id=?1", [id], |row| row.get(0))?;
        Ok(serde_json::from_str(&text)?)
    }
    pub fn review_conflicts(&self) -> Result<Vec<Value>> {
        let transaction = if self.connection.is_autocommit() { Some(self.connection.unchecked_transaction()?) } else { None };
        let mut conflicts = Vec::new();
        // Review the canonical record and its revision together, before any pending edits are overlaid.
        let mut read = self.connection.prepare("SELECT COALESCE(b.data,l.data),b.id IS NOT NULL,s.data FROM libraries l
            LEFT JOIN base_libraries b ON b.id=l.id LEFT JOIN base_snippets s ON s.library=b.id AND s.id=?2
            WHERE l.id=?1 AND json_extract(l.data,'$.permissions.edit')=1 AND json_extract(l.data,'$.permissions.read')=1")?;
        for mut conflict in self.meta("conflicts")?.and_then(|value| value.as_array().cloned()).unwrap_or_default() {
            let info = read.query_row(params![conflict["library"].as_str(), conflict["snippet"].as_str()], |row| Ok((row.get::<_,String>(0)?,row.get::<_,bool>(1)?,row.get::<_,Option<String>>(2)?))).optional()?;
            let Some((library, canonical, record)) = info else { continue; };
            let library: Value = serde_json::from_str(&library)?;
            if canonical {
                conflict["server"] = record.map(|text| serde_json::from_str::<Value>(&text)).transpose()?.filter(|record| record["state"] == "active").unwrap_or(Value::Null);
            }
            conflict["library_name"] = library["name"].clone();
            conflict["base_revision"] = library["revision"].clone();
            conflicts.push(conflict);
        }
        if let Some(transaction) = transaction { transaction.commit()?; }
        Ok(conflicts)
    }
    pub fn records(&self, id: &str) -> Result<Vec<Value>> {
        #[cfg(test)]
        self.record_scans.set(self.record_scans.get()+1);
        let mut statement = self.connection.prepare("SELECT data FROM snippets WHERE library=?1 ORDER BY CAST(json_extract(data,'$.position') AS INTEGER),id")?;
        statement.query_map([id], |row| row.get::<_, String>(0))?.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }
    pub fn record(&self, library: &str, id: &str) -> Result<Option<Value>> {
        self.connection.query_row("SELECT data FROM snippets WHERE id=?1 AND library=?2", [id, library], |row| row.get::<_, String>(0)).optional()?.map(|text| serde_json::from_str(&text).map_err(Into::into)).transpose()
    }
    fn put_record(&self, library: &str, entry: &Value) -> Result<()> {
		let id=entry["id"].as_str().context("Missing snippet ID")?;
		self.connection.execute("INSERT INTO snippets(id,library,data) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET library=excluded.library,data=excluded.data", params![id, library, entry.to_string()])?;
		self.connection.execute("DELETE FROM snippet_assets WHERE snippet=?1",[id])?;
		if let Some(assets)=entry["content"]["assets"].as_array(){for asset in assets{self.connection.execute("INSERT OR IGNORE INTO snippet_assets(snippet,asset) VALUES(?1,?2)",params![id,asset.as_str().context("Invalid asset reference")?])?;}}
		Ok(())
    }
    fn put_library(&self, library: &Value, name: &str, synced: bool) -> Result<()> {
        self.connection.execute("INSERT INTO libraries(id,name,data,synced) VALUES(?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET name=excluded.name,data=excluded.data,synced=excluded.synced,version=version+1", params![library["_id"].as_str().context("Missing library ID")?, name, library.to_string(), synced])?;
        Ok(())
    }
    pub fn synced(&self, id: &str) -> Result<bool> { Ok(self.connection.query_row("SELECT synced FROM libraries WHERE id=?1", [id], |row| row.get(0))?) }
	fn sync_value(record:&Value)->Option<Value>{(record["state"]=="active").then(||json!({"trigger":record["trigger"],"title":record.get("title").cloned().unwrap_or(Value::Null),"content":record["content"]}))}
    fn detached_snippets(&self, id: &str) -> Result<Vec<(String,String)>> {
        // Include copies moved into a separate local library while disconnected.
        let mut records = self.connection.prepare("SELECT id,library FROM snippets WHERE library=?1 OR id IN (SELECT id FROM base_snippets WHERE library=?1)")?;
        Ok(records.query_map([id], |row| Ok((row.get(0)?,row.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
    }
    fn preserve_collision(&self, id: &str, replacements: &mut std::collections::BTreeMap<String,String>, rekeyed: &mut std::collections::BTreeSet<String>) -> Result<()> {
        // Snippet IDs are global in SQLite. A new library ID alone cannot isolate a restored server copy.
        for (snippet, library) in self.detached_snippets(id)? {
            if !rekeyed.contains(&snippet) {
                let replacement = self.rekey_detached_move(&snippet, &library)?;
                rekeyed.insert(replacement.clone());
                replacements.insert(snippet, replacement);
            }
        }
        self.connection.execute("DELETE FROM base_snippets WHERE library=?1", [id])?;
        self.connection.execute("DELETE FROM base_libraries WHERE id=?1", [id])?;
        let replacement = Uuid::new_v4().to_string();
        self.remap(id, &replacement)?;
        self.connection.execute("UPDATE libraries SET synced=0,version=version+1 WHERE id=?1", [&replacement])?;
        Ok(())
    }
	fn finish_local_merge(&self,id:&str)->Result<()> {let mut library=self.library(id)?;if library["state"]!="active"{return Ok(());}Self::mark_trash(&mut library,true);library["revision"]=json!(library["revision"].as_i64().unwrap_or(0)+1);self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1",params![id,library.to_string()])?;Ok(())}
    fn rekey_detached_move(&self, snippet: &str, destination: &str) -> Result<String> {
        // The server keeps the original ID. Preserve the independent local move before applying its record.
        let replacement = Uuid::new_v4().to_string();
        self.connection.execute("UPDATE snippets SET id=?2,data=json_set(data,'$.id',?2) WHERE id=?1", params![snippet,replacement])?;
        self.connection.execute("UPDATE snippet_assets SET snippet=?2 WHERE snippet=?1", params![snippet,replacement])?;
        self.connection.execute("UPDATE tui_drafts SET data=json_set(data,'$.file.ids[0]',?2) WHERE json_extract(data,'$.file.id')=?3 AND json_extract(data,'$.file.ids[0]')=?1", params![snippet,replacement,destination])?;
        self.connection.execute("UPDATE tui_drafts SET data=json_set(data,'$.origin_snippet',?2) WHERE json_extract(data,'$.origin_snippet')=?1", params![snippet,replacement])?;
        self.connection.execute("UPDATE recovery SET snippet=?2 WHERE snippet=?1", params![snippet,replacement])?;
        Ok(replacement)
    }
    fn remap_pending_snippets(&self, last_seq: i64, replacements: &std::collections::BTreeMap<String, String>) -> Result<()> {
        if replacements.is_empty() { return Ok(()); }
        for (seq, mut operation) in self.pending()?.into_iter().take_while(|(seq, _)| *seq <= last_seq) {
            let mut changed = false;
            for path in ["/body/snippets", "/body/changes", "/body/items", "/move_body/items", "/records"] {
                for row in operation.pointer_mut(path).and_then(Value::as_array_mut).into_iter().flatten() {
                    let Some(replacement) = row["id"].as_str().and_then(|id| replacements.get(id)) else { continue; };
                    if row["base"]["id"] == row["id"] { row["base"]["id"] = json!(replacement); }
                    row["id"] = json!(replacement);
                    changed = true;
                }
            }
            for path in ["/body/target/id", "/snippet"] {
                if let Some(value) = operation.pointer_mut(path) && let Some(replacement) = value.as_str().and_then(|id| replacements.get(id)) { *value = json!(replacement); changed = true; }
            }
            if changed { self.connection.execute("UPDATE outbox SET operation=?2 WHERE seq=?1", params![seq,operation.to_string()])?; }
        }
        Ok(())
    }
    pub(crate) fn detached_accounts(&self) -> Result<Vec<Value>> {
        Ok(match self.meta("detached")? {
            Some(Value::Array(accounts)) => accounts,
            Some(account) if account.is_object() => vec![account], // Legacy single-account record.
            _ => Vec::new(),
        })
    }
    fn same_actor(group: &Value, identity: &Value) -> bool {
        ["server","account","user"].iter().all(|key| identity[*key].is_string() && group[*key] == identity[*key])
    }
    pub(crate) fn apply_pull(&self, response: &Value, identity: &Value) -> Result<()> {
        let mut detached = self.detached_accounts()?;
        if detached.is_empty() || ["libraries","purged","tombstones"].iter().all(|key| response[*key].as_array().is_none_or(Vec::is_empty)) { return self.apply(response, None); }
        let remotes: std::collections::BTreeMap<_,_> = response["libraries"].as_array().into_iter().flatten().filter_map(|library| Some((library["_id"].as_str()?,library))).collect();
        let purged: std::collections::BTreeSet<_> = response["tombstones"].as_array().into_iter().flatten().filter_map(|record| record["id"].as_str()).collect();
        let purged_libraries: std::collections::BTreeSet<_> = response["purged"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let incoming: std::collections::BTreeSet<_> = remotes.values().flat_map(|row| row["records"].as_array().into_iter().flatten()).filter_map(|record| record["id"].as_str()).chain(purged.iter().copied()).collect();
        let mut matched = Vec::new();
        let mut collisions = Vec::new();
        for group in &mut detached {
            let same_user = Self::same_actor(group, identity);
            let Some(ids) = group["libraries"].as_array_mut() else { continue; };
            let mut remaining = Vec::new();
            for value in ids.drain(..) {
                let id = value.as_str().context("Invalid detached library ID")?;
                if same_user && remotes.contains_key(id) { matched.push(id.to_owned()); }
                else if !same_user && (remotes.contains_key(id) || purged_libraries.contains(id) || (!incoming.is_empty() && self.detached_snippets(id)?.iter().any(|(key,_)| incoming.contains(key.as_str())))) {
                    collisions.push(id.to_owned());
                } else { remaining.push(value); }
            }
            *ids = remaining;
        }
        if matched.is_empty() && collisions.is_empty() { return self.apply(response, None); }
        detached.retain(|group| group["libraries"].as_array().is_some_and(|ids| !ids.is_empty()));
        let backups = self.directory.parent().context("Missing configuration directory")?.join("backups");
        fs::create_dir_all(&backups)?;
        let backup = tempfile::Builder::new().prefix("reconnect-").tempdir_in(backups)?;
        self.connection.backup(rusqlite::MAIN_DB,backup.path().join("typerelay.sqlite"),rusqlite::backup::NO_PROGRESS)?;
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        let last_seq = self.latest_pending_seq()?;
        let mut statement = self.connection.prepare("SELECT DISTINCT json_extract(entry.value,'$.id') FROM outbox, json_each(operation,'$.body.snippets') entry WHERE json_extract(operation,'$.kind')='create' AND json_type(entry.value,'$.id')='text'")?;
        let enrolling = statement.query_map([], |row| row.get::<_,String>(0))?.collect::<rusqlite::Result<std::collections::BTreeSet<_>>>()?;
        let mut replacements = std::collections::BTreeMap::new();
        let mut rekeyed = std::collections::BTreeSet::new();
        let mut advances = std::collections::BTreeMap::<String,i64>::new();
        let mut trash = Vec::new();
        for id in collisions {
            self.preserve_collision(&id, &mut replacements, &mut rekeyed)?;
        }
        // Restore before edits and moves. Trash after them, using the expected revision after our own writes.
        for id in &matched {
            let local = self.library(id)?;
            let remote = remotes[id.as_str()];
            let base: Option<String> = self.connection.query_row("SELECT data FROM base_libraries WHERE id=?1", [id], |row| row.get(0)).optional()?;
            let Some(base) = base else { continue; };
            let base: Value = serde_json::from_str(&base)?;
            if local["state"] == base["state"] || local["state"] == remote["state"] { continue; }
            let action = match local["state"].as_str() { Some("active") => "restore", Some("trashed") => "trash", _ => continue };
            if remote["revision"] != base["revision"] || remote["permissions"]["manage"] != true {
                self.write_last_failure(&format!("{} changed while disconnected. Review the library before trying to {action} it again.", local["name"].as_str().unwrap_or("Library")), &[])?;
                continue;
            }
            let op = json!({"kind":"trash","library":id,"body":{"operation_id":Uuid::new_v4().to_string(),"action":action,"target":{"type":"library","id":id,"library":id,"revision":base["revision"]}}});
            if action == "restore" { self.queue(&op)?; } else { trash.push(op); }
        }
        let mut library_bases = std::collections::BTreeMap::new();
        let mut bases = std::collections::BTreeMap::new();
        let mut locals = std::collections::BTreeMap::new();
        let mut remote_rows = std::collections::BTreeMap::new();
        for library in &matched {
            let base: Option<String> = self.connection.query_row("SELECT data FROM base_libraries WHERE id=?1", [library], |row| row.get(0)).optional()?;
            let Some(base) = base else {
                self.preserve_collision(library, &mut replacements, &mut rekeyed)?;
                continue;
            };
            library_bases.insert(library, serde_json::from_str::<Value>(&base)?);
            // Offline creations in Trash have no server operation to replay after the pull.
            self.connection.execute("UPDATE snippets SET data=json_set(data,'$.local_trash',json('true'))
                WHERE library=?1 AND json_extract(data,'$.state')='trashed' AND julianday(json_extract(data,'$.expires_at'))>julianday('now')
                AND NOT EXISTS(SELECT 1 FROM base_snippets WHERE base_snippets.id=snippets.id)", [library])?;
            let mut statement = self.connection.prepare("SELECT id,data FROM base_snippets WHERE library=?1")?;
            for row in statement.query_map([library], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))? {
                let (id,data) = row?;
                bases.insert(id,(library,serde_json::from_str::<Value>(&data)?));
            }
            for record in self.records(library)? {
                let id = record["id"].as_str().context("Missing detached snippet ID")?;
                locals.insert(id.to_owned(),(library,record));
            }
            for record in remotes[library.as_str()]["records"].as_array().into_iter().flatten() {
                if let Some(id) = record["id"].as_str() { remote_rows.insert(id,(library,record)); }
            }
        }
        let mut changes = std::collections::BTreeMap::<_,Vec<Value>>::new();
        let mut additions = Vec::new();
        let mut moves = std::collections::BTreeMap::new();
        let mut snippet_trash = std::collections::BTreeMap::new();
        let mut held_triggers = std::collections::BTreeMap::<_,std::collections::BTreeMap<String,Vec<String>>>::new();
        for (id,(source,mut base)) in bases {
            if purged.contains(id.as_str()) { continue; }
            let local = locals.remove(&id);
            let Some((destination,mut local)) = local else {
                let destination: Option<(String,bool)> = self.connection.query_row("SELECT snippets.library,libraries.synced FROM snippets JOIN libraries ON libraries.id=snippets.library WHERE snippets.id=?1", [&id], |row| Ok((row.get(0)?,row.get(1)?))).optional()?;
                if let Some((destination,synced)) = destination && !matched.contains(&destination) && (!synced || enrolling.contains(id.as_str())) {
                    replacements.insert(id.clone(), self.rekey_detached_move(&id, &destination)?);
                }
                if base["state"] == "active" { changes.entry(source).or_default().push(json!({"id":id,"base_revision":base["revision"],"base":base,"value":null})); }
                continue;
            };
            if !matches!(local["state"].as_str(),Some("active"|"trashed")) { continue; }
            let deleted = local["state"] == "trashed";
            local["state"] = json!("active");
            let value = Self::sync_value(&local).unwrap();
            let mut revision = base["revision"].as_i64().context("Missing detached snippet revision")?;
            if base["state"] == "trashed" {
                base["state"] = json!("active");
                if deleted && source == destination && Self::same_edit(&base,&value) { continue; }
                let unchanged = remote_rows.get(id.as_str()).is_some_and(|(library,row)| *library == source && row["state"] == "trashed" && row["revision"] == revision && !Self::expired(row));
                if !unchanged || remotes[source.as_str()]["permissions"]["edit"] != true {
                    self.recover(source,Some(&id),&value,"The snippet changed while disconnected. Review it before restoring.")?;
                    continue;
                }
                self.queue(&Self::snippet_trash_operation(source,&id,revision,"restore"))?;
                *advances.entry(source.clone()).or_default() += 1;
                revision += 1;
                base["revision"] = json!(revision);
            }
            let edited = !Self::same_edit(&base,&value);
            if source != destination {
                let mut item = json!({"id":id,"base_revision":revision});
                if edited { item["value"] = value.clone(); }
                moves.insert(id.clone(),json!({"kind":"batch","library":source,"records":[base],"body":{"operation_id":Uuid::new_v4().to_string(),"action":"move","source_library":source,"destination_library":destination,"destination_audience":Self::audience(&self.library(destination)?),"items":[item]}}));
                additions.push((local["position"].as_i64(),id.clone(),destination,value));
                if let Some(trigger) = base["trigger"].as_str().filter(|trigger| !trigger.is_empty()) {
                    held_triggers.entry(source).or_default().entry(trigger.to_owned()).or_default().insert(0,id.clone());
                }
                *advances.entry(source.clone()).or_default() += 1;
                *advances.entry(destination.clone()).or_default() += 1;
            } else if edited || deleted {
                changes.entry(source).or_default().push(json!({"id":id,"base_revision":revision,"base":base,"value":edited.then_some(value)}));
            }
            // Sending null alone would put the old server content in Trash.
            if deleted && (edited || source != destination) {
                if source == destination && let Some(trigger) = local["trigger"].as_str().filter(|trigger| !trigger.is_empty()) {
                    // Replay the original owner first, regardless of how the IDs sort.
                    let owners = held_triggers.entry(destination).or_default().entry(trigger.to_owned()).or_default();
                    if base["trigger"] == trigger { owners.insert(0,id.clone()); }
                    else { owners.push(id.clone()); }
                }
                snippet_trash.insert(id.clone(),Self::snippet_trash_operation(destination,&id,revision+1,"trash"));
                *advances.entry(destination.clone()).or_default() += 1;
            }
        }
        // Both moves and creations append at the server, so replay them in one position order.
        for (id,(library,local)) in locals {
            if !purged.contains(id.as_str()) && let Some(value) = Self::sync_value(&local) {
                additions.push((local["position"].as_i64(),id,library,value));
            }
        }
        additions.sort_by(|a,b| (a.0,&a.1).cmp(&(b.0,&b.1)));
        for (_,id,library,value) in additions {
            if snippet_trash.contains_key(&id) && let Some(trigger) = value["trigger"].as_str().filter(|trigger| !trigger.is_empty()) {
                held_triggers.entry(library).or_default().entry(trigger.to_owned()).or_default().push(id.clone());
            }
            changes.entry(library).or_default().push(json!({"id":id,"base_revision":null,"base":null,"value":value}));
        }
        let mut queue_changes = |id: &String, changes: Vec<Value>| -> Result<()> {
            let base = &library_bases[id];
            let mut flush = |edits: &mut Vec<Value>| -> Result<()> {
                if edits.is_empty() { return Ok(()); }
                *advances.entry(id.clone()).or_default() += 1;
                self.queue(&json!({"kind":"edit","library":id,"body":{"operation_id":Uuid::new_v4().to_string(),"base_revision":base["revision"],"destination_audience":Self::audience(base),"changes":std::mem::take(edits)}}))
            };
            let mut edits = Vec::new();
            for change in changes {
                if let Some(op) = change["id"].as_str().and_then(|key| moves.remove(key)) {
                    flush(&mut edits)?;
                    self.queue(&op)?;
                } else { edits.push(change); }
            }
            flush(&mut edits)
        };
        // A move releases its source trigger. An edit saved just before Trash releases it
        // only after the Trash operation. Only visible appends constrain the final order.
        while !changes.is_empty() {
            let pending = changes.values().flatten().filter_map(|change| change["id"].as_str().map(str::to_owned)).collect::<std::collections::BTreeSet<_>>();
            let mut waiting = std::collections::BTreeMap::new();
            let mut progressed = false;
            for (id,rows) in changes {
                let mut defer_additions = false;
                let (later,now): (Vec<_>,Vec<_>) = rows.into_iter().partition(|change| {
                    let owner = change["value"]["trigger"].as_str().and_then(|trigger| held_triggers.get(id)?.get(trigger)?.iter().find(|owner| pending.contains(*owner)));
                    let blocked = owner.is_some_and(|owner| change["id"] != *owner);
                    if !change["base_revision"].is_null() || change["id"].as_str().is_some_and(|id| snippet_trash.contains_key(id)) { return blocked; }
                    defer_additions |= blocked;
                    defer_additions
                });
                if !later.is_empty() { waiting.insert(id,later); }
                if now.is_empty() { continue; }
                progressed = true;
                let after = now.iter().filter_map(|change| snippet_trash.remove(change["id"].as_str()?)).collect::<Vec<_>>();
                queue_changes(id,now)?;
                for op in after { self.queue(&op)?; }
            }
            ensure!(progressed, "Cannot replay conflicting offline moves in order. Review the disconnected libraries.");
            changes = waiting;
        }
        for mut op in trash {
            let count = advances.get(op["library"].as_str().unwrap()).copied().unwrap_or(0);
            let revision = op["body"]["target"]["revision"].as_i64().context("Missing Trash revision")?;
            op["body"]["target"]["revision"] = json!(revision + count);
            self.queue(&op)?;
        }
        self.remap_pending_snippets(last_seq, &replacements)?;
        self.set_meta("detached", &Value::Array(detached))?;
        self.set_meta("last_reconnect_backup", &json!(backup.path()))?;
        self.commit_snapshot(transaction, response, None)?;
        let _ = backup.keep();
        Ok(())
	}
    pub(crate) fn fingerprint(record: &Value) -> Result<String> {
        use sha2::{Digest, Sha256};
        let bytes = serde_json::to_vec(&(&record["trigger"], &record["title"], &record["content"]))?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }
    pub fn entries(records: &[Value]) -> Result<Vec<Match>> {
        records.iter().filter(|entry| entry["state"] == "active").map(|entry| {
            let content = &entry["content"];
            ensure!((content["version"] == 1 && matches!(content["type"].as_str(),Some("plain_text")|Some("code")|Some("template")))||(content["version"]==2&&content["type"]=="rich_text"), "Unsupported snippet content");
			Ok(Match { variables: serde_json::from_value(content.get("variables").cloned().unwrap_or_else(||json!({})))?, trigger: entry["trigger"].as_str().unwrap_or_default().into(), replace: if content["type"]=="rich_text"{content["markdown"].as_str().context("Missing rich text")?}else{content["text"].as_str().context("Missing text")?}.into(), title: entry["title"].as_str().unwrap_or_default().into(), kind: content["type"].as_str().unwrap().into(), language: content["language"].as_str().unwrap_or("plain_text").into() })
        }).collect()
    }
    pub fn snapshot(&self) -> Result<Snapshot> {
        let transaction = self.connection.unchecked_transaction()?;
        let snapshot = self.validated_snapshot()?;
        transaction.commit()?;
        Ok(snapshot)
    }
    fn validated_snapshot(&self) -> Result<Snapshot> {
        let personal = self.personal_state()?;
        let mut libraries = Vec::new();
        let mut total = 0;
        for library in self.libraries()?.into_iter().filter(|library| library["state"] == "active") {
            let id = library["_id"].as_str().context("Missing library ID")?;
            let records = self.records_with_personal(id, library["shared"] == true && self.synced(id)?, &personal)?;
            let canonical = Self::entries(&records)?;
            Bridge::snapshot(&canonical, true)?;
            let size = serde_json::to_vec(&canonical)?.len();
            ensure!(size <= 1048576, SnapshotLimit("Library exceeds 1 MiB"));
            total += size;
            libraries.push((id.to_owned(), records, canonical));
        }
        ensure!(libraries.len() <= 256 && total <= 8 * 1048576, SnapshotLimit("Active library limits exceeded"));
        let collisions = Self::collisions(libraries.iter().flat_map(|(_, records, _)| records));
        let mut entries = Vec::new();
        for (_, records, canonical) in &mut libraries {
            for (mut entry, record) in canonical.drain(..).zip(records.iter().filter(|record| record["state"] == "active")) {
                let trigger = record["effective_trigger"].as_str().unwrap_or("");
                entry.trigger = if collisions.contains(trigger) { String::new() } else { trigger.to_owned() };
                entries.push(entry);
            }
        }
        let mut snapshot = Bridge::snapshot(&entries, true)?;
        for (library, records, _) in libraries {
            for record in records.iter().filter(|record| record["state"] == "active" && !collisions.contains(record["effective_trigger"].as_str().unwrap_or(""))) {
                for asset in record["content"]["assets"].as_array().into_iter().flatten() {
                    let exists: bool = self.connection.query_row("SELECT EXISTS(SELECT 1 FROM assets WHERE id=?1)", [asset.as_str().unwrap_or("")], |row| row.get(0))?;
                    ensure!(exists, MissingSnapshotImage);
                }
                snapshot.identify(record["effective_trigger"].as_str().unwrap_or_default(), typerelay_core::Identity {
                    id: record["id"].as_str().context("Missing ID")?.into(), library: library.clone(), revision: record["revision"].as_i64().context("Missing revision")?, fingerprint: Self::fingerprint(record)?,
                });
            }
        }
        Ok(snapshot)
    }
    fn validate_new_abbreviations<'a>(&self, entries: impl IntoIterator<Item = (&'a str, &'a str)>) -> Result<()> {
        let mut candidates = std::collections::BTreeMap::new();
        for (trigger, id) in entries.into_iter().filter(|(trigger, _)| !trigger.is_empty()) { ensure!(candidates.insert(trigger, id).is_none(), "Duplicate trigger"); }
        if candidates.is_empty() { return Ok(()); }
        for library in self.libraries()?.iter().filter(|row| row["state"] == "active") {
            for record in self.records(library["_id"].as_str().unwrap())?.iter().filter(|record| record["state"] == "active") {
                if let Some(id) = candidates.get(record["trigger"].as_str().unwrap_or_default()) { ensure!(record["id"] == *id, "Duplicate trigger"); }
            }
        }
        Ok(())
    }
    pub(crate) fn personal_state(&self) -> Result<std::collections::BTreeMap<String,Value>> {
        let mut values=std::collections::BTreeMap::new();
        for row in self.meta("personal_abbreviations")?.and_then(|value|value.as_array().cloned()).unwrap_or_default() { if let Some(id)=row["snippet"].as_str() { values.insert(id.to_owned(),row); } }
        let mut pending = self.connection.prepare("SELECT operation FROM outbox WHERE json_valid(operation) AND json_extract(operation,'$.kind')='personal' ORDER BY seq")?;
        for operation in pending.query_map([], |row| row.get::<_,String>(0))? {
            let operation: Value = serde_json::from_str(&operation?)?;
            let id = operation["snippet"].as_str().context("Missing personal snippet")?;
            let row = values.entry(id.into()).or_insert_with(||json!({"snippet":id,"revision":0,"conflicts":[]}));
            row["trigger"] = operation["body"]["trigger"].clone();
            row["pending"] = json!(true);
        }
        let mut statement=self.connection.prepare("SELECT key,value FROM meta WHERE key LIKE 'personal_rejected:%'")?;
        for value in statement.query_map([],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))? { let (key,text)=value?; let rejected:Value=serde_json::from_str(&text)?; if !rejected.is_null() { let id=key.trim_start_matches("personal_rejected:"); values.entry(id.into()).or_insert_with(||json!({"snippet":id,"trigger":null,"revision":0,"conflicts":[]}))["rejected"]=rejected; } }
        Ok(values)
    }
    pub fn personal(&self, id: &str) -> Result<Value> {
        Ok(self.personal_state()?.remove(id).unwrap_or(json!({"snippet":id,"trigger":null,"revision":0,"conflicts":[]})))
    }
    pub fn personal_edit(&self, library: &str, id: &str, trigger: Option<&str>, base_revision: i64, conflict: Option<&str>) -> Result<()> {
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        self.editable(library)?;
        let info = self.library(library)?;
        ensure!(info["shared"]==true && info["state"]=="active" && self.synced(library)?, "An active shared library is required");
        ensure!(self.meta("personal_capability")?==Some(json!(1)), "Sync with an updated server first");
        let record = self.records(library)?.into_iter().find(|row|row["id"]==id && row["state"]=="active").context("Snippet no longer exists")?;
        let trigger = trigger.map(|value|value.trim_start_matches([',',';'])).filter(|value|!value.is_empty());
        ensure!(trigger.is_none_or(|value|value.len()<=63 && value.bytes().all(|byte|byte.is_ascii_lowercase()||byte.is_ascii_digit()||byte==b'-')), "Use 1–63 lowercase letters, numbers or hyphens");
        let personal = self.personal(id)?;
        ensure!(personal["revision"].as_i64().unwrap_or(0)==base_revision, "Personal abbreviation changed; reopen it");
        ensure!(personal["pending"]!=true, "This abbreviation is waiting to sync");
        let effective = trigger.or(record["trigger"].as_str()).unwrap_or("");
        for other in self.libraries()?.iter().filter(|row|row["state"]=="active") { for row in self.effective_records(other["_id"].as_str().unwrap())? { ensure!(effective.is_empty() || row["state"]!="active" || row["id"]==id || row["effective_trigger"]!=effective, "Duplicate personal abbreviation"); } }
        self.queue(&json!({"kind":"personal","library":library,"snippet":id,"body":{"operation_id":Uuid::new_v4().to_string(),"trigger":trigger,"base_revision":base_revision,"conflict":conflict}}))?;
        self.set_meta(&format!("personal_rejected:{id}"), &Value::Null)?;
        transaction.commit()?;
        Ok(())
    }
    pub fn effective_records(&self, library: &str) -> Result<Vec<Value>> {
        let info = self.library(library)?;
        let personal = if info["shared"] == true { self.personal_state()? } else { Default::default() };
        self.records_with_personal(library, info["shared"] == true && self.synced(library)?, &personal)
    }
    fn records_with_personal(&self, library: &str, shared: bool, overrides: &std::collections::BTreeMap<String, Value>) -> Result<Vec<Value>> {
        let mut records = self.records(library)?;
        for record in &mut records { Self::apply_personal(record, shared, overrides); }
        Ok(records)
    }
    pub(crate) fn apply_personal(record: &mut Value, shared: bool, overrides: &std::collections::BTreeMap<String,Value>) {
        let personal = if shared { overrides.get(record["id"].as_str().unwrap_or("")).cloned() } else { None };
        let personal = personal.unwrap_or_else(||json!({"trigger":null,"revision":0,"conflicts":[]}));
        record["effective_trigger"] = personal.get("trigger").filter(|value| !value.is_null()).unwrap_or(&record["trigger"]).clone();
        record["personal"] = personal;
    }
    fn collisions<'a>(records: impl IntoIterator<Item=&'a Value>) -> std::collections::BTreeSet<String> {
        let mut counts = std::collections::BTreeMap::new();
        for record in records.into_iter().filter(|record| record["state"] == "active") {
            if let Some(trigger) = record["effective_trigger"].as_str().filter(|value| !value.is_empty()) { *counts.entry(trigger.to_owned()).or_insert(0) += 1; }
        }
        counts.into_iter().filter(|(_, count)| *count > 1).map(|(trigger, _)| trigger).collect()
    }
    /// Read metadata and effective records together inside the caller's snapshot transaction.
    pub fn editor_libraries(&self) -> Result<Vec<(Value, Vec<Value>)>> {
        let personal = self.personal_state()?;
        let mut libraries = Vec::new();
        let mut statement = self.connection.prepare("SELECT data,name,version,synced FROM libraries WHERE json_extract(data,'$.state')='active' ORDER BY name,id")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let mut library: Value = serde_json::from_str(&row.get::<_,String>(0)?)?;
            let id = library["_id"].as_str().context("Missing library ID")?;
            let synced = row.get::<_,bool>(3)?;
            let mut records = self.records_with_personal(id, synced && library["shared"] == true, &personal)?;
            records.retain(|record| record["state"] == "active");
            library["name"] = json!(row.get::<_,String>(1)?);
            library["editor_revision"] = json!(row.get::<_,i64>(2)?);
            library["synced"] = json!(synced);
            libraries.push((library, records));
        }
        // All active libraries participate in collision detection, even when omitted from the editor.
        let collisions = Self::collisions(libraries.iter().flat_map(|(_, records)| records));
        libraries.retain(|(library, _)| library["permissions"]["read"] == true);
        for (_, records) in &mut libraries {
            Self::entries(records)?;
            for record in records {
                record["abbreviation_collision"] = json!(collisions.contains(record["effective_trigger"].as_str().unwrap_or("")));
            }
        }
        Ok(libraries)
    }
    pub fn names(&self) -> Result<Vec<String>> {
        let mut statement = self.connection.prepare("SELECT name FROM libraries WHERE json_extract(data,'$.state')='active' ORDER BY name")?;
        Ok(statement.query_map([], |row| row.get(0))?.collect::<std::result::Result<_, _>>()?)
    }
    pub fn editor_id(&self, id: &str) -> Result<OpenFile> {
        let (id, name, revision, data): (String, String, i64, String) = self.connection.query_row("SELECT id,name,version,data FROM libraries WHERE id=?1 AND json_extract(data,'$.state')='active'", [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
        self.open_file(id, name, revision, &data)
    }
    pub fn editor(&self, name: &str) -> Result<OpenFile> {
        let (id, revision, data): (String, i64, String) = self.connection.query_row("SELECT id,version,data FROM libraries WHERE name=?1 AND json_extract(data,'$.state')='active'", [name], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        self.open_file(id, name.into(), revision, &data)
    }
    fn open_file(&self, id: String, name: String, revision: i64, data: &str) -> Result<OpenFile> {
        let audience = Some(Self::audience(&serde_json::from_str(data)?).to_owned());
        let records = self.records(&id)?;
        let entries = Self::entries(&records)?;
        let ids = records.iter().filter(|entry| entry["state"] == "active").map(|entry| entry["id"].as_str().unwrap().to_owned()).collect();
        let revisions = records.iter().filter(|entry| entry["state"] == "active").map(|entry| entry["revision"].as_i64().unwrap_or(0)).collect();
        Ok(OpenFile { name, entries, id, revision, ids, revisions, audience })
    }
    fn name(value: &str) -> Result<String> { let name = value.trim(); ensure!(!name.is_empty() && name.len() <= 100 && !name.contains(['/', '\\', '\n', '\r']), "Use a library name without directories"); Ok(name.into()) }
    pub fn create(&self, name: &str) -> Result<OpenFile> {
        let name = Self::name(name)?;
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        let id = Uuid::new_v4().to_string();
        self.put_library(&json!({"_id":id,"name":name,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true}}), &name, false)?;
        self.validated_snapshot()?;
        transaction.commit()?;
        self.editor(&name)
    }
    pub fn pending_merges(&self) -> Result<std::collections::BTreeSet<String>> {
        let mut statement = self.connection.prepare("SELECT json_extract(operation,'$.source') FROM outbox WHERE json_valid(operation) AND json_extract(operation,'$.kind') IN ('merge_local','merge_synced')")?;
        Ok(statement.query_map([], |row| row.get::<_,Option<String>>(0))?.collect::<rusqlite::Result<Vec<_>>>()?.into_iter().flatten().collect())
    }
    pub fn pending_merge(&self, id: &str) -> Result<bool> {
        Ok(self.connection.query_row("SELECT EXISTS(SELECT 1 FROM outbox WHERE json_valid(operation) AND json_extract(operation,'$.kind') IN ('merge_local','merge_synced') AND json_extract(operation,'$.source')=?1)", [id], |row| row.get(0))?)
    }
    pub fn editable(&self, id: &str) -> Result<()> { ensure!(!self.pending_merge(id)?,"Library merge is pending");ensure!(self.library(id)?["permissions"]["edit"] == true, "Library is read-only"); Ok(()) }
    pub fn queue(&self, operation: &Value) -> Result<()> { self.connection.execute("INSERT INTO outbox(operation) VALUES(?1)", [operation.to_string()])?; Ok(()) }
    pub fn pending(&self) -> Result<Vec<(i64, Value)>> {
        let mut statement = self.connection.prepare("SELECT seq,operation FROM outbox ORDER BY seq")?;
        statement.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))?.map(|row| { let (seq, text) = row?; Ok((seq, serde_json::from_str(&text)?)) }).collect()
    }
    pub fn next_pending(&self) -> Result<Option<(i64, Value)>> {
        self.next_pending_after(0)
    }
    pub(crate) fn next_pending_after(&self, previous: i64) -> Result<Option<(i64, Value)>> {
        let Some((seq, text)) = self.connection.query_row("SELECT seq,operation FROM outbox WHERE seq>?1 ORDER BY seq LIMIT 1", [previous], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))).optional()? else { return Ok(None); };
        Ok(Some((seq, serde_json::from_str(&text)?)))
    }
    pub fn latest_pending_seq(&self) -> Result<i64> {
        Ok(self.connection.query_row("SELECT COALESCE(MAX(seq),0) FROM outbox", [], |row| row.get(0))?)
    }
    pub fn has_pending(&self) -> Result<bool> {
        Ok(self.connection.query_row("SELECT EXISTS(SELECT 1 FROM outbox)", [], |row| row.get(0))?)
    }
    pub fn pending_count(&self) -> Result<i64> {
        Ok(self.connection.query_row("SELECT COUNT(*) FROM outbox", [], |row| row.get(0))?)
    }
    pub(crate) fn new_asset_sources<'a>(local: &'a Value, remote: &Value) -> Vec<&'a str> {
        let existing = remote.as_array().map(Vec::as_slice).unwrap_or_default();
        let capacity = 10usize.saturating_sub(existing.len());
        let mut sources = Vec::new();
        for source in local.as_array().into_iter().flatten().filter_map(Value::as_str) {
            if sources.len() == capacity { break; }
            if sources.contains(&source) || existing.iter().any(|value| value.as_str() == Some(source)) { continue; }
            let Some((scheme, _)) = source.split_once("://") else { continue };
            if (scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")) && source.encode_utf16().count() <= 2048 && url::Url::parse(source).is_ok() {
                sources.push(source);
            }
        }
        sources
    }
	pub fn put_asset(&self,metadata:&Value,data:&[u8],uploaded:bool)->Result<()> {let id=metadata["id"].as_str().context("Missing asset ID")?;ensure!(id.len()==64&&id.bytes().all(|byte|byte.is_ascii_hexdigit()),"Invalid asset ID");ensure!(data.len()<=2*1048576,"Asset exceeds 2 MiB");self.connection.execute("INSERT INTO assets(id,mime_type,size,width,height,animated,source_urls,data,uploaded,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(id) DO UPDATE SET mime_type=excluded.mime_type,size=excluded.size,width=excluded.width,height=excluded.height,animated=excluded.animated,source_urls=(SELECT json_group_array(value) FROM (SELECT value FROM json_each(assets.source_urls) WHERE type='text' UNION ALL SELECT DISTINCT value FROM json_each(excluded.source_urls) WHERE type='text' AND value NOT IN (SELECT value FROM json_each(assets.source_urls) WHERE type='text'))),data=excluded.data,uploaded=MAX(assets.uploaded,excluded.uploaded)",params![id,metadata["mime_type"].as_str().context("Missing asset MIME")?,data.len() as i64,metadata["width"].as_i64().unwrap_or(0),metadata["height"].as_i64().unwrap_or(0),metadata["animated"].as_bool().unwrap_or(false),metadata["source_urls"].to_string(),data,uploaded,Utc::now().timestamp()])?;Ok(())}
	pub fn asset(&self,id:&str)->Result<Option<(Value,Vec<u8>)>> {self.connection.query_row("SELECT mime_type,size,width,height,animated,source_urls,data,uploaded FROM assets WHERE id=?1",[id],|row|{let sources:String=row.get(5)?;Ok((json!({"id":id,"mime_type":row.get::<_,String>(0)?,"size":row.get::<_,i64>(1)?,"width":row.get::<_,i64>(2)?,"height":row.get::<_,i64>(3)?,"animated":row.get::<_,bool>(4)?,"source_urls":serde_json::from_str::<Value>(&sources).unwrap_or(json!([])),"uploaded":row.get::<_,bool>(7)?}),row.get(6)?))}).optional().map_err(Into::into)}
	pub fn pending_asset_ids(&self, seq: i64)->Result<Vec<String>> {let mut statement=self.connection.prepare("SELECT DISTINCT asset.value FROM outbox, json_tree(outbox.operation, '$.body') content, json_each(content.value, '$.assets') asset WHERE outbox.seq=?1 AND content.key='content' AND content.type='object' ORDER BY asset.value")?;Ok(statement.query_map([seq],|row|row.get(0))?.collect::<std::result::Result<Vec<_>,_>>()?)}
    pub fn edit(&self, file: &OpenFile, index: Option<usize>, entry: Option<Match>) -> Result<OpenFile> {
        let transaction = if self.connection.is_autocommit() { Some(rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?) } else { None };
        self.editable(&file.id)?;
        let info = self.library(&file.id)?;
        ensure!(info["state"] == "active", "Library is unavailable; draft kept");
        let current = self.editor_id(&file.id)?;
        if let Some(index) = index { self.check_target(file, index)?; }
        if let Some(index) = index { ensure!(index < file.ids.len(), "Snippet no longer exists"); }
        let mut library = self.library(&file.id)?;
        let id = index.map(|index| file.ids[index].clone()).unwrap_or_else(|| Uuid::new_v4().to_string());
        let records = self.records(&file.id)?;
        let old = records.iter().find(|record| record["id"] == id).cloned();
        if let Some(entry) = &entry && old.as_ref().is_none_or(|old| old["trigger"] != entry.trigger) { self.validate_new_abbreviations([(entry.trigger.as_str(), id.as_str())])?; }
        if let Some(entry) = &entry && entry.kind == "rich_text" { Bridge::validate(std::slice::from_ref(entry))?; }
        let base = old.as_ref().and_then(|record| record["revision"].as_i64());
        let value = entry.as_ref().map(|entry| entry.value());
        if let (Some(old), Some(value)) = (&old, &value) && Self::same_edit(old, value) { return Ok(current); }
        let mut record = old.clone().unwrap_or(json!({"id":id,"position":records.iter().filter_map(|entry|entry["position"].as_i64()).max().unwrap_or(-1)+1}));
        record["revision"] = json!(base.unwrap_or(0) + 1);
        if let Some(value) = &value { record["trigger"] = value["trigger"].clone(); record["content"] = value["content"].clone(); record["title"] = value["title"].clone(); record["state"] = json!("active"); }
        else { Self::mark_trash(&mut record, !self.synced(&file.id)?); }
        self.put_record(&file.id, &record)?;
        if self.synced(&file.id)? {
            self.queue(&json!({"kind":"edit","library":file.id,"body":{"operation_id":Uuid::new_v4().to_string(),"base_revision":library["revision"],"destination_audience":Self::audience(&library),"changes":[{"id":id,"base_revision":base,"base":old,"value":value}]}}))?;
        }
        library["revision"] = json!(library["revision"].as_i64().unwrap_or(1) + 1);
        self.put_library(&library, &current.name, self.synced(&file.id)?)?;
        // Existing downloaded collisions stay paused instead of blocking unrelated edits.
        self.validated_snapshot()?;
        if let Some(transaction) = transaction { transaction.commit()?; }
        self.editor_id(&current.id)
    }
    pub fn destinations(&self, source: &str) -> Result<Vec<Value>> {
        let synced = self.synced(source)?;
        Ok(self.libraries()?.into_iter().filter(|library| library["_id"] != source && library["state"] == "active" && library["permissions"]["edit"] == true && self.synced(library["_id"].as_str().unwrap()).ok() == Some(synced)).collect())
    }
    pub fn batch_items(&self, file: &OpenFile, ids: &[String]) -> Result<Vec<Value>> {
        let current = self.editor_id(&file.id)?;
        ensure!(current.revision == file.revision, "Library changed; review your selection");
        let indices: std::collections::HashMap<_, _> = file.ids.iter().enumerate().map(|(index, id)| (id, index)).collect();
        ids.iter().map(|id| {
            let &index = indices.get(id).context("Selection changed")?;
            let entry = file.entries.get(index).context("Selection changed")?;
            ensure!(current.ids.get(index) == Some(id) && current.entries.get(index) == Some(entry) && current.revisions.get(index) == file.revisions.get(index), "Selected snippet changed; review it again");
            Ok(json!({"id":id,"base_revision":current.revisions[index],"reviewed":entry}))
        }).collect()
    }
    pub fn batch(&self, source: &str, destination: Option<&str>, items: &[Value]) -> Result<()> {
        let destination = destination.map(|id| self.library(id)).transpose()?;
        self.batch_reviewed(source, destination.as_ref(), items)
    }
    pub fn batch_reviewed(&self, source: &str, destination: Option<&Value>, items: &[Value]) -> Result<()> {
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        let id = destination.map(|row| row["_id"].as_str().context("Missing destination")).transpose()?;
        if let (Some(id), Some(row)) = (id, destination) { self.check_audience(id, Self::audience(row))?; }
        self.batch_inner(source, id, items, true)?;
        self.validated_snapshot()?;
        transaction.commit()?;
        Ok(())
    }
	pub fn merge_destinations(&self,source:&str)->Result<Vec<Value>>{let library=self.library(source)?;ensure!(library["state"]=="active","Source library is unavailable");ensure!(library["permissions"]["manage"]==true,"Manage permission required to merge this library");let merging=self.pending_merges()?;ensure!(!merging.contains(source),"Library merge is pending");let synced=self.synced(source)?;let rows=self.libraries()?.into_iter().filter(|destination|{let id=destination["_id"].as_str().unwrap_or("");id!=source&&destination["state"]=="active"&&destination["permissions"]["edit"]==true&&!merging.contains(id)&&!(synced&&!self.synced(id).unwrap_or(false))}).collect();Ok(rows)}
    pub fn merge_version(&self, id: &str) -> Result<String> {
        // Enrolling a library can change its sync status without changing its editor version.
        Ok(self.connection.query_row("SELECT version||':'||synced FROM libraries WHERE id=?1", [id], |row| row.get(0))?)
    }
    pub fn merge(&self, source: &str, destination: &str) -> Result<bool> {
        self.merge_reviewed(source, destination, &self.merge_version(source)?, &self.merge_version(destination)?)
    }
    pub fn merge_reviewed(&self, source: &str, destination: &str, source_version: &str, destination_version: &str) -> Result<bool> {
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        ensure!(source != destination,"Choose another library");
        ensure!(self.merge_version(source)? == source_version && self.merge_version(destination)? == destination_version,"Library changed. Reopen the merge and review both libraries.");
        let mut source_library=self.library(source)?;let destination_library=self.library(destination)?;ensure!(source_library["state"]=="active"&&destination_library["state"]=="active","Library is unavailable");ensure!(source_library["permissions"]["manage"]==true,"Manage permission required to merge this library");ensure!(destination_library["permissions"]["edit"]==true,"Destination library is read-only");ensure!(!self.pending_merge(source)?&&!self.pending_merge(destination)?,"A library merge is already pending");let records:Vec<Value>=self.records(source)?.into_iter().filter(|record|record["state"]=="active").collect();ensure!(!records.is_empty(),"Source library has no active snippets");ensure!(records.len()<=10000,"Library merge exceeds 10,000 snippets");let source_synced=self.synced(source)?;let destination_synced=self.synced(destination)?;ensure!(!source_synced||destination_synced,"Upload the destination before merging a synced library into it");let queued=source_synced||destination_synced;
        if queued {
            // Queued moves do not update the destination until sync. Check the future library now.
            let triggers: std::collections::BTreeSet<_> = records.iter().filter_map(|row|row["trigger"].as_str()).filter(|trigger|!trigger.is_empty()).collect();
            ensure!(!self.records(destination)?.iter().any(|row| row["state"] == "active" && row["trigger"].as_str().is_some_and(|trigger|triggers.contains(trigger))), "Duplicate trigger");
        }
        if !queued{let items=records.iter().map(|record|json!({"id":record["id"],"base_revision":record["revision"]})).collect::<Vec<_>>();self.batch_inner(source,Some(destination),&items,false)?;source_library=self.library(source)?;Self::mark_trash(&mut source_library,true);source_library["revision"]=json!(source_library["revision"].as_i64().unwrap_or(0)+1);self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1",params![source,source_library.to_string()])?;}else if !source_synced{let changes=records.iter().map(|record|json!({"id":record["id"],"base_revision":Value::Null,"base":Value::Null,"value":Self::sync_value(record)})).collect::<Vec<_>>();self.queue(&json!({"kind":"merge_local","library":destination,"source":source,"records":records,"body":{"operation_id":Uuid::new_v4().to_string(),"base_revision":destination_library["revision"],"destination_audience":Self::audience(&destination_library),"changes":changes}}))?;}else{let items=records.iter().map(|record|json!({"id":record["id"],"base_revision":record["revision"]})).collect::<Vec<_>>();self.queue(&json!({"kind":"merge_synced","library":source,"source":source,"destination":destination,"records":records,"move_body":{"operation_id":Uuid::new_v4().to_string(),"action":"move","source_library":source,"destination_library":destination,"destination_audience":Self::audience(&destination_library),"items":items},"trash_operation_id":Uuid::new_v4().to_string()}))?;}self.write_last_failure("", &[])?;self.validated_snapshot()?;transaction.commit()?;Ok(queued)}
    fn check_target(&self, file: &OpenFile, index: usize) -> Result<Value> {
        let id = file.ids.get(index).context("Snippet no longer exists")?;
        let record = self.records(&file.id)?.into_iter().find(|row|row["id"]==*id && row["state"]=="active").context("Snippet moved or removed; review the draft or save as new")?;
        ensure!(record["revision"].as_i64()==file.revisions.get(index).copied() && Self::entries(std::slice::from_ref(&record))?.first()==file.entries.get(index), "Snippet changed; review the current version or save the draft as new");
        Ok(record)
    }
    pub fn edit_move(&self, file: &OpenFile, index: usize, entry: Match, destination: &str) -> Result<OpenFile> {
        let transaction = if self.connection.is_autocommit() { Some(rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?) } else { None };
        let record = self.check_target(file, index)?;
        let mut items = vec![json!({"id":record["id"],"base_revision":record["revision"]})];
        items[0]["value"] = entry.value();
        self.batch_inner(&file.id, Some(destination), &items, true)?;
        self.validated_snapshot()?;
        if let Some(transaction) = transaction { transaction.commit()?; }
        self.editor_id(&file.id)
    }
    fn batch_inner(&self, source: &str, destination: Option<&str>, items: &[Value], enqueue: bool) -> Result<()> {
        ensure!(!items.is_empty() && items.len() <= 10000, "Select snippets first");
        let mut source_library = self.library(source)?;
        ensure!(source_library["state"] == "active", "Source library is unavailable");
        self.editable(source)?;
        let synced = self.synced(source)?;
        let mut destination_library = if let Some(id) = destination {
            ensure!(id != source, "Choose another library");
            let library = self.library(id)?;
            ensure!(library["state"] == "active", "Destination library is unavailable");
            self.editable(id)?;
            ensure!(self.synced(id)? == synced, "Move only between libraries with the same sync status");
            Some(library)
        } else { None };
        let records = self.records(source)?;
        let by_id: std::collections::HashMap<_, _> = items.iter().filter_map(|item|item["id"].as_str().map(|id|(id,item))).collect();
        ensure!(by_id.len() == items.len(), "Invalid or repeated selection");
        let selected: Vec<_> = records.iter().filter(|record|record["state"] == "active" && record["id"].as_str().is_some_and(|id|by_id.contains_key(id))).collect();
        ensure!(selected.len() == items.len(), "Selection changed; review it again");
        for &record in &selected {
            let item = by_id[record["id"].as_str().unwrap()];
            ensure!(item["base_revision"] == record["revision"], "Selected snippet changed; review it again");
            if let Some(reviewed) = item.get("reviewed") {
                let entry = Self::entries(std::slice::from_ref(record))?.pop().context("Selection changed")?;
                ensure!(serde_json::to_value(entry)? == *reviewed, "Selected snippet changed; review it again");
            }
            ensure!(item.get("value").is_none() || (items.len() == 1 && destination.is_some()), "Edits require a single-snippet move");
        }
        let mut position = if let Some(id) = destination { self.records(id)?.iter().filter_map(|record|record["position"].as_i64()).max().unwrap_or(-1)+1 } else { 0 };
        for &record in &selected {
            let mut next = record.clone();
            next["revision"] = json!(record["revision"].as_i64().context("Missing revision")? + 1);
            if let Some(id) = destination {
                next["library"] = json!(id); next["position"] = json!(position); position += 1;
                if let Some(value) = by_id[record["id"].as_str().unwrap()].get("value") {
                    if value["trigger"] != record["trigger"] {
                        self.validate_new_abbreviations([(value["trigger"].as_str().unwrap_or_default(),record["id"].as_str().unwrap())])?;
                    }
                    next["trigger"] = value["trigger"].clone();
                    next["content"] = value["content"].clone(); next["title"] = value["title"].clone();
                    if next["content"]["type"] == "rich_text" { Bridge::validate(&Self::entries(std::slice::from_ref(&next))?)?; }
                }
                self.put_record(id, &next)?;
            } else {
                Self::mark_trash(&mut next, !synced);
                self.put_record(source, &next)?;
            }
        }
        source_library["revision"] = json!(source_library["revision"].as_i64().unwrap_or(0) + 1);
        self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1", params![source,source_library.to_string()])?;
        if let Some(library) = &mut destination_library {
            library["revision"] = json!(library["revision"].as_i64().unwrap_or(0)+1);
            self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1", params![destination,library.to_string()])?;
        }
        if enqueue && synced {
            let mut body = json!({"operation_id":Uuid::new_v4().to_string(),"action":if destination.is_some() {"move"} else {"trash"},"source_library":source,"destination_library":destination,"items":items});
            // The reviewed entry is a local precondition, never part of the wire format.
            for item in body["items"].as_array_mut().unwrap() { item.as_object_mut().unwrap().remove("reviewed"); }
            if let Some(library) = destination_library { body["destination_audience"] = json!(Self::audience(&library)); }
            self.queue(&json!({"kind":"batch","library":source,"records":selected,"body":body}))?;
        }
        Ok(())
    }
    fn snippet_trash_operation(library: &str, id: &str, revision: i64, action: &str) -> Value {
        json!({"kind":"trash","library":library,"body":{"operation_id":Uuid::new_v4().to_string(),"action":action,"target":{"type":"snippet","id":id,"library":library,"revision":revision}}})
    }
    fn mark_trash(record: &mut Value, local: bool) {
        record["state"] = json!("trashed");
        record["trashed_by"] = json!("local");
        record["trashed_at"] = json!(Utc::now().to_rfc3339());
        record["expires_at"] = if local { json!((Utc::now() + Duration::days(30)).to_rfc3339()) } else { Value::Null };
    }
    fn expired(record: &Value) -> bool { record["expires_at"].as_str().and_then(|date| DateTime::parse_from_rfc3339(date).ok()).is_some_and(|date| date <= Utc::now()) }
    pub fn trash(&self) -> Result<Vec<Value>> {
        let mut result = Vec::new();
        for library in self.libraries()? {
            let id = library["_id"].as_str().unwrap();
            if library["state"] == "purged" { continue; }
            let can_manage = library["permissions"]["manage"] == true;
            if library["state"] == "trashed" {
                if !Self::expired(&library) && can_manage { result.push(json!({"type":"library","id":id,"library":id,"name":library["name"],"revision":library["revision"],"can_restore":true,"can_purge":can_manage,"expires_at":library["expires_at"]})); }
                continue;
            }
            if library["state"] != "active" || library["permissions"]["edit"] != true { continue; }
            for record in self.records(id)? {
                if record["state"] == "trashed" && !Self::expired(&record) { result.push(json!({"type":"snippet","id":record["id"],"library":id,"name":record["title"].as_str().filter(|v|!v.is_empty()).or(record["trigger"].as_str()).unwrap_or("Untitled snippet"),"library_name":library["name"],"revision":record["revision"],"can_restore":true,"can_purge":can_manage,"expires_at":record["expires_at"]})); }
            }
        }
        Ok(result)
    }
    // A create may have committed while its draft still has only the original operation ID.
    fn mobile_draft_snippets(&self, editing: &Value) -> Result<[Option<String>; 3]> {
        let saved = editing["operation_id"].as_str().map(|id| self.meta(&format!("mobile-save-{id}"))).transpose()?.flatten();
        Ok([editing["id"].as_str().map(str::to_owned), editing["source_id"].as_str().map(str::to_owned), saved.and_then(|receipt| receipt["result"]["id"].as_str().map(str::to_owned))])
    }
    pub fn mobile_draft_purged(&self, editing: &Value) -> Result<bool> {
        if !editing.is_object() { return Ok(false); }
        let [id, source, saved] = self.mobile_draft_snippets(editing)?;
        Ok(self.connection.query_row("SELECT EXISTS(SELECT 1 FROM libraries WHERE id IN (?1,?2) AND json_extract(data,'$.state')='purged')
            OR EXISTS(SELECT 1 FROM snippets WHERE id IN (?3,?4,?5) AND json_extract(data,'$.state')='purged')",
            params![editing["library"].as_str(), editing["source_library"].as_str(), id, source, saved], |row| row.get(0))?)
    }
    fn scrub(&self, library: &str, snippet: Option<&str>) -> Result<()> {
        self.link_legacy_merge_drafts()?;
        self.connection.execute("DELETE FROM tui_drafts WHERE (?2 IS NOT NULL AND (json_extract(data,'$.file.ids[0]')=?2 OR json_extract(data,'$.origin_snippet')=?2)) OR (?2 IS NULL AND (json_extract(data,'$.file.id')=?1 OR json_extract(data,'$.origin_library')=?1 OR json_extract(data,'$.file.ids[0]') IN (SELECT id FROM snippets WHERE library=?1) OR json_extract(data,'$.origin_snippet') IN (SELECT id FROM snippets WHERE library=?1)))", params![library,snippet])?;
        let records = match snippet {
            Some(id) => self.record(library, id)?.into_iter().collect(),
            None => self.records(library)?,
        };
        let purged_ids:std::collections::BTreeSet<String>=records.iter().filter_map(|record|record["id"].as_str().map(str::to_owned)).collect();
        if let Some(draft) = self.meta("mobile_draft")? {
            let editing = &draft["editing"];
            let whole = snippet.is_none() && (editing["library"] == library || editing["source_library"] == library);
            if whole || self.mobile_draft_snippets(editing)?.iter().flatten().any(|id| snippet.map_or_else(|| purged_ids.contains(id), |target| id == target)) {
                self.connection.execute("DELETE FROM meta WHERE key='mobile_draft'", [])?;
            }
        }
        for mut record in records {
            let id=record["id"].as_str().unwrap_or("");
            let mut personal=self.meta("personal_abbreviations")?.unwrap_or(json!([]));
            if let Some(rows)=personal.as_array_mut() { rows.retain(|row|row["snippet"]!=id); }
            self.set_meta("personal_abbreviations", &personal)?;
            self.connection.execute("DELETE FROM meta WHERE key=?1", [format!("personal_rejected:{id}")])?;
            self.connection.execute("DELETE FROM outbox WHERE json_valid(operation) AND json_extract(operation,'$.kind')='personal' AND json_extract(operation,'$.snippet')=?1", [id])?;
            record = json!({"id":record["id"],"state":"purged","revision":record["revision"].as_i64().unwrap_or(0)+1});
            self.put_record(library, &record)?;
        }
        self.connection.execute("DELETE FROM base_snippets WHERE (?2 IS NULL AND (library=?1 OR id IN (SELECT id FROM snippets WHERE library=?1))) OR id=?2", params![library,snippet])?;
        if snippet.is_none() {
            self.connection.execute("DELETE FROM base_libraries WHERE id=?1", [library])?;
            self.connection.execute("DELETE FROM library_asset_sources WHERE library=?1", [library])?;
        }
        self.connection.execute("DELETE FROM recovery WHERE (?2 IS NULL AND (library=?1 OR snippet IN (SELECT id FROM snippets WHERE library=?1))) OR snippet=?2", params![library, snippet])?;
        let mut conflicts = self.meta("conflicts")?.unwrap_or(json!([]));
        if let Some(rows) = conflicts.as_array_mut() { rows.retain(|row| if let Some(id)=snippet {row["snippet"]!=id}else{row["library"]!=library&&!row["snippet"].as_str().is_some_and(|id|purged_ids.contains(id))}); }
        self.set_meta("conflicts", &conflicts)?;
        Ok(())
    }
    pub fn trash_action(&self, target: &Value, action: &str) -> Result<()> {
        let transaction = if self.connection.is_autocommit() { Some(rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?) } else { None };
        self.trash_action_inner(target, action)?;
        if action == "restore" {
            let records = self.records(target["library"].as_str().unwrap())?;
            self.validate_new_abbreviations(records.iter().filter(|record| record["state"] == "active" && (target["type"] == "library" || record["id"] == target["id"])).map(|record| (record["trigger"].as_str().unwrap_or_default(), record["id"].as_str().unwrap())))?;
        }
        self.validated_snapshot()?;
        if let Some(transaction) = transaction { transaction.commit()?; }
        Ok(())
    }
    fn trash_action_inner(&self, target: &Value, action: &str) -> Result<()> {
        ensure!(matches!(action, "trash" | "restore" | "purge"), "Unknown Trash action");
        let id = target["library"].as_str().context("Missing library")?;
		ensure!(!self.pending_merge(id)?,"Library merge is pending");
        let mut library = self.library(id)?;
        let whole = target["type"] == "library";
        ensure!(library["permissions"][if whole || action == "purge" { "manage" } else { "edit" }] == true, "Trash permission denied");
        let record = if whole { library.clone() } else { self.record(id, target["id"].as_str().context("Missing snippet ID")?)?.context("Snippet missing")? };
        ensure!(record["revision"] == target["revision"], "Item changed; review Trash again");
        ensure!(record["state"] == if action == "trash" { "active" } else { "trashed" }, "Item is no longer in the expected state");
        if action == "restore" { ensure!(!Self::expired(&record), "Trash retention expired"); ensure!(whole || library["state"] == "active", "Restore the library first"); }
        let synced = self.synced(id)?;
        let local_trash = !whole && record["local_trash"] == true;
        if synced && !local_trash { self.queue(&json!({"kind":"trash","library":id,"body":{"operation_id":Uuid::new_v4().to_string(),"target":target,"action":action}}))?; }
        let mut next = record;
        next["revision"] = json!(next["revision"].as_i64().unwrap_or(0)+1);
        if action == "trash" { Self::mark_trash(&mut next, !synced); }
        else if action == "restore" {
            next["state"] = json!("active"); for key in ["trashed_at","trashed_by","expires_at","local_trash"] { next.as_object_mut().unwrap().remove(key); }
            if synced && local_trash {
                // This snippet was in local Trash when the library was enrolled, so the server has no revision for it.
                next["revision"] = json!(1);
                self.queue(&json!({"kind":"edit","library":id,"body":{"operation_id":Uuid::new_v4().to_string(),"base_revision":1,"destination_audience":Self::audience(&library),"changes":[{"id":next["id"],"base_revision":null,"base":null,"value":Self::sync_value(&next)}]}}))?;
            }
        }
        else if synced && !local_trash { next["state"] = json!("purge_pending"); }
        else { self.scrub(id, if whole { None } else { target["id"].as_str() })?; next = json!({"_id":id,"id":target["id"],"state":"purged","revision":next["revision"],"permissions":library["permissions"]}); }
        if whole { library = next; } else {
            self.put_record(id, &next)?;
            if !(synced && local_trash && action == "purge") { library["revision"] = json!(library["revision"].as_i64().unwrap_or(0)+1); }
        }
        let name: String = self.connection.query_row("SELECT name FROM libraries WHERE id=?1", [id], |row| row.get(0))?;
        let name = if whole && action == "purge" && !synced { format!("purged-{id}") } else { name };
        self.put_library(&library, &name, synced)?;
        Ok(())
    }
    pub fn empty(&self, targets: &[Value]) -> Result<()> {
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        for target in targets { self.trash_action_inner(target, "purge")?; }
        transaction.commit()?;
        Ok(())
    }
    pub fn cleanup(&self) -> Result<()> {
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        self.cleanup_inner()?;
        transaction.commit()?;
        Ok(())
    }
    pub(crate) fn cleanup_inner(&self) -> Result<()> {
        let mut statement = self.connection.prepare("SELECT library,id FROM snippets WHERE json_extract(data,'$.local_trash')=1 AND julianday(json_extract(data,'$.expires_at'))<=julianday('now')")?;
        let expired = statement.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (library, id) in expired { self.scrub(&library, Some(&id))?; }
        for mut library in self.libraries()? {
            let id = library["_id"].as_str().unwrap().to_owned();
            if self.synced(&id)? { continue; }
            if library["state"] == "trashed" && Self::expired(&library) {
                self.scrub(&id, None)?;
                library = json!({"_id":id,"state":"purged","revision":library["revision"].as_i64().unwrap_or(0)+1,"permissions":library["permissions"]});
                self.connection.execute("UPDATE libraries SET data=?2,name='purged-'||id,version=version+1 WHERE id=?1", params![id,library.to_string()])?;
            } else {
                for record in self.records(&id)? { if record["state"] == "trashed" && Self::expired(&record) { self.scrub(&id, record["id"].as_str())?; } }
            }
        }
        // Older projections could leave references behind after a server-side deletion.
        self.connection.execute("DELETE FROM snippet_assets WHERE NOT EXISTS(SELECT 1 FROM snippets WHERE id=snippet_assets.snippet)", [])?;
		let cutoff=(Utc::now()-Duration::days(30)).timestamp();self.connection.execute("DELETE FROM assets WHERE created_at<=?1 AND NOT EXISTS(SELECT 1 FROM snippet_assets WHERE asset=assets.id) AND NOT EXISTS(SELECT 1 FROM base_snippets WHERE data LIKE '%'||assets.id||'%') AND NOT EXISTS(SELECT 1 FROM outbox WHERE operation LIKE '%'||assets.id||'%') AND NOT EXISTS(SELECT 1 FROM recovery WHERE data LIKE '%'||assets.id||'%') AND NOT EXISTS(SELECT 1 FROM tui_drafts WHERE data LIKE '%'||assets.id||'%') AND NOT EXISTS(SELECT 1 FROM meta WHERE key='mobile_draft' AND value LIKE '%'||assets.id||'%')",[cutoff])?;
        Ok(())
    }
    pub fn export(&self, name: &str, destination: &Path) -> Result<()> {
        let file = self.editor(name)?;
        self.export_with_sources(name, &file.entries, destination, Some(&file.id))
    }
    pub fn export_library(&self, id: &str, destination: &Path) -> Result<()> {
        let file = self.editor_id(id)?;
        self.export_with_sources(&file.name, &file.entries, destination, Some(&file.id))
    }
    pub fn export_entries(&self, name: &str, entries: &[Match], destination: &Path) -> Result<()> {
        self.export_with_sources(name, entries, destination, None)
    }
    fn export_with_sources(&self, name: &str, entries: &[Match], destination: &Path, library: Option<&str>) -> Result<()> {
        let manifest = Bridge::export(entries)?;
        let ids: std::collections::BTreeSet<String> = entries.iter().flat_map(|entry| entry.value()["content"]["assets"].as_array().cloned().unwrap_or_default()).filter_map(|id| id.as_str().map(str::to_owned)).collect();
        if !destination.to_string_lossy().ends_with(".typerelay.zip") {
            ensure!(ids.is_empty(), "Export a .typerelay.zip bundle to preserve images");
            return Paths::atomic_write(destination, manifest.as_bytes(), true);
        }
        ensure!(ids.len() <= 998 && manifest.len() <= 16 * 1048576, "Bundle exceeds import limits");
        let mut metadata = serde_json::Map::new();
        let mut total = manifest.len();
        for id in &ids {
            let (mut asset, bytes) = self.asset(id)?.context("Bundle asset is missing")?;
            let sources: Option<String> = self.connection.query_row("SELECT urls FROM library_asset_sources WHERE library=?1 AND asset=?2", params![library,id], |row|row.get(0)).optional()?;
            asset["source_urls"] = sources.map(|urls|serde_json::from_str(&urls)).transpose()?.unwrap_or(json!([]));
            total += bytes.len();
            ensure!(total <= 24 * 1048576, "Expanded bundle exceeds 24 MiB");
            metadata.insert(id.clone(), asset);
        }
        let metadata = serde_json::to_vec(&json!({"version":1,"name":name,"assets":ids,"asset_metadata":metadata,"source_scope":"library"}))?;
        ensure!(total + metadata.len() <= 24 * 1048576, "Expanded bundle exceeds 24 MiB");
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        zip.start_file("bundle.json", options)?; zip.write_all(&metadata)?;
        zip.start_file("snippets.yml", options)?; zip.write_all(manifest.as_bytes())?;
        for id in ids { let (_, bytes) = self.asset(&id)?.context("Bundle asset is missing")?; zip.start_file(format!("assets/{id}"), options)?; zip.write_all(&bytes)?; }
        let bytes = zip.finish()?.into_inner();
        ensure!(bytes.len() <= 16 * 1048576, "Bundle exceeds 16 MiB");
        Paths::atomic_write(destination, &bytes, true)
    }
    pub fn import_bundle(&self, name: &str, source: &Path) -> Result<OpenFile> {
        let file = fs::File::open(source)?;
        ensure!(file.metadata()?.len() <= 16 * 1048576, "Bundle exceeds 16 MiB");
        let mut archive = zip::ZipArchive::new(file)?;
        ensure!(archive.len() <= 1000, "Bundle has too many files");
        let mut total = 0u64;
        for index in 0..archive.len() { total = total.checked_add(archive.by_index(index)?.size()).context("Invalid bundle size")?; ensure!(total <= 24 * 1048576, "Expanded bundle exceeds 24 MiB"); }
        let mut metadata = String::new();
        archive.by_name("bundle.json")?.take(16 * 1048576 + 1).read_to_string(&mut metadata)?;
        ensure!(metadata.len() <= 16 * 1048576, "Bundle metadata exceeds 16 MiB");
        let mut expanded = metadata.len();
        let metadata: Value = serde_json::from_str(&metadata)?;
        ensure!(metadata["version"] == 1, "Unsupported bundle version");
        let mut manifest = String::new();
        archive.by_name("snippets.yml")?.take(16 * 1048576 + 1).read_to_string(&mut manifest)?;
        ensure!(manifest.len() <= 16 * 1048576, "Bundle manifest exceeds 16 MiB");
        expanded += manifest.len(); ensure!(expanded <= 24 * 1048576, "Expanded bundle exceeds 24 MiB");
        let document: Document = serde_saphyr::from_str(&manifest)?;
        Bridge::validate(&document.matches)?;
        let ids: std::collections::BTreeSet<String> = document.matches.iter().flat_map(|entry| entry.value()["content"]["assets"].as_array().cloned().unwrap_or_default()).filter_map(|id| id.as_str().map(str::to_owned)).collect();
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        let mut proven = Vec::new();
        for id in ids {
            let mut bytes = Vec::new();
            archive.by_name(&format!("assets/{id}"))?.take(2 * 1048576 + 1).read_to_end(&mut bytes)?;
            ensure!(bytes.len() <= 2 * 1048576, "Bundle asset exceeds 2 MiB");
            expanded += bytes.len(); ensure!(expanded <= 24 * 1048576, "Expanded bundle exceeds 24 MiB");
            let mut asset = crate::assets::Assets::accept(self, &bytes, &id, false)?;
            let mut saved = metadata["asset_metadata"][&id].clone();
            if saved.is_null() && let Ok(file) = archive.by_name(&format!("metadata/{id}.json")) {
                let mut value = String::new(); file.take(65537).read_to_string(&mut value)?;
                ensure!(value.len() <= 65536, "Bundle image metadata exceeds 64 KiB");
                expanded += value.len(); ensure!(expanded <= 24 * 1048576, "Expanded bundle exceeds 24 MiB");
                saved = serde_json::from_str(&value)?;
            }
            if let Some(sources) = saved["source_urls"].as_array() {
                ensure!(sources.iter().all(Value::is_string), "Invalid image sources");
                asset["source_urls"] = json!(sources);
                self.put_asset(&asset, &bytes, false)?;
                if metadata["source_scope"] == "library" {
                    let urls = Self::new_asset_sources(&asset["source_urls"], &Value::Null);
                    if !urls.is_empty() { proven.push((id, json!(urls).to_string())); }
                }
            }
        }
        let imported = self.import(name, &manifest)?;
        for (asset, sources) in proven { self.connection.execute("INSERT INTO library_asset_sources(library,asset,urls) VALUES(?1,?2,?3)", params![imported.id,asset,sources])?; }
        transaction.commit()?;
        Ok(imported)
    }
    pub fn import(&self, name: &str, source: &str) -> Result<OpenFile> {
        let parsed = Bridge::execute(crate::bridge::Request { yaml: Some(source.into()), matches: None, export: false, edits: vec![] })?;
        let name = Self::name(name)?;
        let transaction = if self.connection.is_autocommit() { Some(rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?) } else { None };
        self.validate_new_abbreviations(parsed.matches.iter().map(|entry| (entry.trigger.as_str(),"")))?;
        let id = Uuid::new_v4().to_string();
        self.put_library(&json!({"_id":id,"name":name,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true}}), &name, false)?;
        for (position, entry) in parsed.matches.iter().enumerate() { self.put_record(&id, &json!({"id":Uuid::new_v4().to_string(),"trigger":entry.value()["trigger"],"title":entry.title,"content":entry.value()["content"],"position":position,"revision":1,"state":"active"}))?; }
        self.validated_snapshot()?;
        if let Some(transaction) = transaction { transaction.commit()?; }
        self.editor(&name)
    }

    pub fn enroll(&self, name: &str) -> Result<()> {
        self.enroll_id(&self.editor(name)?.id)
    }
    pub fn enroll_id(&self, id: &str) -> Result<()> {
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        let file = self.editor_id(id).context("Selected library is no longer available")?;
		ensure!(!self.pending_merge(&file.id)?,"Library merge is pending");
        ensure!(!self.synced(&file.id)?, "Library already enrolled");
        self.connection.execute("UPDATE snippets SET data=json_set(data,'$.local_trash',json('true')) WHERE library=?1 AND json_extract(data,'$.state')='trashed'", [&file.id])?;
        // A server creates the library and its active snippets at revision one.
        let revised = self.connection.execute("UPDATE snippets SET data=json_set(data,'$.revision',1) WHERE library=?1 AND json_extract(data,'$.state')='active' AND json_extract(data,'$.revision') IS NOT 1", [&file.id])? != 0;
        let records: Vec<Value> = self.records(&file.id)?.into_iter().filter(|record| record["state"] == "active").collect();
        let asset_ids = Self::record_assets(&records);
        let mut statement = self.connection.prepare("SELECT asset,urls FROM library_asset_sources WHERE library=?1")?;
        let mut sources = serde_json::Map::new();
        for row in statement.query_map([&file.id], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?)))? {
            let (id, urls) = row?;
            if !asset_ids.contains(id.as_str()) { continue; }
            let urls: Value = serde_json::from_str(&urls)?;
            let urls = Self::new_asset_sources(&urls, &Value::Null);
            if !urls.is_empty() { sources.insert(id, json!(urls)); }
        }
        let mut body = json!({"operation_id":Uuid::new_v4().to_string(),"name":file.name,"snippets":records});
        if !sources.is_empty() { body["library_asset_sources"] = Value::Object(sources); }
        self.queue(&json!({"kind":"create","library":file.id,"keeps_local_trash":true,"body":body}))?;
        self.connection.execute("UPDATE libraries SET data=json_set(data,'$.revision',1),synced=1,version=version+?2 WHERE id=?1", params![file.id,revised])?;
        transaction.commit()?;
        Ok(())
    }
    pub(crate) fn record_assets(records: &[Value]) -> std::collections::BTreeSet<&str> {
        records.iter().flat_map(|record| record["content"]["assets"].as_array().into_iter().flatten().filter_map(Value::as_str)).collect()
    }
    fn apply_library_asset_sources(&self, response: &Value) -> Result<()> {
        let bindings: std::collections::BTreeMap<_,_> = response["assets"].as_array().into_iter().flatten().filter_map(|asset| Some((asset["id"].as_str()?, asset["library_source_urls"].as_object()?))).collect();
        if bindings.is_empty() { return Ok(()); }
        for library in response["libraries"].as_array().into_iter().flatten() {
            let Some(id) = library["_id"].as_str() else { continue; };
            let Some(records) = library["records"].as_array() else { continue; };
            for asset in Self::record_assets(records) {
                let Some(urls) = bindings.get(asset).and_then(|by_library| by_library.get(id)) else { continue; };
                let urls = Self::new_asset_sources(urls, &Value::Null);
                if urls.is_empty() { continue; }
                self.connection.execute("INSERT INTO library_asset_sources(library,asset,urls) SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM assets WHERE id=?2) AND EXISTS(SELECT 1 FROM libraries WHERE id=?1 AND json_extract(data,'$.state') IN ('active','trashed')) ON CONFLICT(library,asset) DO UPDATE SET urls=excluded.urls", params![id,asset,json!(urls).to_string()])?;
            }
        }
        Ok(())
    }
    pub fn recover(&self, library: &str, snippet: Option<&str>, data: &Value, reason: &str) -> Result<String> {
        let data = data.to_string();
        let id = Uuid::new_v4().to_string();
        Ok(self.connection.query_row("INSERT INTO recovery(id,library,snippet,data,reason)
            VALUES(COALESCE((SELECT id FROM recovery WHERE library=?2 AND snippet IS ?3 AND data=?4 ORDER BY rowid LIMIT 1),?1),?2,?3,?4,?5)
            ON CONFLICT(id) DO UPDATE SET id=excluded.id RETURNING id", params![id,library,snippet,data,reason], |row| row.get(0))?)
    }
    pub fn recovery(&self) -> Result<Vec<Value>> {
        let mut statement = self.connection.prepare("SELECT id,library,snippet,data,reason FROM recovery ORDER BY rowid")?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?)))?;
        rows.map(|row| { let (id, library, snippet, data, reason) = row?; let library_name = library.as_deref().and_then(|id| self.library(id).ok()).and_then(|library| library["name"].as_str().map(str::to_owned)); Ok(json!({"id":id,"library":library,"library_name":library_name,"snippet":snippet,"reason":reason,"data":serde_json::from_str::<Value>(&data)?})) }).collect()
    }
    /// Returns the newest Recovery reason, the last failure message, and whether the entry represents that failure.
    pub fn latest_recovery_failure(&self) -> Result<(Option<String>, Option<String>, bool)> {
        Ok(self.connection.query_row(&format!("{FAILURE_CTE}, newest AS (SELECT id,reason FROM recovery ORDER BY rowid DESC LIMIT 1)
            SELECT (SELECT reason FROM newest),
                (SELECT message FROM failure),
                EXISTS(SELECT 1 FROM failure, json_each(failure.provenance,'$.recovery_ids') ids JOIN newest ON newest.id=ids.value)"), [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?)
    }
    fn recovered_value(row: &Value) -> Option<&Value> {
        let data = &row["data"];
        [&data["value"], &data["item"]["value"], &data["record"], data].into_iter().find(|value| value["content"].is_object())
    }
    pub fn recovered_entry(row: &Value) -> Result<Match> {
        let value = Self::recovered_value(row).context("This recovery contains an operation; export it before dismissal")?;
        Database::entries(&[json!({"state":"active","trigger":value["trigger"],"title":value["title"],"content":value["content"]})])?.into_iter().next().context("No recoverable snippet")
    }
    pub fn recovery_has_assets(row: &Value) -> bool {
        let Some(value) = Self::recovered_value(row) else { return false; };
        value["content"]["assets"].as_array().is_some_and(|assets| !assets.is_empty()) ||
            (value["content"]["type"] == "rich_text" && Self::recovered_entry(row).is_ok_and(|entry| entry.value()["content"]["assets"].as_array().is_some_and(|assets| !assets.is_empty())))
    }
    pub fn export_recovery(&self, id: &str, destination: &Path) -> Result<()> {
        let row = self.recovery()?.into_iter().find(|row| row["id"] == id).context("Recovery removed; reopen Recovery")?;
        if Self::recovery_has_assets(&row) {
            ensure!(destination.to_string_lossy().ends_with(".typerelay.zip"), "Export a .typerelay.zip bundle to preserve images");
            let entry = Self::recovered_entry(&row)?;
            let content = entry.value();
            let included = content["content"]["assets"].as_array().context("Unable to preserve recovered images")?;
            let declared = Self::recovered_value(&row).and_then(|value| value["content"]["assets"].as_array());
            ensure!(declared.into_iter().flatten().all(|id| included.contains(id)), "Unable to preserve all recovered images");
            self.export_entries(row["library_name"].as_str().unwrap_or("Recovery"), &[entry], destination)?;
        } else {
            ensure!(!destination.to_string_lossy().ends_with(".typerelay.zip"), "Use a JSON file for this recovery record");
            Paths::atomic_write(destination, serde_json::to_string_pretty(&row)?.as_bytes(), true)?;
        }
        self.set_meta(&format!("tui_recovery_preserved:{id}"), &json!(true))
    }
    pub fn dismiss_recovery(&self, id: &str) -> Result<()> {
        self.connection.execute("DELETE FROM recovery WHERE id=?1", [id])?;
        Ok(())
    }
    pub fn record_failed_operation(&self, operation: &Value, reason: &str) -> Result<()> {
        let transaction = if self.connection.is_autocommit() { Some(rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?) } else { None };
        let recovery_ids = match operation["kind"].as_str() {
            Some("create") => self.cancel_enrollment(operation["library"].as_str().context("Missing local library")?, reason)?,
            Some("merge_local" | "merge_synced") => Vec::new(),
            _ => self.recover_operation(operation, reason)?,
        };
        self.write_last_failure(reason, &recovery_ids)?;
        if let Some(transaction) = transaction { transaction.commit()?; }
        Ok(())
    }
    fn snippet_writes(operation: &Value) -> impl Iterator<Item=&Value> {
        let target = &operation["body"]["target"];
        let rows = ["changes","items"].into_iter().flat_map(|key| operation["body"][key].as_array().into_iter().flatten());
        rows.chain((target["type"] == "snippet").then_some(target))
    }
    pub(crate) fn reject_pending(&self, seq: i64, operation: &Value, reason: &str) -> Result<()> {
        self.record_failed_operation(operation, reason)?;
        self.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq])?;
        let blocked = Self::snippet_writes(operation).filter_map(|row| row["id"].as_str().map(str::to_owned)).collect();
        let mut affected = self.retire_dependent_writes(blocked,Some(reason))?;
        self.rebase_edits_after_rejection(seq,[operation["library"].as_str(),operation["body"]["destination_library"].as_str(),operation["destination"].as_str()].into_iter().flatten())?;
        // A failed refresh must not leave rejected local content available for reconnect.
        if matches!(operation["kind"].as_str(),Some("edit"|"batch"|"trash")) {
            affected.extend([operation["library"].as_str(),operation["body"]["destination_library"].as_str()].into_iter().flatten().map(str::to_owned));
            self.overlay(self.pending()?,affected)?;
        }
        Ok(())
    }
    fn retire_dependent_writes(&self, mut blocked: std::collections::BTreeSet<String>, rejection: Option<&str>) -> Result<std::collections::BTreeSet<String>> {
        // A later write can name a revision that belongs to a different edit on the server.
        // The queue is serial, so these dependents have never been sent.
        let mut affected = std::collections::BTreeSet::new();
        if blocked.is_empty() { return Ok(affected); }
        let mut first_cancelled = i64::MAX;
        let reason = rejection.unwrap_or("An earlier change to this snippet did not sync");
        for (seq, mut operation) in self.pending()? {
            let library = operation["library"].as_str().context("Missing library")?.to_owned();
            let depends = |row: &Value| row["id"].as_str().is_some_and(|id| blocked.contains(id));
            match operation["kind"].as_str() {
                Some("edit") => {
                    let changes = operation["body"]["changes"].as_array_mut().context("Missing changes")?;
                    let before = changes.len();
                    for change in changes.iter().filter(|change| depends(change)) {
                        self.recover(&library, change["id"].as_str(), if rejection.is_some() { change } else { &change["value"] }, reason)?;
                    }
                    changes.retain(|change| !depends(change));
                    if before == changes.len() { continue; }
                    if !changes.is_empty() {
                        operation["body"]["operation_id"] = json!(Uuid::new_v4().to_string());
                        self.connection.execute("UPDATE outbox SET operation=?2 WHERE seq=?1", params![seq,operation.to_string()])?;
                        continue;
                    }
                }
                Some("trash") if operation["body"]["target"]["type"] == "snippet" && depends(&operation["body"]["target"]) => {
                    self.recover(&library, operation["body"]["target"]["id"].as_str(), &operation, reason)?;
                }
                Some("batch" | "merge_synced") => {
                    let body = if operation["kind"] == "batch" { &operation["body"] } else { &operation["move_body"] };
                    let Some(items) = body["items"].as_array().filter(|items| items.iter().any(depends)) else { continue; };
                    // The selection was reviewed as a unit. Cancelling it also breaks the
                    // expected revision chain for every other snippet in the selection.
                    blocked.extend(items.iter().filter_map(|item| item["id"].as_str().map(str::to_owned)));
                    self.recover_operation(&operation, reason)?;
                    if let Some(id) = body["destination_library"].as_str() { affected.insert(id.to_owned()); }
                }
                _ => continue,
            }
            affected.insert(library);
            self.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq])?;
            first_cancelled = first_cancelled.min(seq);
        }
        self.rebase_edits_after_rejection(first_cancelled, affected.iter().map(String::as_str))?;
        Ok(affected)
    }
    fn rebase_edits_after_rejection<'a>(&self, seq: i64, libraries: impl Iterator<Item=&'a str>) -> Result<()> {
        // Later edits can contain an optimistic library revision advanced by the rejected write.
        // Their individual snippet revisions still have to detect concurrent changes.
        for library in libraries {
            let revision: Option<i64> = self.connection.query_row("SELECT CAST(json_extract(data,'$.revision') AS INTEGER) FROM base_libraries WHERE id=?1", [library], |row| row.get(0)).optional()?.flatten();
            if let Some(revision) = revision.filter(|revision| *revision > 0) {
                self.connection.execute("UPDATE outbox SET operation=json_set(operation,'$.body.base_revision',?3) WHERE seq>?1 AND json_extract(operation,'$.library')=?2 AND json_extract(operation,'$.kind') IN ('edit','merge_local') AND json_extract(operation,'$.body.base_revision')>?3", params![seq,library,revision])?;
            }
        }
        Ok(())
    }
    // Only for moves about to be discarded. The server pull can already have replaced
    // the local copy, so take the last edited content from the queue, not the projection.
    fn fold_cancelled_move_edits(pending: &mut [(i64, Value)], cancelled: impl Fn(&str) -> bool) {
        let mut edits = std::collections::BTreeMap::new();
        for (_, operation) in pending.iter_mut().rev() {
            if operation["kind"] == "edit" && operation["library"].as_str().is_some_and(&cancelled) {
                for change in operation["body"]["changes"].as_array().into_iter().flatten() {
                    if let Some(id) = change["id"].as_str() && change["value"].is_object() {
                        edits.entry(id.to_owned()).or_insert_with(|| change["value"].clone());
                    }
                }
            } else if operation["kind"] == "batch" && operation["body"]["action"] == "move" {
                let leaving = operation["library"].as_str().is_some_and(&cancelled);
                let entering = operation["body"]["destination_library"].as_str().is_some_and(&cancelled);
                for item in operation["body"]["items"].as_array_mut().into_iter().flatten() {
                    let Some(id) = item["id"].as_str() else { continue; };
                    // Carry an edit made on an outbound move back to the surviving source.
                    if leaving && item["value"].is_object() { edits.entry(id.to_owned()).or_insert_with(|| item["value"].clone()); }
                    if entering && !leaving && let Some(value) = edits.remove(id) { item["value"] = value; }
                }
            }
        }
    }
    pub(crate) fn detach_pending(&self) -> Result<()> {
        // Once the outbox is gone, reconnect compares the local copy with base_snippets.
        // A stale projection would inherit the peer's revision. Keep it in Recovery instead.
        let mut seen = std::collections::BTreeSet::new();
        for (seq, operation) in self.pending()? {
            if !matches!(operation["kind"].as_str(),Some("merge_local"|"merge_synced")) {
                self.recover_operation(&operation,"Disconnected before the change was synced")?;
            }
            for row in Self::snippet_writes(&operation) {
                let Some(id) = row["id"].as_str() else { continue; };
                if !seen.insert(id.to_owned()) { continue; }
                let revision = row.get("base_revision").unwrap_or(&row["revision"]);
                let base: Option<(String,String)> = self.connection.query_row("SELECT library,data FROM base_snippets WHERE id=?1 AND json_extract(data,'$.revision') IS NOT ?2", params![id,revision.as_i64()], |row| Ok((row.get(0)?,row.get(1)?))).optional()?;
                if let Some((library,data)) = base { self.put_record(&library,&serde_json::from_str(&data)?)?; }
            }
            self.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq])?;
        }
        Ok(())
    }
    pub(crate) fn restore_local_trash(&self, library: &str) -> Result<()> {
        let expires = (Utc::now() + Duration::days(30)).to_rfc3339();
        self.connection.execute("UPDATE libraries SET data=json_set(data,'$.state','trashed','$.expires_at',COALESCE(json_extract(data,'$.expires_at'),?2)) WHERE id=?1 AND json_extract(data,'$.state') IN ('trashed','purge_pending')", params![library,expires])?;
        self.connection.execute("UPDATE snippets SET data=json_set(data,'$.state','trashed','$.expires_at',COALESCE(json_extract(data,'$.expires_at'),?2)) WHERE library=?1 AND json_extract(data,'$.state') IN ('trashed','purge_pending')", params![library,expires])?;
        Ok(())
    }
    fn cancel_enrollment(&self, library: &str, reason: &str) -> Result<Vec<String>> {
        // The temporary ID never became a server library. Keep its current local records and pending edits.
        self.connection.execute("UPDATE libraries SET synced=0,version=version+1 WHERE id=?1", [library])?;
        self.restore_local_trash(library)?;
        let mut recovered = Vec::new();
        let mut operations = self.pending()?;
        Self::fold_cancelled_move_edits(&mut operations, |id| id == library);
        for (seq, pending) in operations {
            if pending["kind"] == "create" { continue; }
            if pending["library"] != library && pending["body"]["destination_library"] != library && pending["source"] != library && pending["destination"] != library { continue; }
            // A cross-library move needs review because the other library retains its server baseline.
            if pending["kind"] == "batch" && pending["body"]["action"] == "move" { recovered.extend(self.recover_operation(&pending, reason)?); }
            self.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq])?;
        }
        Ok(recovered)
    }
    pub fn recover_operation(&self, operation: &Value, reason: &str) -> Result<Vec<String>> {
        let mut recovery_ids = Vec::new();
        let library = operation["library"].as_str().unwrap_or("");
        if operation["kind"]=="personal" { self.set_meta(&format!("personal_rejected:{}", operation["snippet"].as_str().unwrap_or("")), &operation["body"])?; return Ok(recovery_ids); }
        if operation["kind"] == "batch" {
            let records: std::collections::HashMap<_, _> = operation["records"].as_array().into_iter().flatten().filter_map(|row|row["id"].as_str().map(|id|(id,row))).collect();
            if let Some(items) = operation["body"]["items"].as_array() { for item in items {
                let purged: bool = self.connection.query_row("SELECT EXISTS(SELECT 1 FROM snippets WHERE id=?1 AND json_extract(data,'$.state')='purged')", [item["id"].as_str().unwrap_or("")], |row|row.get(0))?;
                if !purged { recovery_ids.push(self.recover(library, item["id"].as_str(), &json!({"action":operation["body"]["action"],"item":item,"record":item["id"].as_str().and_then(|id|records.get(id))}), reason)?); }
            } }
        } else if let Some(changes) = operation["body"]["changes"].as_array() {
            for change in changes { recovery_ids.push(self.recover(library, change["id"].as_str(), change, reason)?); }
        } else if let Some(records) = operation["body"]["snippets"].as_array() {
            for record in records { recovery_ids.push(self.recover(library, record["id"].as_str(), record, reason)?); }
        } else { recovery_ids.push(self.recover(library, None, operation, reason)?); }
        Ok(recovery_ids)
    }
    pub fn remap(&self, old: &str, new: &str) -> Result<()> {
        if old == new { return Ok(()); }
        self.connection.execute("UPDATE libraries SET id=?2,data=json_set(data,'$._id',?2) WHERE id=?1", params![old,new])?;
        self.connection.execute("UPDATE snippets SET library=?2 WHERE library=?1", params![old,new])?;
        self.connection.execute("UPDATE tui_drafts SET data=json_set(data,'$.origin_library',?2) WHERE json_extract(data,'$.origin_library')=?1",params![old,new])?;
        self.connection.execute("UPDATE tui_drafts SET data=json_set(data,'$.file.id',?2) WHERE json_extract(data,'$.file.id')=?1",params![old,new])?;
        self.connection.execute("UPDATE tui_drafts SET data=json_set(data,'$.destination',?2) WHERE json_extract(data,'$.destination')=?1",params![old,new])?;
        self.connection.execute("UPDATE recovery SET library=?2 WHERE library=?1", params![old,new])?;
        self.connection.execute("UPDATE base_libraries SET id=?2 WHERE id=?1", params![old,new])?;
        self.connection.execute("UPDATE base_snippets SET library=?2 WHERE library=?1", params![old,new])?;
        self.connection.execute("UPDATE usage_events SET event=json_set(event,'$.library',?2) WHERE json_extract(event,'$.library')=?1", params![old,new])?;
        for (seq, mut operation) in self.pending()? {
            let previous = operation.clone();
            if operation["library"] == old { operation["library"] = json!(new); }
			for field in ["source","destination"]{if operation[field]==old{operation[field]=json!(new);}}
			for parent in ["body","move_body","trash_body"]{for field in ["source_library","destination_library"]{if operation[parent][field]==old{operation[parent][field]=json!(new);}}if operation[parent]["target"]["library"]==old{operation[parent]["target"]["library"]=json!(new);if operation[parent]["target"]["type"]=="library"{operation[parent]["target"]["id"]=json!(new);}}}
            if previous != operation { self.connection.execute("UPDATE outbox SET operation=?2 WHERE seq=?1", params![seq,operation.to_string()])?; }
        }
        Ok(())
    }
    fn clear_server_projection(&self, id: &str) -> Result<()> {
        self.connection.execute("DELETE FROM snippets WHERE library=?1 AND json_extract(data,'$.state')<>'purged' AND COALESCE(json_extract(data,'$.local_trash'),0)=0", [id])?;
        Ok(())
    }
    fn accept_library(&self, remote: &Value) -> Result<()> {
        let id = remote["_id"].as_str().context("Missing library ID")?;
        ensure!(id.len() <= 128 && !id.is_empty(), "Invalid library ID");
        let old_name: Option<String> = self.connection.query_row("SELECT name FROM libraries WHERE id=?1", [id], |row| row.get(0)).optional()?;
        let base = remote["name"].as_str().map(str::to_owned).or(old_name).unwrap_or_else(|| "Library".into());
        let mut name=base.clone();let mut suffix=1;
        while self.connection.query_row("SELECT EXISTS(SELECT 1 FROM libraries WHERE name=?1 AND id<>?2)", params![name,id], |row|row.get::<_,bool>(0))? { name=if suffix==1{format!("{base} [{id}]")}else{format!("{base} [{id}-{suffix}]")};suffix+=1; }
        let mut library = remote.clone();
        for key in ["snippets","records","yaml","deleted"] { library.as_object_mut().context("Invalid library")?.remove(key); }
        self.connection.execute("INSERT INTO base_libraries(id,data) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data", params![id,library.to_string()])?;
        self.connection.execute("DELETE FROM base_snippets WHERE library=?1", [id])?;
        for record in remote["records"].as_array().context("Missing structured records")? {
            self.connection.execute("INSERT INTO base_snippets(id,library,data) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET library=excluded.library,data=excluded.data", params![record["id"].as_str().context("Missing snippet ID")?,id,record.to_string()])?;
        }
        self.put_library(&library, &name, true)?;
        self.clear_server_projection(id)?;
        for record in remote["records"].as_array().context("Missing structured snippet records")? {
            let old: Option<String> = self.connection.query_row("SELECT data FROM snippets WHERE id=?1", [record["id"].as_str().context("Missing snippet ID")?], |row|row.get(0)).optional()?;
            if old.is_some_and(|text| serde_json::from_str::<Value>(&text).is_ok_and(|old| old["state"] == "purged")) { continue; }
            if record["state"] != "purged" { Self::entries(&[json!({"state":"active","trigger":record["trigger"],"content":record["content"]})])?; }
            self.put_record(id, record)?;
            self.connection.execute("DELETE FROM departures WHERE library=?1 AND id=?2", params![id,record["id"].as_str()])?;
            self.connection.execute("UPDATE recovery SET library=?1 WHERE snippet=?2", params![id, record["id"].as_str()])?;
        }
        Ok(())
    }
    fn same_edit(base: &Value, value: &Value) -> bool {
        if base["state"] != "active" || !value.is_object() { return false; }
        let editable_value = |record: &Value| -> Result<Match> {
            let mut record = record.clone();
            record["state"] = json!("active");
            Self::entries(&[record])?.pop().context("Missing active snippet")
        };
        match (editable_value(base), editable_value(value)) {
            (Ok(base), Ok(value)) => base == value,
            _ => false,
        }
    }
    fn normalize_pending_noops(&self, pending: &mut Vec<(i64, Value)>) -> Result<std::collections::BTreeSet<String>> {
        let mut snippet_revisions = std::collections::BTreeMap::new();
        let mut library_offsets = std::collections::BTreeMap::<String, i64>::new();
        let mut rebase = |target: &mut Value, field: &str, unchanged: bool| {
            let (Some(id), Some(previous)) = (target["id"].as_str(), target[field].as_i64()) else { return; };
            let Some(next) = previous.checked_add(1) else { return; };
            let id = id.to_owned();
            let revision = snippet_revisions.get(&(id.clone(), previous)).copied().unwrap_or(previous);
            if revision != previous { target[field] = json!(revision); }
            if unchanged || revision != previous {
                snippet_revisions.insert((id, next), revision + i64::from(!unchanged));
            }
        };
        for (seq, operation) in pending.iter_mut() {
            let original = operation.clone();
            let library = operation["library"].as_str().unwrap_or("").to_owned();
            if operation["kind"] == "edit"
                && let Some(changes) = operation["body"]["changes"].as_array_mut()
            {
                // The native editor's historical no-op was a standalone edit. Leave a
                // mixed batch intact so a partially delivered operation can replay its receipt.
                if changes.len() == 1 && Self::same_edit(&changes[0]["base"], &changes[0]["value"]) && changes[0]["base_revision"].is_i64() {
                    rebase(&mut changes[0], "base_revision", true);
                    *library_offsets.entry(library).or_default() += 1;
                    self.connection.execute("DELETE FROM outbox WHERE seq=?1", [*seq])?;
                    *operation = Value::Null;
                    continue;
                }
                for change in changes {
                    let previous = change["base_revision"].clone();
                    rebase(change, "base_revision", false);
                    if change["base_revision"] != previous && change["base"]["revision"] == previous {
                        change["base"]["revision"] = change["base_revision"].clone();
                    }
                }
            }
            for path in ["/body/items", "/move_body/items"] {
                if let Some(items) = operation.pointer_mut(path).and_then(Value::as_array_mut) {
                    for item in items { rebase(item, "base_revision", false); }
                }
            }
            let offset = library_offsets.get(&library).copied().unwrap_or(0);
            if offset > 0 && matches!(operation["kind"].as_str(), Some("edit" | "merge_local" | "resolve"))
                && let Some(revision) = operation["body"]["base_revision"].as_i64()
            {
                operation["body"]["base_revision"] = json!((revision - offset).max(1));
            }
            if let Some(target) = operation.pointer_mut("/body/target") {
                if target["type"] == "snippet" { rebase(target, "revision", false); }
                else if offset > 0 && let Some(revision) = target["revision"].as_i64() { target["revision"] = json!((revision - offset).max(1)); }
            }
            if original != *operation {
                self.connection.execute("UPDATE outbox SET operation=?2 WHERE seq=?1", params![*seq,operation.to_string()])?;
            }
        }
        pending.retain(|(_, operation)| !operation.is_null());
        Ok(library_offsets.into_keys().collect())
    }
    fn overlay(&self, pending: Vec<(i64, Value)>, mut affected: std::collections::BTreeSet<String>) -> Result<()> {
        // Rebuild pending projections from canonical records, so partial acknowledgements
        // cannot erase a snippet optimistically moved into a newly enrolled library.
        for (_, operation) in &pending {
            if let Some(id) = operation["library"].as_str() { affected.insert(id.to_owned()); }
            if let Some(id) = operation["body"]["destination_library"].as_str() { affected.insert(id.to_owned()); }
        }
        let mut bases = Vec::new();
        for id in &affected {
            let base: Option<String> = self.connection.query_row("SELECT data FROM base_libraries WHERE id=?1", [id], |row|row.get(0)).optional()?;
            if let Some(base) = base {
                let data: Value = serde_json::from_str(&base)?;
                if data["state"] != "purged" {
                    self.clear_server_projection(id)?;
                    bases.push((id.clone(), data));
                }
            }
        }
        for (id, data) in bases {
            let name: String = self.connection.query_row("SELECT name FROM libraries WHERE id=?1", [&id], |row|row.get(0))?;
            self.put_library(&data, &name, true)?;
            let mut statement = self.connection.prepare("SELECT data FROM base_snippets WHERE library=?1")?;
            let records = statement.query_map([&id], |row|row.get::<_, String>(0))?.collect::<std::result::Result<Vec<_>, _>>()?;
            for record in records { self.put_record(&id, &serde_json::from_str(&record)?)?; }
        }
        // A pending shrink or deletion must not mask an oversized server snapshot.
        self.validated_snapshot()?;
        if pending.is_empty() { return Ok(()); }
        // Only retry individual changes when the combined projection exceeds a limit.
        self.connection.execute_batch("SAVEPOINT pending_overlay")?;
        if let Err(error) = self.project_pending(&pending, false) {
            if !error.is::<SnapshotLimit>() { return Err(error); }
            self.connection.execute_batch("ROLLBACK TO pending_overlay")?;
            self.project_pending(&pending, true)?;
        }
        self.connection.execute_batch("RELEASE pending_overlay")?;
        Ok(())
    }
    fn trigger_claimed(&self, library: &str, id: &Value, trigger: &Value) -> Result<bool> {
        let Some(trigger) = trigger.as_str().filter(|value| !value.is_empty()) else { return Ok(false); };
        Ok(self.connection.query_row("SELECT EXISTS(SELECT 1 FROM snippets WHERE library=?1 AND json_valid(data) AND json_extract(data,'$.state')='active' AND json_extract(data,'$.trigger')=?2 AND id<>?3)", params![library,trigger,id.as_str()], |row| row.get(0))?)
    }
    fn project_pending(&self, pending: &[(i64, Value)], check_limits: bool) -> Result<()> {
        for (seq, operation) in pending {
			if matches!(operation["kind"].as_str(),Some("merge_local"|"merge_synced"|"personal")){continue;}
            let id = operation["library"].as_str().context("Missing operation library")?;
            let Ok(mut library) = self.library(id) else { continue; };
            if library["state"] == "purged" {
                self.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq])?; continue;
            }
            let permission = if operation["kind"] == "trash" && (operation["body"]["action"] == "purge" || operation["body"]["target"]["type"] == "library") { "manage" } else { "edit" };
            if operation["kind"] == "batch" && (library["state"] != "active" || library["permissions"][permission] != true) { continue; }
            if library["permissions"][permission] != true {
                self.recover_operation(operation, "Edit permission was removed")?;
                self.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq])?; continue;
            }
            if operation["kind"] == "create" {
                if operation["keeps_local_trash"] != true {
                    // An older pending enrollment can still have untouched local Trash at its first sync.
                    self.connection.execute("UPDATE snippets AS local SET data=json_set(data,'$.local_trash',json('true')) WHERE library=?1 AND json_extract(data,'$.state')='trashed'
                        AND NOT EXISTS (SELECT 1 FROM json_each(?2) entry WHERE json_extract(entry.value,'$.id')=local.id)
                        AND NOT EXISTS (SELECT 1 FROM outbox, json_each(operation,'$.body.changes') change WHERE seq>?3 AND json_extract(operation,'$.library')=?1 AND json_extract(change.value,'$.id')=local.id)
                        AND NOT EXISTS (SELECT 1 FROM outbox, json_each(operation,'$.body.items') item WHERE seq>?3 AND json_extract(operation,'$.body.destination_library')=?1 AND json_extract(item.value,'$.id')=local.id)",
                        params![id,operation["body"]["snippets"].to_string(),seq])?;
                    self.connection.execute("UPDATE outbox SET operation=json_set(operation,'$.keeps_local_trash',json('true')) WHERE seq=?1", [seq])?;
                }
                library["revision"] = json!(1);
                self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1", params![id,library.to_string()])?;
                self.clear_server_projection(id)?;
                if let Some(records) = operation["body"]["snippets"].as_array() { for record in records { self.put_record(id, record)?; } }
                continue;
            }
            // Never re-project private writes into a changed audience. A disconnect could otherwise
            // turn that projection into a new offline edit for the changed audience on reconnect.
            let reviewed = operation["body"]["destination_audience"].as_str().unwrap_or("personal");
            if operation["kind"] == "batch" {
                let destination = operation["body"]["destination_library"].as_str();
                if let Some(id) = destination && self.check_audience(id, reviewed).is_err() { continue; }
                self.connection.execute_batch("SAVEPOINT batch_overlay")?;
                let outcome = self.batch_inner(id, destination, operation["body"]["items"].as_array().context("Missing batch selection")?, false).and_then(|_|self.validated_snapshot());
                if outcome.is_err() { self.connection.execute_batch("ROLLBACK TO batch_overlay")?; }
                self.connection.execute_batch("RELEASE batch_overlay")?;
                continue;
            }
            if operation["kind"] == "trash" {
                let target = &operation["body"]["target"];
                let whole = target["type"] == "library";
                let mut record = if whole { library.clone() } else {
                    let Some(record) = self.record(id, target["id"].as_str().context("Missing snippet ID")?)? else { continue; };
                    if operation["body"]["action"] == "restore" && self.trigger_claimed(id, &record["id"], &record["trigger"])? { continue; }
                    record
                };
                if record["state"] == "purged" { continue; }
                let action = operation["body"]["action"].as_str().unwrap_or("");
                if action == "trash" && record["state"] == "active" { Self::mark_trash(&mut record, false); }
                else if action == "restore" && record["state"] == "trashed" && !Self::expired(&record) { record["state"] = json!("active"); record["expires_at"] = Value::Null; }
                else if action == "purge" && record["state"] == "trashed" { record["state"] = json!("purge_pending"); }
                else { continue; }
                record["revision"] = json!(target["revision"].as_i64().unwrap_or(0)+1);
                if check_limits && action == "restore" { self.connection.execute_batch("SAVEPOINT projected_change")?; }
                if whole { library = record; } else { self.put_record(id, &record)?; library["revision"] = json!(library["revision"].as_i64().unwrap_or(0)+1); }
                self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1", params![id,library.to_string()])?;
                if check_limits && action == "restore" { self.check_projected_change()?; }
            }
            if operation["kind"] == "edit" {
                if Self::audience(&library) != reviewed { continue; }
                for change in operation["body"]["changes"].as_array().context("Missing changes")? {
                    let location: Option<String> = self.connection.query_row("SELECT library FROM snippets WHERE id=?1", [change["id"].as_str().unwrap_or("")], |row|row.get(0)).optional()?;
                    if location.as_deref().is_some_and(|location|location != id) { continue; }
                    let departed: bool = self.connection.query_row("SELECT EXISTS(SELECT 1 FROM departures WHERE library=?1 AND id=?2)", params![id,change["id"].as_str()], |row|row.get(0))?;
                    if departed { continue; }
                    let old = self.record(id, change["id"].as_str().context("Missing snippet ID")?)?;
                    if old.as_ref().is_some_and(|record| record["state"] == "purged") { continue; }
                    if library["state"] != "active" || (old.as_ref().is_some_and(|record| record["state"] == "trashed") && !change["value"].is_null()) {
                        self.recover(id, change["id"].as_str(), &change["value"], "The library or snippet is no longer active")?; continue;
                    }
                    // A newer server row can claim the offline trigger before upload. Keep the
                    // edit queued for conflict handling without making the projection invalid.
                    if self.trigger_claimed(id, &change["id"], &change["value"]["trigger"])? { continue; }
                    let mut record = if let Some(old) = old { old } else {
                        let position: i64 = self.connection.query_row("SELECT COALESCE(MAX(json_extract(data,'$.position')),-1)+1 FROM snippets WHERE library=?1 AND json_valid(data)", [id], |row| row.get(0))?;
                        json!({"id":change["id"],"position":position})
                    };
                    record["revision"] = json!(change["base_revision"].as_i64().unwrap_or(0)+1);
                    if change["value"].is_null() { Self::mark_trash(&mut record, false); }
                    else { record["state"] = json!("active"); record["trigger"] = change["value"]["trigger"].clone(); record["content"] = change["value"]["content"].clone(); record["title"] = change["value"]["title"].clone(); }
                    if check_limits { self.connection.execute_batch("SAVEPOINT projected_change")?; }
                    self.put_record(id, &record)?;
                    if check_limits { self.check_projected_change()?; }
                }
                library["revision"] = json!(library["revision"].as_i64().unwrap_or(1)+1);
                self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1", params![id,library.to_string()])?;
            }
        }
        self.validated_snapshot().map(|_| ())
    }
    fn check_projected_change(&self) -> Result<()> {
        if let Err(error) = self.validated_snapshot() {
            if !error.is::<SnapshotLimit>() { return Err(error); }
            self.connection.execute_batch("ROLLBACK TO projected_change")?;
        }
        self.connection.execute_batch("RELEASE projected_change")?;
        Ok(())
    }
    fn apply_snippet_tombstone(&self, library: &str, id: &str, revision: &Value) -> Result<()> {
        let local: Option<String> = self.connection.query_row("SELECT library FROM snippets WHERE id=?1", [id], |row| row.get(0)).optional()?;
        self.scrub(local.as_deref().unwrap_or(library), Some(id))?;
        self.put_record(library, &json!({"id":id,"revision":revision,"state":"purged"}))?;
        Ok(())
    }
    fn remove_tombstoned_operations(&self, ids: &std::collections::BTreeSet<String>, pending: &mut Vec<(i64, Value)>) -> Result<()> {
        if ids.is_empty() { return Ok(()); }
        let removed = |row: &Value, key: &str| row[key].as_str().is_some_and(|id| ids.contains(id));
        for (seq, operation) in pending.iter_mut() {
            if operation["kind"] == "batch" && operation["body"]["items"].as_array().is_some_and(|items| items.iter().any(|item| removed(item, "id"))) {
                let recovery_ids = self.recover_operation(operation, "A selected snippet was permanently removed")?;
                self.connection.execute("DELETE FROM outbox WHERE seq=?1", [*seq])?;
                self.write_last_failure("A selected snippet was permanently removed; the bulk action was cancelled", &recovery_ids)?;
                *operation = Value::Null;
                continue;
            }
            let merge_removed = operation["kind"] == "merge_synced" && operation["move_body"]["items"].as_array().is_some_and(|items| items.iter().any(|item| removed(item, "id")));
            let target_removed = operation["body"]["target"]["type"] == "snippet" && removed(&operation["body"]["target"], "id");
            if merge_removed || target_removed {
                self.connection.execute("DELETE FROM outbox WHERE seq=?1", [*seq])?;
                *operation = Value::Null;
                continue;
            }
            let list = if operation["kind"] == "create" { "snippets" } else { "changes" };
            let Some(rows) = operation["body"][list].as_array_mut() else { continue; };
            let before = rows.len();
            rows.retain(|row| !removed(row, "id"));
            if rows.len() == before { continue; }
            if list == "changes" && rows.is_empty() { self.connection.execute("DELETE FROM outbox WHERE seq=?1", [*seq])?; *operation = Value::Null; }
            else {
                if list == "snippets" {
                    let referenced = Self::record_assets(rows).into_iter().map(str::to_owned).collect::<std::collections::BTreeSet<_>>();
                    if let Some(bindings) = operation.pointer_mut("/body/library_asset_sources").and_then(Value::as_object_mut) { bindings.retain(|asset, _| referenced.contains(asset)); }
                }
                if let Some(records) = operation["records"].as_array_mut() { records.retain(|record| !removed(record, "id")); }
                operation["body"]["operation_id"] = json!(Uuid::new_v4().to_string());
                self.connection.execute("UPDATE outbox SET operation=?2 WHERE seq=?1", params![*seq,operation.to_string()])?;
            }
        }
        pending.retain(|(_, operation)| !operation.is_null());
        Ok(())
    }
    pub(crate) fn operation_libraries(operation: &Value) -> impl Iterator<Item=&str> {
        [&operation["library"], &operation["body"]["destination_library"], &operation["source"], &operation["destination"]]
            .into_iter().filter_map(Value::as_str)
    }
    fn apply_server_removals(&self, response: &Value, admission_failed: bool) -> Result<Vec<(i64, Value)>> {
        let mut tombstoned = std::collections::BTreeSet::new();
        // Failed admission rolls back collision remapping. A different actor's purge must
        // not visit the detached originals while we wait for a successful retry.
        let mut protected = std::collections::BTreeSet::new();
        let mut protected_snippets = std::collections::BTreeSet::new();
        if admission_failed {
            let identity = self.meta("statistics_identity")?.unwrap_or(Value::Null);
            for group in self.detached_accounts()? {
                if Self::same_actor(&group, &identity) { continue; }
                for library in group["libraries"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                    protected.insert(library.to_owned());
                    protected_snippets.extend(self.detached_snippets(library)?.into_iter().map(|(id,_)|id));
                }
            }
        }
        let purged: std::collections::BTreeSet<_> = response["purged"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|id| !protected.contains(*id)).collect();
        // A declined snapshot may still confirm that a moved snippet survived outside a purged library.
        let destinations: std::collections::BTreeMap<_,_> = if admission_failed {
            response.get("library").into_iter().chain(response["libraries"].as_array().into_iter().flatten())
                .filter_map(|library| Some((library["_id"].as_str()?, library["records"].as_array()?)))
                .filter(|(id, _)| !purged.contains(id))
                .flat_map(|(library, records)| records.iter().filter(|record| record["state"] != "purged")
                    .filter_map(move |record| Some((record["id"].as_str()?, library))))
                .collect()
        } else { Default::default() };
        for &id in &purged {
            // A library purge supplies no snippet tombstones. The saved baseline identifies copies moved offline.
            let mut statement = self.connection.prepare("SELECT base_snippets.id,COALESCE(json_extract(snippets.data,'$.revision'),0)+1 FROM base_snippets JOIN snippets USING(id) WHERE base_snippets.library=?1 AND snippets.library<>?1")?;
            let moved = statement.query_map([id], |row| Ok((row.get::<_,String>(0)?, row.get::<_,i64>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            for (snippet, revision) in moved {
                if destinations.contains_key(snippet.as_str()) { continue; }
                self.apply_snippet_tombstone(id, &snippet, &json!(revision))?;
                tombstoned.insert(snippet);
            }
            for record in self.records(id)? {
                let Some(snippet) = record["id"].as_str() else { continue; };
                if record["state"] != "purged" && destinations.contains_key(snippet) {
                    // The server moved this record before purging its former library. Drop the
                    // old projection so the destination can install its record on a later pull.
                    self.connection.execute("DELETE FROM snippets WHERE id=?1", [snippet])?;
                } else {
                    tombstoned.insert(snippet.to_owned());
                }
            }
            self.scrub(id, None)?;
            self.connection.execute("UPDATE libraries SET data=?2,name='purged-'||id,version=version+1 WHERE id=?1", params![id,json!({"_id":id,"state":"purged","permissions":{}}).to_string()])?;
        }
        for record in response["tombstones"].as_array().into_iter().flatten() {
            let library = record["library"].as_str().context("Missing tombstone library")?;
            let id = record["id"].as_str().context("Missing tombstone ID")?;
            if protected.contains(library) || protected_snippets.contains(id) { continue; }
            self.apply_snippet_tombstone(library, id, &record["revision"])?;
            tombstoned.insert(id.to_owned());
        }
        if admission_failed && tombstoned.is_empty() && purged.is_empty() && response["accessible"].is_null() { return Ok(Vec::new()); }
        let mut pending = self.pending()?;
        // A mixed batch may be cancelled by one tombstone before the destination is removed.
        if !purged.is_empty() { Self::fold_cancelled_move_edits(&mut pending, |id| purged.contains(id)); }
        self.remove_tombstoned_operations(&tombstoned, &mut pending)?;
        if !purged.is_empty() {
            let mut recovered = Vec::new();
            for (seq, operation) in &mut pending {
                if Self::operation_libraries(operation).any(|id| purged.contains(id)) {
                    if operation["kind"] == "batch" && operation["library"].as_str().is_some_and(|id| !purged.contains(id))
                        && let Some(items) = operation["body"]["items"].as_array_mut() {
                        items.retain(|item| item["value"].is_object());
                        recovered.extend(self.recover_operation(operation, "Move destination was permanently removed")?);
                    }
                    self.connection.execute("DELETE FROM outbox WHERE seq=?1", [*seq])?;
                    *operation = Value::Null;
                }
            }
            if !recovered.is_empty() { self.write_last_failure("Move destination was permanently removed. Check Recovery for your edits.", &recovered)?; }
            pending.retain(|(_, operation)| !operation.is_null());
        }
        if let Some(accessible) = response["accessible"].as_array() {
            let accessible: std::collections::BTreeSet<_> = accessible.iter().filter_map(Value::as_str).collect();
            let pending_creates: std::collections::BTreeSet<_> = pending.iter().filter(|(_, operation)| operation["kind"] == "create").filter_map(|(_, operation)| operation["library"].as_str()).collect();
            let mut revoked = std::collections::BTreeSet::new();
            for mut library in self.libraries()? {
                let id = library["_id"].as_str().unwrap().to_owned();
                if matches!(library["state"].as_str(), Some("purged" | "revoked")) || !self.synced(&id)? || pending_creates.contains(id.as_str()) || accessible.contains(id.as_str()) { continue; }
                let mut moved = self.connection.prepare("SELECT snippets.id,snippets.library FROM base_snippets JOIN snippets USING(id)
                    WHERE base_snippets.library=?1 AND snippets.library<>?1 AND json_extract(snippets.data,'$.state')<>'purged'")?;
                let moved = moved.query_map([&id], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
                for (snippet, library) in moved {
                    if destinations.get(snippet.as_str()).is_some_and(|destination| *destination == library && accessible.contains(destination)) { continue; }
                    self.connection.execute("DELETE FROM snippets WHERE id=?1", [&snippet])?;
                }
                self.connection.execute("DELETE FROM snippet_assets WHERE snippet IN (SELECT id FROM snippets WHERE library=?1)", [&id])?;
                self.connection.execute("DELETE FROM snippets WHERE library=?1 AND json_extract(data,'$.state')<>'purged'", [&id])?;
                self.connection.execute("DELETE FROM base_snippets WHERE library=?1", [&id])?;
                self.connection.execute("DELETE FROM base_libraries WHERE id=?1", [&id])?;
                self.connection.execute("DELETE FROM library_asset_sources WHERE library=?1", [&id])?;
                library["state"] = json!("revoked"); library["permissions"] = json!({"read":false,"edit":false,"manage":false});
                self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1", params![id,library.to_string()])?;
                revoked.insert(id);
            }
            for (seq, operation) in &mut pending {
                if Self::operation_libraries(operation).any(|id| revoked.contains(id)) {
                    self.recover_operation(operation, "Library access was removed")?;
                    self.connection.execute("DELETE FROM outbox WHERE seq=?1", [*seq])?;
                    *operation = Value::Null;
                }
            }
            pending.retain(|(_, operation)| !operation.is_null());
        }
        Ok(pending)
    }
    fn apply_restricted_permissions(&self, response: &Value) -> Result<()> {
        for remote in response.get("library").into_iter().chain(response["libraries"].as_array().into_iter().flatten()) {
            let Some(id) = remote["_id"].as_str() else { continue; };
            let Ok(mut library) = self.library(id) else { continue; };
            if !self.synced(id)? { continue; }
            let mut changed = false;
            for permission in ["read","edit","manage"] {
                if remote["permissions"][permission] == false && library["permissions"][permission] == true {
                    library["permissions"][permission] = json!(false);
                    changed = true;
                }
            }
            if changed {
                self.connection.execute("UPDATE libraries SET data=?2,version=version+1 WHERE id=?1", params![id,library.to_string()])?;
                // Acknowledging another library rebuilds pending projections from this baseline.
                self.connection.execute("UPDATE base_libraries SET data=json_set(data,'$.permissions',json(?2)) WHERE id=?1", params![id,library["permissions"].to_string()])?;
            }
        }
        let Some(mut current) = self.meta("conflicts")? else { return Ok(()); };
        let Some(rows) = current.as_array_mut() else { return Ok(()); };
        let approved = response["conflicts"].as_array().filter(|_| response["protocol"] == 6).map(|rows| {
            rows.iter().filter_map(|row| row["_id"].as_str()).collect::<std::collections::BTreeSet<_>>()
        });
        let allowed = self.libraries()?.into_iter().filter(|library| library["permissions"]["edit"] == true && library["permissions"]["read"] == true)
            .filter_map(|library| library["_id"].as_str().map(str::to_owned)).collect::<std::collections::BTreeSet<_>>();
        rows.retain(|row| row["library"].as_str().is_some_and(|library| allowed.contains(library))
            && approved.as_ref().is_none_or(|ids| row["_id"].as_str().is_some_and(|id| ids.contains(id))));
        self.set_meta("conflicts", &current)?;
        Ok(())
    }
    // A declined snapshot must still remove access. Leave its cursor and acknowledgements pending.
    pub(crate) fn apply_restrictions(&self, response: &Value) -> Result<()> {
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection, rusqlite::TransactionBehavior::Immediate)?;
        self.apply_server_removals(response, true)?;
        self.apply_restricted_permissions(response)?;
        transaction.commit()?;
        Ok(())
    }
    pub fn apply(&self, response: &Value, ack: Option<(i64, &Value)>) -> Result<()> {
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        self.commit_snapshot(transaction, response, ack)
    }
    fn commit_snapshot(&self, transaction: rusqlite::Transaction<'_>, response: &Value, ack: Option<(i64, &Value)>) -> Result<()> {
        if let Err(error) = self.apply_snapshot(response, ack) {
            transaction.rollback()?;
            if error.is::<SnapshotLimit>() { self.apply_restrictions(response)?; }
            return Err(error);
        }
        transaction.commit()?;
        Ok(())
    }
    fn apply_snapshot(&self, response: &Value, ack: Option<(i64, &Value)>) -> Result<()> {
		let mut merged_source=None;
        if let Some(rows) = response["personal_abbreviations"].as_array().filter(|rows| !rows.is_empty()) {
            let mut stored = match self.meta("personal_abbreviations")? { Some(Value::Array(rows)) => rows, _ => Vec::new() };
            let mut positions = stored.iter().enumerate().filter_map(|(index, row)| row["snippet"].as_str().map(|id| (id.to_owned(), index))).collect::<std::collections::HashMap<_, _>>();
            let ids = rows.iter().filter_map(|row| row["snippet"].as_str()).collect::<Vec<_>>();
            let mut query = self.connection.prepare("SELECT id FROM snippets WHERE id IN (SELECT value FROM json_each(?1)) AND json_extract(data,'$.state')='purged'")?;
            let purged = query.query_map([serde_json::to_string(&ids)?], |row| row.get(0))?.collect::<rusqlite::Result<std::collections::HashSet<String>>>()?;
            for row in rows {
                let id = row["snippet"].as_str().context("Missing personal abbreviation snippet")?;
                if purged.contains(id) { continue; }
                if let Some(&index) = positions.get(id) {
                    if stored[index]["revision"].as_i64().unwrap_or(0) <= row["revision"].as_i64().unwrap_or(0) { stored[index] = row.clone(); }
                } else {
                    positions.insert(id.to_owned(), stored.len());
                    stored.push(row.clone());
                }
            }
            self.set_meta("personal_abbreviations", &Value::Array(stored))?;
        }
        if response["capabilities"]["personal_abbreviations"]==1 { self.set_meta("personal_capability", &json!(1))?; }
        let mut blocked = std::collections::BTreeSet::new();
        if let Some((seq, operation)) = ack {
            if let Some(conflicts) = response["conflicts"].as_array().filter(|rows| !rows.is_empty())
                && let Some(changes) = operation["body"]["changes"].as_array() {
                // Older receipts have conflict IDs only. In that case keep all potential conflicts.
                let ids = response["conflict_snippets"].as_array().map(|rows| rows.iter().filter_map(Value::as_str).collect::<std::collections::BTreeSet<_>>()).filter(|ids| ids.len() == conflicts.len());
                for change in changes {
                    let id = change["id"].as_str().context("Missing snippet ID")?;
                    if ids.as_ref().is_some_and(|ids| !ids.contains(id)) { continue; }
                    self.recover(operation["library"].as_str().unwrap_or(""), Some(id), &change["value"], "The server reported a conflict")?;
                    blocked.insert(id.to_owned());
                }
            }
            if operation["kind"] == "create" {
                let old = operation["library"].as_str().context("Missing local library")?;
                let new = response["library"]["_id"].as_str().context("Missing created library")?;
                // After a lost reply the full pull can install the server ID before this receipt.
                // Keep that canonical row and remap the temporary library's dependents onto it.
                if old != new && self.connection.query_row("SELECT EXISTS(SELECT 1 FROM libraries JOIN base_libraries USING(id) WHERE id=?1 AND synced=1)", [new], |row| row.get::<_,bool>(0))? {
                    self.connection.execute("INSERT OR IGNORE INTO library_asset_sources(library,asset,urls) SELECT ?2,asset,urls FROM library_asset_sources WHERE library=?1", params![old,new])?;
                    self.connection.execute("DELETE FROM libraries WHERE id=?1", [old])?;
                    self.connection.execute("DELETE FROM base_libraries WHERE id=?1", [old])?;
                }
                self.remap(old, new)?;
            }
			if operation["kind"]=="merge_local"&&!response["conflicts"].as_array().is_some_and(|rows|!rows.is_empty()){merged_source=operation["source"].as_str().map(str::to_owned);}
            self.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq])?;
        }
        if let Some(remote) = response.get("library") { self.accept_library(remote)?; }
        if let Some(remotes) = response["libraries"].as_array() { for remote in remotes { self.accept_library(remote)?; } }
		if let Some(source)=merged_source{self.finish_local_merge(&source)?;}
        let mut reset_projections = self.retire_dependent_writes(blocked,None)?;
        let mut pending = self.apply_server_removals(response, false)?;
        if ack.is_none() && response["protocol"] == 6 { reset_projections.extend(self.normalize_pending_noops(&mut pending)?); }
        if let Some(departures) = response["departures"].as_array() { for item in departures {
            self.connection.execute("INSERT OR IGNORE INTO departures(library,id) VALUES(?1,?2)", params![item["library"].as_str(),item["id"].as_str()])?;
        } }
        self.apply_library_asset_sources(response)?;
        self.overlay(pending, reset_projections)?;
        // Only sync returns the complete list. Write responses report conflicts for that operation.
        if ack.is_none() && response["protocol"] == 6 && response["conflicts"].is_array() {
            self.set_meta("conflicts", &response["conflicts"])?;
        } else if let Some(resolved) = response["resolved"].as_str() && let Some(Value::Array(mut rows)) = self.meta("conflicts")? {
            rows.retain(|row| row["_id"] != resolved);
            self.set_meta("conflicts", &Value::Array(rows))?;
        }
        if let Some(cursor) = response.get("cursor") { self.set_meta("cursor", cursor)?; }
        Ok(())
    }
    pub fn reconcile_legacy(&self, name: &str, remote: &Value, source: &str, versions: &Value) -> Result<()> {
        let submitted: Document = serde_saphyr::from_str(source)?;
        let id = remote["_id"].as_str().context("Missing remote library")?;
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        let current = self.editor(name)?;
        self.remap(&current.id, id)?;
        for (seq, operation) in self.pending()? { if operation["library"] == id { self.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq])?; } }
        let baseline = remote["records"].as_array().context("Missing remote records")?;
        // A receipt may return the latest library, where another snippet now owns the trigger.
        let in_receipt = |record: &Value| versions.as_object().is_none_or(|rows| rows.is_empty() || rows.contains_key(record["id"].as_str().unwrap_or("")));
        let mut changes = Vec::new();
        for (entry, local_id) in current.entries.iter().zip(&current.ids) {
            let submitted_entry = submitted.matches.iter().find(|old| old.trigger == entry.trigger);
            if submitted_entry == Some(entry) { continue; }
            let old = baseline.iter().find(|record| record["trigger"] == entry.trigger);
            let replaced = old.is_some_and(|record| submitted_entry.is_none() || !in_receipt(record) || (versions.get(local_id).is_some() && record["id"] != *local_id));
            if replaced || (old.is_none() && submitted_entry.is_some()) {
                self.recover(id, Some(local_id), &entry.value(), "The original snippet no longer matches this abbreviation. Review your offline edit.")?;
                continue;
            }
            let snippet_id = old.map(|record|record["id"].clone()).unwrap_or(json!(Uuid::new_v4().to_string()));
            let revision = old.map(|record| versions[record["id"].as_str().unwrap_or("")].as_i64().map(|revision|json!(revision)).unwrap_or(record["revision"].clone()));
            changes.push(json!({"id":snippet_id,"base_revision":revision,"base":submitted_entry,"value":entry.value()}));
        }
        for submitted_entry in &submitted.matches {
            if !current.entries.iter().any(|entry| entry.trigger == submitted_entry.trigger)
                && let Some(old) = baseline.iter().find(|record| record["trigger"] == submitted_entry.trigger && record["state"] == "active" && in_receipt(record)) {
                    let revision = versions[old["id"].as_str().unwrap_or("")].as_i64().map(|revision|json!(revision)).unwrap_or(old["revision"].clone());
                    changes.push(json!({"id":old["id"],"base_revision":revision,"base":submitted_entry,"value":null}));
                }
        }
        self.accept_library(remote)?;
        if !changes.is_empty() { self.queue(&json!({"kind":"edit","library":id,"body":{"operation_id":Uuid::new_v4().to_string(),"base_revision":remote["revision"],"changes":changes}}))?; }
        self.overlay(self.pending()?, Default::default())?;
        self.set_meta("legacy_pending", &Value::Null)?;
        transaction.commit()?;
        Ok(())
    }
    pub fn generation(&self) -> Result<String> {
        let version: i64 = self.connection.query_row("PRAGMA data_version", [], |row|row.get(0))?;
        Ok(format!("{version}:{}", self.connection.total_changes()))
    }
    fn migrate(&self) -> Result<()> {
        if self.meta("storage_version")?.is_some() { return Ok(()); }
        let root = self.directory.parent().context("Missing config directory")?;
        let legacy_path = root.join("sync/state.json");
        let legacy = fs::read(&legacy_path).ok().map(|bytes| serde_json::from_slice::<Value>(&bytes)).transpose()?.unwrap_or(json!({}));
        let mut originals = Vec::new();
        for entry in fs::read_dir(&self.directory)? {
            let entry = entry?;
            if entry.file_type()?.is_file() && matches!(entry.path().extension().and_then(|value| value.to_str()), Some("yml" | "yaml")) {
                let bytes = crate::config::FileStore::read(&entry.path())?;
                let document: Document = serde_saphyr::from_str(std::str::from_utf8(&bytes)?)?;
                Bridge::validate(&document.matches)?;
                originals.push((entry.path(), bytes, document));
            }
        }
        let backup = root.join("backups").join(format!("database-migration-{}", Uuid::new_v4()));
        fs::create_dir_all(&backup)?;
        for (path, bytes, _) in &originals { Paths::atomic_write(&backup.join(path.file_name().unwrap()), bytes, true)?; }
        if legacy_path.exists() { Paths::atomic_write(&backup.join("state.json"), &fs::read(&legacy_path)?, true)?; }
        let transaction = rusqlite::Transaction::new_unchecked(&self.connection,rusqlite::TransactionBehavior::Immediate)?;
        if self.meta("storage_version")?.is_some() { transaction.commit()?; return Ok(()); }
        self.validate_new_abbreviations(originals.iter().flat_map(|(_,_,document)|document.matches.iter().map(|entry|(entry.trigger.as_str(),""))))?;
        let mut imported = std::collections::BTreeSet::new();
        for (path, _, document) in &originals {
            let name = path.file_name().unwrap().to_str().context("Non-UTF8 library name")?;
            let managed = legacy["files"].as_object().and_then(|files| files.iter().find(|(_, file)| file["filename"] == name));
            let id = managed.map(|(id, _)| id.clone()).unwrap_or_else(|| Uuid::new_v4().to_string());
            imported.insert(id.clone());
            let mut library = managed.map(|(_, file)| file["library"].clone()).unwrap_or(json!({"_id":id,"name":name,"revision":1,"permissions":{"read":true,"edit":true,"manage":true}}));
            library["state"] = json!("active");
            let baseline = library["snippets"].as_array().cloned().unwrap_or_default();
            library.as_object_mut().unwrap().remove("yaml"); library.as_object_mut().unwrap().remove("snippets"); library.as_object_mut().unwrap().remove("records");
            self.put_library(&library, name, managed.is_some())?;
            let mut changes = Vec::new();
            for (position, entry) in document.matches.iter().enumerate() {
                let previous = baseline.iter().find(|record| record["trigger"] == entry.trigger);
                let snippet_id = previous.and_then(|record| record["id"].as_str()).map(str::to_owned).unwrap_or_else(|| Uuid::new_v4().to_string());
                let value=entry.value();
                let content = value["content"].clone();
                let record = json!({"id":snippet_id,"trigger":value["trigger"],"title":entry.title,"content":content,"position":position,"state":"active","revision":previous.map(|record| record["revision"].clone()).unwrap_or(json!(1))});
                self.put_record(&id, &record)?;
                // The legacy server stored editable fields alongside IDs and revisions. Apply the same defaults and normalization as the YAML reader.
                let unchanged = previous.is_some_and(|record| {
                    let fields = ["trigger","replace","title","type","language","variables"].into_iter().filter_map(|key| record.get(key).filter(|field| !field.is_null()).map(|field| (key.to_owned(), field.clone()))).collect();
                    serde_json::from_value::<Match>(Value::Object(fields)).is_ok_and(|old| old.value() == value)
                });
                if managed.is_some() && !unchanged { changes.push(json!({"id":snippet_id,"base_revision":previous.map(|record|record["revision"].clone()),"base":previous,"value":value})); }
            }
            for previous in &baseline {
                if !document.matches.iter().any(|entry| previous["trigger"] == entry.trigger) {
                    changes.push(json!({"id":previous["id"],"base_revision":previous["revision"],"base":previous,"value":null}));
                }
            }
            if !changes.is_empty() { self.queue(&json!({"kind":"edit","library":id,"body":{"operation_id":Uuid::new_v4().to_string(),"base_revision":library["revision"],"changes":changes}}))?; }
        }
        if let Some(files) = legacy["files"].as_object() {
            for (id, managed) in files {
                if imported.contains(id) { continue; }
                let mut library = managed["library"].clone();
                let entries = library["snippets"].as_array().cloned().unwrap_or_default();
                library["state"] = json!("active");
                library.as_object_mut().unwrap().remove("yaml"); library.as_object_mut().unwrap().remove("snippets"); library.as_object_mut().unwrap().remove("records");
                self.put_library(&library, managed["filename"].as_str().context("Missing filename")?, true)?;
                for (position, entry) in entries.iter().enumerate() { self.put_record(id, &json!({"id":entry["id"],"trigger":entry["trigger"],"content":{"version":1,"type":"plain_text","text":entry["replace"]},"revision":entry["revision"],"state":"active","position":position}))?; }
            }
        }
        if !legacy["pending"].is_null() { self.set_meta("legacy_pending", &legacy["pending"])?; }
        self.set_meta("conflicts", &legacy["conflicts"].as_array().cloned().map(Value::Array).unwrap_or(json!([])))?;
        self.set_meta("cursor", &json!(0))?;
        self.validated_snapshot()?;
        self.set_meta("migration_backup", &json!(backup))?;
        self.set_meta("storage_version", &json!(2))?;
        transaction.commit()?;
        for (path, bytes, _) in originals { if fs::read(&path).ok().as_deref() == Some(bytes.as_slice()) { fs::remove_file(path)?; } }
        if legacy_path.exists() { fs::rename(&legacy_path, backup.join("legacy-state-retired.json"))?; }
        Ok(())
    }
}
pub struct DatabaseSnapshot { pub snapshot: Snapshot, database: Database, generation: String }
impl DatabaseSnapshot {
    pub fn open(directory: &Path) -> Result<Self> {
        let database = Database::open(directory)?;
        database.cleanup()?;
        Self::initial(database, Database::snapshot)
    }
    fn initial(database: Database, read: impl FnOnce(&Database) -> Result<Snapshot>) -> Result<Self> {
        // A peer commit during the initial read must still trigger the first reload.
        let generation = database.generation()?;
        let snapshot = read(&database)?;
        Ok(Self { snapshot, database, generation })
    }
    pub fn reload(&mut self) -> Result<Option<Snapshot>> {
        let generation = self.database.generation()?;
        if generation == self.generation { return Ok(None); }
        let snapshot = self.database.snapshot()?;
        self.generation = generation;
        if snapshot == self.snapshot { return Ok(None); }
        self.snapshot = snapshot.clone();
        Ok(Some(snapshot))
    }
}
/// Polls on a background thread every 500 ms and queues results in order, so input threads only call `try_recv`; the thread stops once the watcher is dropped.
pub struct Watcher<T> { receiver: std::sync::mpsc::Receiver<T>, _alive: std::sync::Arc<()>, stopped: std::sync::atomic::AtomicBool }
impl<T: Send + 'static> Watcher<T> {
    pub fn spawn(mut poll: impl FnMut() -> Option<T> + Send + 'static) -> Self {
        let (sender, receiver) = std::sync::mpsc::sync_channel(4); let alive = std::sync::Arc::new(()); let watched = std::sync::Arc::downgrade(&alive);
        std::thread::spawn(move || while watched.strong_count() > 0 { std::thread::sleep(StdDuration::from_millis(500)); if let Some(value) = poll() && sender.send(value).is_err() { break; } });
        Self { receiver, _alive: alive, stopped: std::sync::atomic::AtomicBool::new(false) }
    }
    // A panicked poll thread would otherwise stop updates silently.
    pub fn try_recv(&self) -> Option<T> { match self.receiver.try_recv() { Ok(value) => Some(value), Err(std::sync::mpsc::TryRecvError::Disconnected) => { if !self.stopped.swap(true, std::sync::atomic::Ordering::Relaxed) { eprintln!("Snapshot watcher stopped; keeping last valid snapshot"); } None } Err(_) => None } }
}
impl DatabaseSnapshot {
    pub fn watch(mut self) -> (Snapshot, Watcher<Result<Snapshot>>) { (self.snapshot.clone(), Watcher::spawn(move || self.reload().transpose())) }
    /// Desktop hooks: snapshot and trigger-prefix changes only; rejected reloads keep the current values.
    pub fn watch_settings(mut self, mut settings: crate::settings::SettingsStore) -> Watcher<(Option<Snapshot>, Option<String>)> {
        Watcher::spawn(move || { let snapshot = self.reload().ok().flatten(); let prefix = matches!(settings.reload(), Ok(true)).then(|| settings.settings.trigger_prefix.clone()); (snapshot.is_some() || prefix.is_some()).then_some((snapshot, prefix)) })
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn canonical_library_size_is_independent_of_personal_abbreviation_length() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let mut entries = (0..17).map(|index| Fixture::entry(&format!("t{index}"), &"a".repeat(if index == 0 { 1 } else { 65000 }))).collect::<Vec<_>>();
        let remaining = 1048576 - serde_json::to_vec(&entries).unwrap().len();
        entries[0].replace.push_str(&"a".repeat(remaining));
        let records = entries.iter().enumerate().map(|(index, entry)| {
            let mut record = entry.value();
            record["id"] = json!(format!("snippet-{index}"));
            record["state"] = json!("active");
            record["revision"] = json!(1);
            record
        }).collect::<Vec<_>>();
        let remote = json!({"_id":"library","name":"Library","revision":1,"state":"active","shared":true,"permissions":{"read":true,"edit":true,"manage":true},"records":records});
        let alias = "p".repeat(63);
        db.apply(&json!({"libraries":[remote],"personal_abbreviations":[{"snippet":"snippet-0","trigger":alias,"revision":1}]}), None).unwrap();
        assert_eq!(db.effective_records("library").unwrap()[0]["effective_trigger"], alias);
        assert_eq!(db.snapshot().unwrap().len(), 17);
    }

    #[test]
    fn limited_snapshot_still_commits_revocation_and_tombstones_without_advancing_cursor() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let remote = |id: &str, records: Value| json!({"_id":id,"name":id,"revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":records});
        let record = |id: &str| json!({"id":id,"revision":1,"state":"active","content":{"version":1,"type":"plain_text","text":id}});
        db.apply(&json!({"libraries":[remote("revoked",json!([record("revoked-snippet")])), remote("purged",json!([record("purged-snippet"),record("confirmed-move")])), remote("retained",json!([record("purged-record")]))],"cursor":10}), None).unwrap();
        let source = db.editor("revoked").unwrap();
        db.batch("revoked", Some("retained"), &db.batch_items(&source, &source.ids).unwrap()).unwrap();
        assert!(db.record("retained", "revoked-snippet").unwrap().is_some());
        db.set_meta("conflicts", &json!([
            {"_id":"revoked-conflict","library":"revoked","snippet":"revoked-snippet"},
            {"_id":"purged-conflict","library":"retained","snippet":"purged-record"},
            {"_id":"stale-conflict","library":"retained","snippet":"previous"}
        ])).unwrap();
        for index in 0..253 {
            let id = format!("local-{index}");
            db.put_library(&remote(&id,json!([])),&id,false).unwrap();
        }
        let response = json!({"protocol":6,"libraries":[remote("new-a",json!([record("confirmed-move")])),remote("new-b",json!([])),remote("new-c",json!([]))],
            "accessible":["retained","new-a","new-b","new-c"], "purged":["purged"],
            "tombstones":[{"library":"retained","id":"purged-record","revision":2}],"conflicts":[],"cursor":20});
        for _ in 0..2 {
            assert!(db.apply(&response,None).unwrap_err().is::<SnapshotLimit>());
            assert_eq!(db.library("revoked").unwrap()["state"], "revoked");
            assert!(db.records("revoked").unwrap().is_empty());
            assert!(db.record("retained", "revoked-snippet").unwrap().is_none());
            assert_eq!(db.meta("conflicts").unwrap(), Some(json!([])));
            assert_eq!(db.library("purged").unwrap()["state"], "purged");
            assert_eq!(db.record("purged","purged-snippet").unwrap().unwrap()["content"], Value::Null);
            assert_eq!(db.record("retained","purged-record").unwrap().unwrap()["state"], "purged");
            assert!(db.library("new-a").is_err());
            assert_eq!(db.meta("cursor").unwrap(), Some(json!(10)));
            db.snapshot().unwrap();
        }
        db.trash_action(&json!({"type":"library","id":"local-0","library":"local-0","revision":1}), "trash").unwrap();
        db.apply(&response, None).unwrap();
        assert_eq!(db.record("new-a","confirmed-move").unwrap().unwrap()["state"], "active");
        assert!(db.record("purged","confirmed-move").unwrap().is_none());
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(20)));
    }

    #[test]
    fn destination_revocation_releases_source_of_queued_merge() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let library = |id: &str| json!({"_id":id,"name":id,"revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":format!("snippet-{id}"),"state":"active","revision":1,"content":{"version":1,"type":"plain_text","text":id}}]});
        db.apply(&json!({"libraries":[library("source"),library("destination")]}), None).unwrap();
        assert!(db.merge("source","destination").unwrap());
        assert!(db.pending_merge("source").unwrap());
        db.apply(&json!({"accessible":["source"]}),None).unwrap();
        assert_eq!(db.library("destination").unwrap()["state"], "revoked");
        assert!(!db.pending_merge("source").unwrap());
        db.editable("source").unwrap();
    }

    #[test]
    fn unchanged_saves_preserve_a_usable_base_for_the_next_edit() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let record = json!({"id":"snippet","revision":1,"state":"active","content":{"version":1,"type":"plain_text","text":"A"}});
        let remote = json!({"_id":"library","name":"Library","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[record]});
        db.apply(&json!({"libraries":[remote]}), None).unwrap();
        let initial = db.editor("Library").unwrap();
        let noop = db.edit(&initial,Some(0),Some(initial.entries[0].clone())).unwrap();
        assert_eq!(noop.revision, initial.revision);
        assert_eq!(db.pending_count().unwrap(), 0);
        let mut entry = noop.entries[0].clone();
        entry.replace = "B".into();
        db.edit(&noop,Some(0),Some(entry)).unwrap();
        assert_eq!(db.pending().unwrap()[0].1["body"]["changes"][0]["base_revision"], 1);
    }

    #[test]
    fn dropping_legacy_noop_rebuilds_its_projection_even_on_quiet_pull() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let mut record = json!({"id":"snippet","revision":1,"state":"active","content":{"version":1,"type":"plain_text","text":"A"}});
        let remote = json!({"_id":"library","name":"Library","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[record]});
        db.apply(&json!({"libraries":[remote]}), None).unwrap();
        db.queue(&json!({"kind":"edit","library":"library","body":{"operation_id":"old-native-operation","base_revision":1,"changes":[{"id":"snippet","base":record,"base_revision":1,"value":Database::sync_value(&record)}]}})).unwrap();
        record["revision"] = json!(2);
        db.put_record("library", &record).unwrap();
        db.apply(&json!({"protocol":6,"libraries":[],"accessible":["library"]}), None).unwrap();
        assert_eq!(db.pending_count().unwrap(), 0);
        let current = db.editor("Library").unwrap();
        assert_eq!(current.revisions, vec![1]);
        let mut entry = current.entries[0].clone();
        entry.replace = "B".into();
        db.edit(&current,Some(0),Some(entry)).unwrap();
        assert_eq!(db.pending().unwrap()[0].1["body"]["changes"][0]["base_revision"], 1);
    }

    #[test]
    fn old_noops_rebase_only_the_client_revision_chain() {
        for server_changed in [false,true] {
            let fixture = Fixture::new();
            let db = fixture.db();
            let record = |text: &str, revision: i64| json!({"id":"snippet","revision":revision,"state":"active","content":{"version":1,"type":"plain_text","text":text}});
            let remote = |text: &str, revision: i64| json!({"_id":"library","name":"Library","revision":revision,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[record(text,revision)]});
            db.apply(&json!({"libraries":[remote("A",1)]}), None).unwrap();
            for (base, value, revision) in [("A","A",1),("A","B",2),("B","C",3)] {
                db.queue(&json!({"kind":"edit","library":"library","body":{"operation_id":format!("native-operation-{revision}"),"base_revision":revision,"changes":[{"id":"snippet","base":record(base,revision),"base_revision":revision,"value":Database::sync_value(&record(value,revision+1))}]}})).unwrap();
            }
            db.queue(&json!({"kind":"personal","library":"library","snippet":"snippet","body":{"operation_id":"personal-operation","base_revision":4,"trigger":"mine"}})).unwrap();
            let pulled = if server_changed { remote("Remote",2) } else { remote("A",1) };
            db.apply(&json!({"protocol":6,"libraries":[pulled],"accessible":["library"]}), None).unwrap();
            let pending = db.pending().unwrap();
            assert_eq!(pending.len(), 3);
            assert_eq!(pending[2].1["body"]["base_revision"], 4);
            assert_eq!(pending[0].1["body"]["changes"][0]["base_revision"], 1);
            assert_eq!(pending[1].1["body"]["changes"][0]["base_revision"], 2);
            assert_eq!(pending[0].1["body"]["base_revision"], 1);
            assert_eq!(db.editor("Library").unwrap().entries[0].replace, "C");
        }
    }

    #[test]
    fn sync_names_skip_all_occupied_suffixes_and_stay_stable() {
        let directory=tempfile::tempdir().unwrap();let db=super::Database::open(directory.path()).unwrap();let id="0123456789abcdef01234567";
        for name in ["Team".to_owned(),format!("Team [{id}]"),format!("Team [{id}-2]")] {db.import(&name,"matches: []").unwrap();}
        let mut remote=serde_json::json!({"_id":id,"name":"Team","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]});
        for _ in 0..2 {db.apply(&serde_json::json!({"libraries":[remote.clone()]}),None).unwrap();let file=db.editor(&format!("Team [{id}-3]")).unwrap();assert_eq!(file.id,id);assert_eq!(db.libraries().unwrap().len(),4);}
        remote["name"]=serde_json::json!("Renamed");db.apply(&serde_json::json!({"libraries":[remote]}),None).unwrap();assert_eq!(db.editor("Renamed").unwrap().id,id);
    }
    #[test]
    fn idle_sync_keeps_search_index_and_migrates_legacy_metadata_triggers() {
        let directory=tempfile::tempdir().unwrap();let db=super::Database::open(directory.path()).unwrap();
        db.import("Library","matches: [{trigger: abc, replace: Searchable}]").unwrap();
        db.set_meta("personal_abbreviations",&serde_json::json!([])).unwrap();db.search_index().unwrap();
        db.connection.execute_batch("DROP TRIGGER search_dirty_personal_INSERT; DROP TRIGGER search_dirty_personal_UPDATE; DROP TRIGGER search_dirty_personal_DELETE; CREATE TRIGGER search_dirty_meta_UPDATE AFTER UPDATE ON meta BEGIN UPDATE search_state SET version=version+1 WHERE id=1; END;").unwrap();
        db.search_index().unwrap();
        let version=||db.connection.query_row("SELECT version FROM search_state",[],|row|row.get::<_,i64>(0)).unwrap();let before=version();
        for cursor in [1,1,2] {
            db.set_meta("statistics_identity",&serde_json::json!({"account":"one","user":"two"})).unwrap();db.set_meta("sync_protocol",&serde_json::json!(6)).unwrap();
            db.apply(&serde_json::json!({"libraries":[],"personal_abbreviations":[],"conflicts":[],"cursor":cursor,"capabilities":{"personal_abbreviations":1}}),None).unwrap();
            db.search_index().unwrap();assert_eq!(version(),before);
        }
        let personal=serde_json::json!([{"snippet":"one","trigger":"mine","revision":1}]);
        db.set_meta("personal_abbreviations",&personal).unwrap();assert!(version()>before);db.search_index().unwrap();let before=version();
        db.set_meta("personal_abbreviations",&personal).unwrap();assert_eq!(version(),before);
        db.connection.execute("DELETE FROM meta WHERE key='personal_abbreviations'",[]).unwrap();assert!(version()>before);
    }
    use super::*;
    #[test]
    fn legacy_unsafe_rich_enter_pauses_only_its_trigger_and_remains_repairable() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let file = db.import("Legacy", "matches: [{trigger: bad, replace: Placeholder}, {trigger: good, replace: Original}]").unwrap();
        let mut record = db.record(&file.id, &file.ids[0]).unwrap().unwrap();
        let markdown = "```\n{{key:enter}}\n```";
        record["content"] = json!({"version":2,"type":"rich_text","markdown":markdown,"text":""});
        db.put_record(&file.id, &record).unwrap();
        let file = db.editor("Legacy").unwrap();
        assert_eq!(file.entries[0].replace, markdown);
        let file = db.edit(&file, Some(1), Some(Fixture::entry("good","Edited"))).unwrap();
        let mut engine = typerelay_core::Engine::new(db.snapshot().unwrap());
        for c in ";bad".chars() { engine.feed(typerelay_core::Input::Character(c)); }
        assert!(engine.feed(typerelay_core::Input::Space).is_none());
        for c in ";good".chars() { engine.feed(typerelay_core::Input::Character(c)); }
        assert_eq!(engine.feed(typerelay_core::Input::Space).unwrap().text, "Edited");
        let unsafe_entry = file.entries[0].clone();
        assert!(db.edit(&file, Some(0), Some(unsafe_entry.clone())).is_err());
        let destination = db.create("Other").unwrap();
        assert!(db.edit_move(&file, 0, unsafe_entry.clone(), &destination.id).is_err());
        let fixed = Match { replace: "Before\n{{key:enter}}\nAfter".into(), ..unsafe_entry };
        db.edit(&file, Some(0), Some(fixed)).unwrap();
        assert_eq!(db.snapshot().unwrap().len(), 2);
    }
    #[test]
    fn personal_abbreviation_batch_preserves_order_revisions_and_purge_markers() {
        let fixture = Fixture::new();
        let db = fixture.db();
        db.put_record("library", &json!({"id":"purged","state":"purged","revision":1})).unwrap();
        let row = |snippet: &str, revision: i64, trigger: &str| json!({"snippet":snippet,"revision":revision,"trigger":trigger});
        let original = json!([row("a", 4, "first"), row("b", 2, "second")]);
        db.set_meta("personal_abbreviations", &original).unwrap();
        let batch = json!({"personal_abbreviations":[row("b", 3, "latest"), row("c", 1, "third"), row("purged", 3, "gone"), row("a", 3, "old"), row("c", 1, "corrected"), row("b", 2, "stale")]});
        for _ in 0..2 {
            db.apply(&batch, None).unwrap();
            assert_eq!(db.meta("personal_abbreviations").unwrap().unwrap(), json!([original[0],row("b", 3, "latest"),row("c", 1, "corrected")]));
        }
    }

    #[test]
    fn personal_abbreviations_are_offline_overlays_with_independent_revisions() {
        let fixture=Fixture::new(); let db=fixture.db();
        let file=db.import("Shared", "matches: [{trigger: tw, replace: Shared}, {trigger: other, replace: Other}]").unwrap();
        let mut library=db.library(&file.id).unwrap(); library["shared"]=json!(true); library["records"]=json!(db.records(&file.id).unwrap());
        db.apply(&json!({"libraries":[library],"capabilities":{"personal_abbreviations":1},"personal_abbreviations":[]}),None).unwrap();
        let id=&file.ids[0]; let original=db.records(&file.id).unwrap();
        let mut live=DatabaseSnapshot::open(&fixture.directory).unwrap();
        db.personal_edit(&file.id,id,Some(";mine"),0,None).unwrap();
        assert!(live.reload().unwrap().is_some());
        assert_eq!(db.records(&file.id).unwrap(),original);
        assert_eq!(db.editor("Shared").unwrap().entries[0].trigger,"tw");
        let reopened=fixture.db(); assert_eq!(reopened.personal(id).unwrap()["pending"],true);
        let mut engine=typerelay_core::Engine::new(reopened.snapshot().unwrap());
        for c in ";mine".chars() { engine.feed(typerelay_core::Input::Character(c)); }
        assert_eq!(engine.feed(typerelay_core::Input::Space).unwrap().text,"Shared");
        for c in ";tw".chars() { engine.feed(typerelay_core::Input::Character(c)); }
        assert!(engine.feed(typerelay_core::Input::Space).is_none());
        let (seq,operation)=db.pending().unwrap().remove(0);
        db.apply(&json!({"personal_abbreviations":[{"snippet":id,"trigger":"mine","revision":1,"conflicts":[]}]}),Some((seq,&operation))).unwrap();
        assert!(db.pending().unwrap().is_empty());
        db.apply(&json!({"personal_abbreviations":[{"snippet":id,"trigger":"stale","revision":0,"conflicts":[]}]}),None).unwrap();
        assert_eq!(db.personal(id).unwrap()["trigger"],"mine");
        assert!(db.personal_edit(&file.id,id,Some("other"),1,None).is_err());
        db.personal_edit(&file.id,id,None,1,None).unwrap();
        assert_eq!(db.effective_records(&file.id).unwrap()[0]["effective_trigger"],"tw");
    }
    #[test]
    fn editor_libraries_scan_each_active_library_once_and_keep_local_metadata_and_overrides() {
        let fixture = Fixture::new(); let db = fixture.db();
        let local = db.import("Local", "matches: [{trigger: alias, replace: Local}]").unwrap();
        let remote = json!({"_id":"team","name":"Team","revision":42,"state":"active","shared":true,"permissions":{"read":true,"edit":false},"records":[{"id":"a","state":"active","trigger":"original","revision":1,"content":{"version":1,"type":"plain_text","text":"Shared"}}]});
        db.apply(&json!({"libraries":[remote],"personal_abbreviations":[{"snippet":"a","trigger":"alias","revision":1}]}),None).unwrap();
        db.connection.execute("UPDATE libraries SET name='A team',version=17 WHERE id='team'", []).unwrap();
        db.record_scans.set(0);
        let libraries = db.editor_libraries().unwrap();
        assert_eq!(db.record_scans.get(),2);
        assert_eq!(libraries.len(),2);
        let (team, records) = &libraries[0];
        assert_eq!(team["name"],"A team");
        assert_eq!(team["editor_revision"],17);
        assert_eq!(team["revision"],42);
        assert_eq!(team["synced"],true);
        assert_eq!(records[0]["trigger"],"original");
        assert_eq!(records[0]["effective_trigger"],"alias");
        assert_eq!(records[0]["abbreviation_collision"],true);
        assert_eq!(libraries[1].0["_id"],local.id);
        assert_eq!(libraries[1].0["synced"],false);
        assert_eq!(libraries[1].1[0]["abbreviation_collision"],true);
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.read',json('false')) WHERE id='team'", []).unwrap();
        let visible = db.editor_libraries().unwrap();
        assert_eq!(visible.len(),1);
        assert_eq!(visible[0].1[0]["abbreviation_collision"],true);
    }
    #[test]
    fn personal_collision_preserves_search_and_content_and_suspends_only_automatic_matching() {
        let fixture=Fixture::new(); let db=fixture.db();
        let file=db.import("Shared", "matches: [{trigger: tw, replace: Shared}, {trigger: other, replace: Other}]").unwrap();
        let mut library=db.library(&file.id).unwrap(); library["shared"]=json!(true); library["records"]=json!(db.records(&file.id).unwrap());
        let id=&file.ids[0];
        db.apply(&json!({"libraries":[library],"personal_abbreviations":[{"snippet":id,"trigger":"other","revision":1,"conflicts":[]}]}),None).unwrap();
        assert!(db.snapshot().unwrap().is_empty());
        assert_eq!(crate::panel::Panel::search(&fixture.directory,"other", None).unwrap().len(),2);
        assert_eq!(db.records(&file.id).unwrap()[0]["content"]["text"],"Shared");
        library["permissions"]["edit"]=json!(false);
        db.apply(&json!({"libraries":[library]}),None).unwrap();
        assert_eq!(db.effective_records(&file.id).unwrap()[0]["effective_trigger"],"other");
        assert!(db.personal_edit(&file.id,id,None,1,None).is_err());
        library["shared"]=json!(false);
        db.apply(&json!({"libraries":[library]}),None).unwrap();
        assert_eq!(db.snapshot().unwrap().len(),2);
        assert_eq!(db.effective_records(&file.id).unwrap()[0]["effective_trigger"],"tw");
        library["shared"]=json!(true);
        db.apply(&json!({"libraries":[library]}),None).unwrap();
        assert!(db.snapshot().unwrap().is_empty());
        db.apply(&json!({"tombstones":[{"library":file.id,"id":id,"revision":2}]}),None).unwrap();
        assert_eq!(db.personal(id).unwrap()["revision"],0);
        assert_eq!(db.snapshot().unwrap().len(),1);
    }
    #[test]
    fn restore_with_a_reused_trigger_stays_queued_without_overwriting_the_server_record() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let row = |id: &str, state: &str| json!({"id":id,"trigger":"brb","content":{"version":1,"type":"plain_text","text":id},"revision":1,"state":state});
        let mut response = json!({"protocol":6,"cursor":1,"libraries":[{"_id":"shared","name":"Shared","revision":1,"state":"active","permissions":{"read":true,"edit":true},"records":[row("old","trashed")]}]});
        db.apply(&response, None).unwrap();
        db.trash_action(&json!({"type":"snippet","library":"shared","id":"old","revision":1}), "restore").unwrap();
        let pending = db.pending().unwrap();
        response["cursor"] = json!(2);
        response["libraries"][0]["revision"] = json!(2);
        response["libraries"][0]["records"].as_array_mut().unwrap().push(row("new", "active"));
        db.apply_pull(&response, &Value::Null).unwrap();
        assert_eq!(db.pending().unwrap(), pending);
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(2)));
        assert_eq!(db.record("shared", "old").unwrap().unwrap()["state"], "trashed");
        assert_eq!(db.editor("Shared").unwrap().ids, ["new"]);
        db.record_failed_operation(&pending[0].1, "Trigger taken").unwrap();
        assert_eq!(db.recovery().unwrap()[0]["data"]["body"]["target"]["id"], "old");
    }

    #[test]
    fn combined_growth_keeps_only_fitting_projections_and_preserves_the_edit_for_recovery() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let row = |id: &str, size: usize| json!({"id":id,"trigger":id,"content":{"version":1,"type":"plain_text","text":"x".repeat(size)},"revision":1,"state":"active"});
        let records = (0..16).map(|i| row(&format!("s{i}"), 980 * 1024 / 16)).collect::<Vec<_>>();
        let mut response = json!({"protocol":6,"cursor":1,"libraries":[{"_id":"shared","name":"Shared","revision":1,"state":"active","permissions":{"read":true,"edit":true},"records":records}]});
        db.apply(&response, None).unwrap();
        let text = "l".repeat(40 * 1024);
        let file = db.edit(&db.editor("Shared").unwrap(), None, Some(Fixture::entry("local", &text))).unwrap();
        db.edit(&file, None, Some(Fixture::entry("small", "Keep this"))).unwrap();
        let pending = db.pending().unwrap();
        response["cursor"] = json!(2);
        response["libraries"][0]["revision"] = json!(2);
        response["libraries"][0]["records"].as_array_mut().unwrap().push(row("remote", 40 * 1024));
        db.apply_pull(&response, &Value::Null).unwrap();
        assert_eq!(db.pending().unwrap(), pending);
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(2)));
        let file = db.editor("Shared").unwrap();
        assert!(file.entries.iter().any(|entry| entry.trigger == "remote"));
        assert!(file.entries.iter().any(|entry| entry.trigger == "small"));
        assert!(!file.entries.iter().any(|entry| entry.trigger == "local"));
        db.record_failed_operation(&pending[0].1, "Too large").unwrap();
        assert_eq!(db.recovery().unwrap()[0]["data"]["value"]["content"]["text"], text);

        response["cursor"] = json!(3);
        response["libraries"][0]["records"].as_array_mut().unwrap().push(row("oversize", 40 * 1024));
        assert!(db.apply_pull(&response, &Value::Null).unwrap_err().is::<SnapshotLimit>());
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(2)));
        assert_eq!(db.pending().unwrap(), pending);
    }

    #[test]
    fn pending_shrink_or_delete_cannot_hide_an_oversized_server_library() {
        let records = (0..16).map(|i| json!({"id":format!("s{i}"),"trigger":format!("s{i}"),"content":{"version":1,"type":"plain_text","text":"x".repeat(64000)},"revision":1,"state":"active"})).collect::<Vec<_>>();
        let initial = json!({"protocol":6,"cursor":1,"libraries":[{"_id":"shared","name":"Shared","revision":1,"state":"active","permissions":{"read":true,"edit":true},"records":records}]});
        let mut oversized = initial.clone();
        oversized["cursor"] = json!(2);
        oversized["libraries"][0]["revision"] = json!(2);
        oversized["libraries"][0]["records"].as_array_mut().unwrap().push(json!({"id":"new","trigger":"new","content":{"version":1,"type":"plain_text","text":"y".repeat(40000)},"revision":1,"state":"active"}));
        for change in [Some(Fixture::entry("s0", "Short")), None] {
            let fixture = Fixture::new();
            let db = fixture.db();
            db.apply(&initial, None).unwrap();
            let edited = db.edit(&db.editor("Shared").unwrap(), Some(0), change).unwrap();
            let pending = db.pending().unwrap();
            assert!(db.apply_pull(&oversized, &Value::Null).unwrap_err().is::<SnapshotLimit>());
            assert_eq!(db.meta("cursor").unwrap(), Some(json!(1)));
            assert_eq!(db.pending().unwrap(), pending);
            assert_eq!(db.editor("Shared").unwrap().entries, edited.entries);
        }
    }

    #[test]
    fn write_receipts_preserve_unrelated_conflicts_until_the_next_pull() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let conflicts = json!([{"_id":"one","library":"shared"},{"_id":"two","library":"shared"}]);
        let remote = json!({"_id":"shared","name":"Shared","revision":1,"state":"active","permissions":{"read":true,"edit":true},"records":[]});
        db.apply(&json!({"protocol":6,"libraries":[remote],"conflicts":conflicts}), None).unwrap();
        db.edit(&db.editor("Shared").unwrap(), None, Some(Fixture::entry("other", "Written"))).unwrap();
        let (seq, operation) = db.next_pending().unwrap().unwrap();
        db.apply(&json!({"library":remote,"conflicts":[]}), Some((seq,&operation))).unwrap();
        assert_eq!(db.meta("conflicts").unwrap(), Some(conflicts));
        db.apply(&json!({"library":remote,"conflicts":[],"resolved":"one"}), None).unwrap();
        assert_eq!(db.meta("conflicts").unwrap(), Some(json!([{"_id":"two","library":"shared"}])));
        db.apply(&json!({"protocol":6,"libraries":[],"conflicts":[]}), None).unwrap();
        assert_eq!(db.meta("conflicts").unwrap(), Some(json!([])));
    }

    #[test]
    fn incoming_trigger_does_not_block_upload_of_a_pending_edit_in_the_same_library() {
        let fixture = Fixture::new(); let db = fixture.db();
        let row = |id: &str, trigger: &str| json!({"id":id,"trigger":trigger,"title":"","content":{"version":1,"type":"plain_text","text":"Server"},"revision":1,"state":"active","position":0});
        let mut response = json!({"libraries":[{"_id":"shared","name":"Shared","revision":1,"state":"active","shared":true,"permissions":{"read":true,"edit":true},"records":[row("first","old")]}],"capabilities":{"personal_abbreviations":1},"personal_abbreviations":[{"snippet":"first","revision":1,"trigger":"mine"}]});
        db.apply(&response, None).unwrap();
        db.edit(&db.editor("Shared").unwrap(), Some(0), Some(Fixture::entry("taken", "Offline"))).unwrap();
        let pending = db.pending().unwrap();
        response["libraries"][0]["revision"] = json!(2);
        response["libraries"][0]["records"].as_array_mut().unwrap().push(row("other", "taken"));
        db.apply(&response, None).unwrap();
        assert_eq!(db.snapshot().unwrap().len(), 2);
        assert_eq!(db.pending().unwrap(), pending);
        assert_eq!(pending[0].1["body"]["changes"][0]["value"]["content"]["text"], "Offline");
        assert_eq!(db.record("shared", "first").unwrap().unwrap()["trigger"], "old");

        response["libraries"][0]["revision"] = json!(3);
        response["libraries"][0]["records"][0]["state"] = json!("trashed");
        db.apply(&response, None).unwrap();
        assert_eq!(db.recovery().unwrap()[0]["data"]["content"]["text"], "Offline");
    }
    #[test]
    fn shared_download_collisions_do_not_block_sync_and_an_override_can_disambiguate() {
        let fixture=Fixture::new(); let db=fixture.db();
        let library=|id:&str,name:&str|json!({"_id":id,"name":name,"shared":true,"state":"active","revision":1,"permissions":{"read":true,"edit":true},"records":[{"id":format!("{id}-snippet"),"trigger":"same","title":name,"content":{"version":1,"type":"plain_text","text":name},"revision":1,"state":"active","position":0}]});
        db.apply(&json!({"libraries":[library("first","First"),library("second","Second")],"capabilities":{"personal_abbreviations":1},"personal_abbreviations":[]}),None).unwrap();
        assert!(db.snapshot().unwrap().is_empty());
        assert_eq!(crate::panel::Panel::search(&fixture.directory,"same", None).unwrap().len(),2);
        db.personal_edit("first","first-snippet",Some("mine"),0,None).unwrap();
        assert_eq!(db.snapshot().unwrap().len(),2);
        assert_eq!(db.records("first").unwrap()[0]["trigger"],"same");
    }
    #[test]
    fn unrelated_edits_survive_downloaded_collisions_without_adding_duplicates() {
        let fixture = Fixture::new(); let db = fixture.db();
        let library = |id: &str, name: &str| json!({"_id":id,"name":name,"shared":true,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":format!("{id}-snippet"),"trigger":"same","title":name,"content":{"version":1,"type":"plain_text","text":name},"revision":1,"state":"active","position":0}]});
        db.apply(&json!({"libraries":[library("first","First"),library("second","Second")]}), None).unwrap();
        assert!(db.merge("first","second").unwrap_err().to_string().contains("Duplicate trigger"));
        assert!(!db.pending_merge("first").unwrap());
        let original_first = db.records("first").unwrap()[0].clone(); let original_second = db.records("second").unwrap()[0].clone();
        let file = db.editor("First").unwrap();
        let mut edited = file.entries[0].clone(); edited.replace = "Edited body".into();
        let file = db.edit(&file, Some(0), Some(edited)).unwrap();
        assert_eq!(db.records("first").unwrap()[0]["id"], original_first["id"]); assert_eq!(db.records("first").unwrap()[0]["content"]["text"], "Edited body");
        let original_first = db.records("first").unwrap()[0].clone();
        let file = db.edit(&file, None, Some(Fixture::entry("", "Local draft"))).unwrap();
        let file = db.edit(&file, None, Some(Fixture::entry("", "Another copy"))).unwrap();
        assert_eq!(file.entries.len(), 3); assert_eq!(file.entries.iter().filter(|entry| entry.trigger.is_empty()).count(), 2);
        assert_eq!(db.records("first").unwrap()[0], original_first); assert_eq!(db.records("second").unwrap()[0], original_second);
        assert!(db.snapshot().unwrap().is_empty());
        let file = db.edit(&file, None, Some(Fixture::entry("unique", "New abbreviation"))).unwrap();
        assert_eq!(db.snapshot().unwrap().len(), 1);
        assert!(db.edit(&file, Some(3), Some(Fixture::entry("same", "Changed duplicate"))).is_err());
        let unique_id = file.ids[3].clone();
        db.edit(&file, Some(3), None).unwrap();
        let target = db.trash().unwrap().into_iter().find(|target| target["id"] == unique_id).unwrap();
        db.trash_action(&target, "restore").unwrap(); assert_eq!(db.snapshot().unwrap().len(), 1);
        let restored = db.editor("First").unwrap(); db.edit(&restored, Some(3), None).unwrap();
        let file = db.editor("First").unwrap();
        assert_eq!(file.entries.len(), 3); assert!(db.snapshot().unwrap().is_empty());
        assert!(db.edit(&file, None, Some(Fixture::entry("same", "Duplicate"))).is_err());
        assert_eq!(db.editor("First").unwrap().entries, file.entries);

        let destination = db.create("Destination").unwrap();
        let source = db.import("Source","matches: [{trigger: move, replace: One}, {trigger: trash, replace: Two}, {trigger: keep, replace: Three}, {trigger: bulk, replace: Four}]").unwrap();
        assert!(db.import("Duplicate","matches: [{trigger: same, replace: Bad}]").is_err());
        assert!(db.edit_move(&source,0,Fixture::entry("same","Bad"),&destination.id).is_err());
        let source = db.edit_move(&source,0,Fixture::entry("edited","Edited"),&destination.id).unwrap();
        let items = db.batch_items(&source,&source.ids[..1]).unwrap();
        db.batch(&source.id,None,&items).unwrap();
        let source = db.editor("Source").unwrap();
        db.batch(&source.id,Some(&destination.id),&db.batch_items(&source,&source.ids[1..]).unwrap()).unwrap();
        assert!(!db.merge(&source.id,&destination.id).unwrap());
        assert_eq!(db.editor("Destination").unwrap().entries.len(),3);
        assert_eq!(db.snapshot().unwrap().len(),3);
    }
    #[test]
    fn library_restore_ignores_unrelated_collisions_but_rolls_back_a_new_collision() {
        let fixture = Fixture::new(); let db = fixture.db();
        let library = |id: &str, trigger: &str| {
            let mut library = json!({"_id":id,"name":id,"shared":true,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":format!("{id}-snippet"),"trigger":trigger,"content":{"version":1,"type":"plain_text","text":id},"revision":1,"state":"active","position":0}]});
            if id == "restored" { library["records"].as_array_mut().unwrap().push(json!({"id":"restored-other","trigger":"second-unique","content":{"version":1,"type":"plain_text","text":"Second restored child"},"revision":1,"state":"active","position":1})); }
            library
        };
        db.apply(&json!({"libraries":[library("first","same"),library("second","same"),library("restored","unique")]}), None).unwrap();
        let target = |revision| json!({"type":"library","id":"restored","library":"restored","revision":revision});
        db.trash_action(&target(1), "trash").unwrap();
        let trashed = db.trash().unwrap().into_iter().find(|target| target["id"] == "restored").unwrap();
        db.trash_action(&trashed, "restore").unwrap(); assert_eq!(db.snapshot().unwrap().len(), 2);
        db.trash_action(&target(3), "trash").unwrap();
        db.apply(&json!({"libraries":[library("collision","unique")]}), None).unwrap();
        let before = db.library("restored").unwrap(); let records = db.records("restored").unwrap(); let pending = db.pending().unwrap();
        assert!(db.trash_action(&target(4), "restore").is_err());
        assert_eq!(db.library("restored").unwrap(), before); assert_eq!(db.records("restored").unwrap(), records); assert_eq!(db.pending().unwrap(), pending);
    }
    #[test]
    fn malformed_recovery_cannot_claim_to_export_missing_images() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let id = db.recover("library", Some("snippet"), &json!({"content":{"version":2,"type":"rich_text","markdown":"No image","assets":["missing"]}}), "Rejected").unwrap();
        let path = fixture.directory.join("Recovery.typerelay.zip");
        assert!(db.export_recovery(&id, &path).is_err());
        assert!(!path.exists());
        assert!(crate::panel::Panel::dismiss_recovery(&fixture.directory, &id).is_err());
    }
    #[test]
    fn first_reload_observes_a_commit_during_startup() {
        let fixture = Fixture::new();
        let peer = fixture.db();
        let mut startup = DatabaseSnapshot::initial(fixture.db(), |db| {
            let initial = db.snapshot()?;
            peer.import("Updated", "matches: [{trigger: hello, replace: Hello}]")?;
            Ok(initial)
        }).unwrap();
        assert!(startup.snapshot.is_empty());
        assert_eq!(startup.reload().unwrap().unwrap().len(), 1);
        assert!(startup.reload().unwrap().is_none());
    }
    #[test]
    fn watcher_publishes_changed_snapshots_off_thread() {
        let fixture=Fixture::new(); let db=fixture.db(); db.import("One", "matches: [{trigger: one, replace: First}]").unwrap();
        let (snapshot, reloads)=DatabaseSnapshot::open(&fixture.directory).unwrap().watch(); assert_eq!(snapshot.len(),1);
        db.import("Two", "matches: [{trigger: two, replace: Second}]").unwrap();
        let deadline=std::time::Instant::now()+StdDuration::from_secs(5); let mut received=None;
        while received.is_none() && std::time::Instant::now()<deadline { received=reloads.try_recv(); std::thread::sleep(StdDuration::from_millis(20)); }
        assert_eq!(received.unwrap().unwrap().len(),2); std::thread::sleep(StdDuration::from_millis(1100)); assert!(reloads.try_recv().is_none());
        let (sender, receiver)=std::sync::mpsc::channel(); drop(Watcher::spawn(move || { let _=sender.send(()); Some(()) })); std::thread::sleep(StdDuration::from_millis(1200)); assert!(receiver.try_iter().count()<=1); assert!(receiver.recv_timeout(StdDuration::from_secs(1)).is_err());
    }
    struct Fixture { _temp: tempfile::TempDir, directory: PathBuf }
    impl Fixture {
        fn new() -> Self { let temp = tempfile::tempdir().unwrap(); let directory = temp.path().join("snippets"); fs::create_dir_all(&directory).unwrap(); Self { _temp: temp, directory } }
        fn db(&self) -> Database { Database::open(&self.directory).unwrap() }
        fn entry(trigger: &str, text: &str) -> Match { Match { variables: Default::default(), trigger: trigger.into(), replace: text.into(), ..Match::default() } }
    }
    #[test]
    fn oldest_pending_reads_one_row_in_transaction_order() {
        let fixture = Fixture::new(); let db = fixture.db();
        assert!(!db.has_pending().unwrap());
        assert!(db.next_pending().unwrap().is_none());
        let transaction = db.connection.unchecked_transaction().unwrap();
        let first = json!({"kind":"create"});
        db.queue(&first).unwrap();
        db.connection.execute("INSERT INTO outbox(operation) VALUES('invalid JSON')", []).unwrap();
        assert!(db.has_pending().unwrap());
        assert_eq!(db.pending_count().unwrap(), 2);
        let (seq, operation) = db.next_pending().unwrap().unwrap();
        assert_eq!(operation, first);
        db.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq]).unwrap();
        assert!(db.has_pending().unwrap());
        assert!(db.next_pending().is_err());
        transaction.rollback().unwrap();
        assert!(!db.has_pending().unwrap());
        assert!(db.next_pending().unwrap().is_none());
    }
    #[test]
    fn code_optional_trigger_roundtrip_move_and_trash() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.create("Code").unwrap();
        let entry = Match { variables: Default::default(), trigger: String::new(), title: "Example".into(), kind: "code".into(), language: "RustLexer".into(), replace: "\t  {{ λ }}  \n$|$\n\n".into() };
        let file = db.edit(&file, None, Some(entry.clone())).unwrap();
        let file = db.edit(&file, None, Some(entry.clone())).unwrap();
        assert!(db.snapshot().unwrap().is_empty());
        assert_eq!(file.search("example").len(), 2);
        let yaml = Bridge::export(&file.entries).unwrap();
        let decoded: Document = serde_saphyr::from_str(&yaml).unwrap();
        assert_eq!(decoded.matches, file.entries);
        let mut activated = entry.clone(); activated.trigger = "code".into();
        let file = db.edit(&file, Some(0), Some(activated.clone())).unwrap();
        let mut engine = typerelay_core::Engine::new(db.snapshot().unwrap());
        for c in ";code".chars() { engine.feed(typerelay_core::Input::Character(c)); }
        assert_eq!(engine.feed(typerelay_core::Input::Space).unwrap().text, entry.replace);
        let destination = db.create("Destination").unwrap();
        db.edit_move(&file, 0, activated.clone(), &destination.id).unwrap();
        let destination = db.editor("Destination").unwrap();
        assert_eq!(destination.entries[0], activated);
        db.edit(&destination, Some(0), None).unwrap();
        let target = db.trash().unwrap().into_iter().find(|row|row["type"] == "snippet").unwrap();
        db.trash_action(&target, "restore").unwrap();
        assert_eq!(db.editor("Destination").unwrap().entries[0], activated);
    }
    #[test]
    fn managed_yaml_metadata_survives_migration_and_the_first_pull() {
        let fixture = Fixture::new();
        let sync = fixture.directory.parent().unwrap().join("sync");
        fs::create_dir_all(&sync).unwrap();
        let source = r#"matches:
- {trigger: named, title: Greeting, replace: Hello}
- {trigger: styled, type: rich_text, replace: Hello}
- {trigger: lang, type: code, language: rust, replace: Hello}
- {trigger: field, type: template, replace: 'Hello {{name}}', variables: {name: {default: Friend}}}
- {trigger: same, replace: "One\nTwo"}
"#;
        fs::write(fixture.directory.join("mine.yml"), source).unwrap();
        let snippets = json!([
            {"id":"a","revision":3,"trigger":"named","replace":"Hello"},
            {"id":"b","revision":3,"trigger":"styled","replace":"Hello"},
            {"id":"c","revision":3,"trigger":"lang","replace":"Hello","type":"code","language":"go"},
            {"id":"d","revision":3,"trigger":"field","replace":"Hello {{name}}","type":"template","variables":{"name":{"default":"Guest"}}},
            {"id":"e","revision":3,"trigger":"same","replace":"One\r\nTwo","title":null}
        ]);
        let mut library = json!({"_id":"remote","name":"mine.yml","revision":5,"permissions":{"read":true,"edit":true},"snippets":snippets});
        fs::write(sync.join("state.json"), json!({"files":{"remote":{"filename":"mine.yml","library":library}}}).to_string()).unwrap();
        let db = fixture.db();
        let pending = db.pending().unwrap();
        let changes = pending[0].1["body"]["changes"].as_array().unwrap();
        assert_eq!(changes.len(), 4);
        let document: Document = serde_saphyr::from_str(source).unwrap();
        for (index, change) in changes.iter().enumerate() {
            assert_eq!(change["id"], snippets[index]["id"]);
            assert_eq!(change["base_revision"], 3);
            assert_eq!(change["value"], document.matches[index].value());
        }
        library["state"] = json!("active");
        library["records"] = Value::Array(snippets.as_array().unwrap().iter().map(|entry| json!({"id":entry["id"],"state":"active","revision":3,"trigger":entry["trigger"],"content":{"version":1,"type":"plain_text","text":entry["replace"]}})).collect());
        db.apply(&json!({"protocol":6,"libraries":[library],"accessible":["remote"]}), None).unwrap();
        for change in changes {
            let stored = db.record("remote", change["id"].as_str().unwrap()).unwrap().unwrap();
            assert_eq!(stored["title"], change["value"]["title"]);
            assert_eq!(stored["content"], change["value"]["content"]);
        }
    }

    #[test]
    fn migration_rejects_new_duplicates_across_yaml_files() {
        let fixture = Fixture::new();
        for name in ["a.yml","b.yml"] { fs::write(fixture.directory.join(name),"matches: [{trigger: same, replace: Text}]").unwrap(); }
        assert!(Database::open(&fixture.directory).is_err());
        fs::remove_file(fixture.directory.join("b.yml")).unwrap();
        assert_eq!(fixture.db().snapshot().unwrap().len(),1);
    }
    #[test]
    fn yaml_import_is_once_export_is_derived_and_multiline_is_exact() {
        let fixture = Fixture::new();
        let original = "# old comments\nmatches:\n- trigger: naf\n  replace: |+\n    Sincerely,\n    Nitai\n\n";
        fs::write(fixture.directory.join("mine.yml"), original).unwrap();
        let db = fixture.db();
        let file = db.editor("mine.yml").unwrap();
        assert_eq!(file.entries[0].replace, "Sincerely,\nNitai\n\n");
        assert!(!fixture.directory.join("mine.yml").exists());
        let backup = db.meta("migration_backup").unwrap().unwrap();
        assert_eq!(fs::read_to_string(PathBuf::from(backup.as_str().unwrap()).join("mine.yml")).unwrap(), original);
        db.export("mine.yml", &fixture.directory.join("export.yml")).unwrap();
        assert!(fs::read_to_string(fixture.directory.join("export.yml")).unwrap().starts_with(Bridge::HEADER));
        fs::write(fixture.directory.join("export.yml"), "matches: [{trigger: hacked, replace: Ignore}]").unwrap();
        let reopened = fixture.db();
        assert_eq!(reopened.names().unwrap(), vec!["mine.yml"]);
        assert_eq!(reopened.snapshot().unwrap().len(), 1);
        assert_eq!(reopened.editor("mine.yml").unwrap().entries, file.entries);
    }
    #[test]
    fn atomic_import_duplicate_rejection_and_stale_editor_keep_data() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.create("Personal").unwrap();
        db.edit(&file, None, Some(Fixture::entry("hi", "One\nTwo\t\n"))).unwrap();
        let saved = db.edit(&file, None, Some(Fixture::entry("old", "Unrelated addition"))).unwrap();
        let stale = saved.clone();
        let saved = db.edit(&saved, Some(0), Some(Fixture::entry("hi", "New version"))).unwrap();
        assert!(db.edit(&stale, Some(0), Some(Fixture::entry("hi", "Stale"))).is_err());
        assert!(db.import("Collision", "matches: [{trigger: unique, replace: A}, {trigger: hi, replace: B}]").is_err());
        assert_eq!(db.names().unwrap(), vec!["Personal"]);
        assert_eq!(db.editor("Personal").unwrap().entries, saved.entries);
    }
    #[test]
    fn library_restore_does_not_restore_independently_trashed_snippets() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.create("Team").unwrap();
        let file = db.edit(&file, None, Some(Fixture::entry("a", "A"))).unwrap();
        let file = db.edit(&file, None, Some(Fixture::entry("b", "B"))).unwrap();
        let file = db.edit(&file, Some(0), None).unwrap();
        let library = db.library(&file.id).unwrap();
        db.trash_action(&json!({"type":"library","id":file.id,"library":file.id,"revision":library["revision"]}), "trash").unwrap();
        assert_eq!(db.snapshot().unwrap().len(), 0);
        assert_eq!(db.trash().unwrap().len(), 1);
        db.trash_action(&db.trash().unwrap()[0], "restore").unwrap();
        assert_eq!(db.snapshot().unwrap().len(), 1);
        assert_eq!(db.trash().unwrap().len(), 1);
        assert_eq!(db.editor("Team").unwrap().entries[0].trigger, "b");
    }
    #[test]
    fn restore_collisions_and_stale_empty_requests_never_delete_active_records() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.create("One").unwrap();
        let file = db.edit(&file, None, Some(Fixture::entry("same", "Original"))).unwrap();
        db.edit(&file, Some(0), None).unwrap();
        let target = db.trash().unwrap()[0].clone();
        let other = db.create("Two").unwrap();
        let other = db.edit(&other, None, Some(Fixture::entry("same", "Other"))).unwrap();
        assert!(db.trash_action(&target, "restore").is_err());
        db.edit(&other, Some(0), None).unwrap();
        db.trash_action(&target, "restore").unwrap();
        assert!(db.empty(&[target]).is_err());
        assert_eq!(db.editor("One").unwrap().entries[0].replace, "Original");
    }
    #[test]
    fn expiry_and_purge_scrub_content_but_keep_identity() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.create("Local").unwrap();
        let file = db.edit(&file, None, Some(Fixture::entry("gone", "Sensitive old content"))).unwrap();
        let id = file.ids[0].clone();
        db.edit(&file, Some(0), None).unwrap();
        let target = db.trash().unwrap()[0].clone();
        db.connection.execute("UPDATE snippets SET data=json_set(data,'$.expires_at',?1)", [(Utc::now()-Duration::days(31)).to_rfc3339()]).unwrap();
        assert!(db.trash_action(&target, "restore").is_err());
        db.cleanup().unwrap();
        let record = &db.records(&file.id).unwrap()[0];
        assert_eq!(record["id"], id);
        assert_eq!(record["state"], "purged");
        assert!(record.get("content").is_none());
        assert!(db.trash().unwrap().is_empty());
    }
    #[test]
    fn offline_outbox_and_snapshot_updates_are_atomic() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.create("Offline").unwrap();
        let file = db.edit(&file, None, Some(Fixture::entry("a", "Initial"))).unwrap();
        db.enroll("Offline").unwrap();
        let pending = db.pending().unwrap();
        assert_eq!(pending[0].1["kind"], "create");
        let remote = json!({"_id":"0123456789abcdef01234567","name":"Offline","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":db.records(&file.id).unwrap()});
        db.apply(&json!({"library":remote}), Some((pending[0].0, &pending[0].1))).unwrap();
        let mut snapshot = DatabaseSnapshot::open(&fixture.directory).unwrap();
        let file = db.editor("Offline").unwrap();
        db.edit(&file, Some(0), Some(Fixture::entry("a", "Offline edit"))).unwrap();
        assert_eq!(db.pending().unwrap().len(), 1);
        assert!(snapshot.reload().unwrap().is_some());
        // A server snapshot does not discard the local pending edit.
        db.apply(&json!({"protocol":2,"cursor":3,"accessible":["0123456789abcdef01234567"],"libraries":[remote]}), None).unwrap();
        assert_eq!(db.editor("Offline").unwrap().entries[0].replace, "Offline edit");
        assert_eq!(db.pending().unwrap().len(), 1);
    }
    #[test]
    fn enrollment_receipt_after_a_full_pull_remaps_local_work_once() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let file = db.import("Offline", "matches: [{trigger: one, replace: Original}, {trigger: old, replace: Deleted}]").unwrap();
        db.edit(&file, Some(1), None).unwrap();
        db.enroll("Offline").unwrap();
        let (seq, create) = db.next_pending().unwrap().unwrap();
        let edited = db.edit(&db.editor("Offline").unwrap(), Some(0), Some(Fixture::entry("one", "Later edit"))).unwrap();
        let draft = crate::drafts::Draft::new(&edited, Some(0), Fixture::entry("one", "Draft"), None);
        db.put_draft(&Value::Null, &draft, None).unwrap();
        let server = "0123456789abcdef01234567";
        let remote = json!({"_id":server,"name":"Offline","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":create["body"]["snippets"]});
        db.apply(&json!({"protocol":6,"accessible":[server],"libraries":[remote]}), None).unwrap();
        db.apply(&json!({"library":remote}), Some((seq, &create))).unwrap();
        assert_eq!(db.names().unwrap(), ["Offline"]);
        assert_eq!(db.editor_id(server).unwrap().entries, [Fixture::entry("one", "Later edit")]);
        assert_eq!(db.trash().unwrap()[0]["library"], server);
        assert_eq!(db.drafts(&Value::Null).unwrap()[0].origin_library, server);
        let pending = db.pending().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].1["kind"], "edit");
        assert_eq!(pending[0].1["library"], server);
    }

    #[test]
    fn enrollment_keeps_old_trash_in_the_original_library() {
        for legacy in [false, true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let file = db.import("Offline", "matches: [{trigger: keep, replace: Active}, {trigger: restore, replace: Restore me}, {trigger: purge, replace: Purge me}, {trigger: expired, replace: Expire me}]").unwrap();
            for index in (1..4).rev() { db.edit(&db.editor_id(&file.id).unwrap(), Some(index), None).unwrap(); }
            db.enroll("Offline").unwrap();
            if legacy {
                db.connection.execute("UPDATE outbox SET operation=json_remove(operation,'$.keeps_local_trash')", []).unwrap();
                db.connection.execute("UPDATE snippets SET data=json_remove(data,'$.local_trash')", []).unwrap();
            }
            db.apply(&json!({"accessible":[]}), None).unwrap();
            let (seq, operation) = db.next_pending().unwrap().unwrap();
            let id = "0123456789abcdef01234567";
            let remote = json!({"_id":id,"name":"Offline","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":operation["body"]["snippets"]});
            db.apply(&json!({"library":remote}), Some((seq, &operation))).unwrap();
            db.apply(&json!({"libraries":[remote],"accessible":[id]}), None).unwrap();

            let trash = db.trash().unwrap();
            assert_eq!(trash.len(), 3);
            assert!(trash.iter().all(|target| target["library"] == id));
            assert_eq!(db.names().unwrap(), ["Offline"]);
            let target = |name: &str| trash.iter().find(|target| target["name"] == name).unwrap();
            db.trash_action(target("purge"), "purge").unwrap();
            assert!(!db.has_pending().unwrap());
            assert!(db.record(id, target("purge")["id"].as_str().unwrap()).unwrap().unwrap().get("content").is_none());
            db.connection.execute("UPDATE snippets SET data=json_set(data,'$.expires_at','2000-01-01T00:00:00+00:00') WHERE id=?1", [target("expired")["id"].as_str().unwrap()]).unwrap();
            db.cleanup().unwrap();
            assert!(db.record(id, target("expired")["id"].as_str().unwrap()).unwrap().unwrap().get("content").is_none());

            db.trash_action(target("restore"), "restore").unwrap();
            let (_, restored) = db.next_pending().unwrap().unwrap();
            assert_eq!(restored["kind"], "edit");
            assert_eq!(restored["body"]["changes"][0]["id"], target("restore")["id"]);
            assert_eq!(restored["body"]["changes"][0]["base_revision"], Value::Null);
            db.apply(&json!({"libraries":[remote],"accessible":[id]}), None).unwrap();
            assert_eq!(db.editor_id(id).unwrap().entries.iter().map(|entry| entry.replace.as_str()).collect::<Vec<_>>(), ["Active", "Restore me"]);
            assert!(db.trash().unwrap().is_empty());
        }
    }
    #[test]
    fn rejected_enrollment_keeps_current_local_records_and_trash() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.import("Offline", "matches: [{trigger: keep, replace: Active}, {trigger: restore, replace: Restore me}]").unwrap();
        db.edit(&file, Some(1), None).unwrap();
        db.enroll("Offline").unwrap();
        db.apply(&json!({"accessible":[]}), None).unwrap();
        db.edit(&db.editor_id(&file.id).unwrap(), Some(0), Some(Fixture::entry("keep", "Edited after enrolling"))).unwrap();
        let (seq, operation) = db.next_pending().unwrap().unwrap();
        let transaction = db.connection.unchecked_transaction().unwrap();
        db.record_failed_operation(&operation, "Server 409: Account allows 3 libraries").unwrap();
        db.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq]).unwrap();
        transaction.commit().unwrap();

        db.apply(&json!({"accessible":[]}), None).unwrap();
        assert!(!db.synced(&file.id).unwrap());
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.editor_id(&file.id).unwrap().entries[0].replace, "Edited after enrolling");
        let trash = db.trash().unwrap();
        assert_eq!(trash.len(), 1);
        assert_eq!(trash[0]["library"], file.id);
        db.trash_action(&trash[0], "restore").unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.editor_id(&file.id).unwrap().entries.len(), 2);
        db.enroll("Offline").unwrap();
        assert_eq!(db.next_pending().unwrap().unwrap().1["body"]["snippets"].as_array().unwrap().len(), 2);
    }
    fn disconnected(db: &Database) -> (Value, Value) {
        let identity = json!({"server":"https://app.example.test","account":"team","user":"alice"});
        let response = json!({"protocol":6,"cursor":3,"accessible":["source"],"libraries":[{"_id":"source","name":"Source","revision":3,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","trigger":"one","content":{"version":1,"type":"plain_text","text":"One"},"revision":1,"state":"active","position":0}]}]});
        db.apply(&response,None).unwrap();
        db.connection.execute("UPDATE libraries SET synced=0", []).unwrap();
        let mut detached = identity.clone();
        detached["libraries"] = json!(["source"]);
        db.set_meta("detached",&json!([detached])).unwrap();
        db.set_meta("statistics_identity",&identity).unwrap();
        (identity,response)
    }

    #[test]
    fn purged_move_destination_keeps_only_surviving_edits() {
        for (edit_again, remove_source) in [(false, false), (true, false), (true, true)] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity, mut response) = disconnected(&db);
            db.apply_pull(&response, &identity).unwrap();
            db.apply(&json!({"library":{"_id":"destination","name":"Other","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]}}), None).unwrap();
            let source = db.editor("Source").unwrap();
            db.edit_move(&source, 0, Fixture::entry("one", "Edited on move"), "destination").unwrap();
            if edit_again { db.edit(&db.editor("Other").unwrap(), Some(0), Some(Fixture::entry("one", "Latest"))).unwrap(); }
            response["purged"] = json!(["destination"]);
            if remove_source {
                response["libraries"][0]["records"] = json!([]);
                response["tombstones"] = json!([{"library":"source","id":source.ids[0],"revision":2}]);
            }
            db.apply_pull(&response, &identity).unwrap();
            assert!(!db.has_pending().unwrap());
            let rows = db.recovery().unwrap();
            if remove_source { assert!(rows.is_empty()); continue; }
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["library"], "source");
            assert_eq!(rows[0]["data"]["item"]["value"]["content"]["text"], if edit_again { "Latest" } else { "Edited on move" });
            assert_eq!(db.editor("Source").unwrap().entries[0].replace, "One");
            db.apply_pull(&response, &identity).unwrap();
            assert_eq!(db.recovery().unwrap(), rows);
        }
    }

    #[test]
    fn reconnect_releases_a_trashed_moves_trigger_before_an_earlier_creation() {
        let fixture = Fixture::new(); let db = fixture.db();
        let (identity, mut response) = disconnected(&db);
        let mut destination = response["libraries"][0].clone();
        destination["_id"] = json!("destination");
        destination["name"] = json!("Other");
        destination["records"] = json!([]);
        response["libraries"].as_array_mut().unwrap().push(destination);
        response["accessible"] = json!(["source","destination"]);
        db.apply(&response,None).unwrap();
        db.connection.execute("UPDATE libraries SET synced=0",[]).unwrap();
        let mut detached = identity.clone();
        detached["libraries"] = response["accessible"].clone();
        db.set_meta("detached",&json!([detached])).unwrap();
        db.edit(&db.editor("Other").unwrap(),None,Some(Fixture::entry("temp","First"))).unwrap();
        db.edit_move(&db.editor("Source").unwrap(),0,Fixture::entry("one","One"),"destination").unwrap();
        let remaining = db.edit(&db.editor("Other").unwrap(),Some(1),None).unwrap();
        let saved = db.edit(&remaining,Some(0),Some(Fixture::entry("one","First"))).unwrap();
        db.apply_pull(&response,&identity).unwrap();
        let pending = db.pending().unwrap();
        assert_eq!(pending.len(),3);
        assert_eq!(pending[0].1["body"]["action"],"move");
        assert_eq!(pending[1].1["body"]["action"],"trash");
        assert_eq!(pending[2].1["body"]["changes"][0]["id"],saved.ids[0]);
        assert_eq!(db.editor("Other").unwrap().ids,saved.ids);
    }

    #[test]
    fn reconnect_interleaves_creations_and_moves_after_releasing_triggers() {
        let fixture = Fixture::new(); let db = fixture.db();
        let (identity, mut response) = disconnected(&db);
        let mut source = response["libraries"][0].clone();
        source["_id"] = json!("a_source");
        source["name"] = json!("Other");
        let row = |id: &str, trigger: &str, position: i64| json!({"id":id,"position":position,"state":"active","revision":1,"trigger":trigger,"content":{"version":1,"type":"plain_text","text":trigger}});
        source["records"] = json!([row("zzz","old",0),row("aaa","last",1)]);
        response["libraries"].as_array_mut().unwrap().push(source);
        response["accessible"] = json!(["a_source","source"]);
        db.apply(&response,None).unwrap();
        db.connection.execute("UPDATE libraries SET synced=0",[]).unwrap();
        let mut detached = identity.clone();
        detached["libraries"] = response["accessible"].clone();
        db.set_meta("detached",&json!([detached])).unwrap();
        let file = db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Edited"))).unwrap();
        let empty = db.edit(&file, Some(0),None).unwrap();
        db.edit(&empty,None,Some(Fixture::entry("one","First"))).unwrap();
        db.edit_move(&db.editor("Other").unwrap(),0,Fixture::entry("second","Second"),"source").unwrap();
        db.edit(&db.editor("Other").unwrap(),None,Some(Fixture::entry("old","Replacement"))).unwrap();
        db.edit(&db.editor("Source").unwrap(),None,Some(Fixture::entry("third","Third"))).unwrap();
        db.edit_move(&db.editor("Other").unwrap(),0,Fixture::entry("last","Last"),"source").unwrap();
        let expected = db.editor("Source").unwrap().ids;
        db.apply_pull(&response,&identity).unwrap();
        let pending = db.pending().unwrap();
        let writes = pending.iter().map(|(_,op)| Database::snippet_writes(op).next().unwrap()["id"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(pending[1].1["body"]["action"], "trash");
        let destination = writes.iter().copied().filter(|id| expected.iter().any(|value|value == id)).collect::<Vec<_>>();
        assert_eq!(destination, expected);
        assert_eq!(db.editor("Source").unwrap().ids, expected);
        let replacement = db.editor("Other").unwrap().ids.remove(0);
        assert!(writes.iter().position(|id| *id == "zzz") < writes.iter().position(|id| **id == replacement));
    }

    #[test]
    fn known_legacy_merge_origins_survive_conflict_retirement_before_purge() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.import("Source","matches: [{replace: Original}]").unwrap();
        db.edit(&file,Some(0),None).unwrap();
        let empty = db.editor("Source").unwrap();
        for id in ["known","gone","ambiguous"] {
            let mut draft = crate::drafts::Draft::new(&empty,None,Fixture::entry("",id),None);
            draft.conflict = Some(id.into());
            db.put_draft(&Value::Null,&draft,None).unwrap();
        }
        let conflict = |id: &str, snippet: &str| json!({"_id":id,"library":file.id,"snippet":snippet});
        db.set_meta("conflicts",&json!([conflict("known",&file.ids[0]),conflict("ambiguous",&file.ids[0]),conflict("ambiguous","other")])).unwrap();
        drop(db);
        let db = fixture.db();
        db.set_meta("conflicts",&json!([])).unwrap();
        db.empty(&db.trash().unwrap()).unwrap();
        let drafts = db.drafts(&Value::Null).unwrap();
        assert_eq!(drafts.len(),2);
        assert!(drafts.iter().all(|draft| draft.origin_snippet.is_none() && draft.entry.replace != "known"));
    }

    #[test]
    fn reconnect_appends_additions_in_position_order_even_after_trigger_reuse() {
        for reuse in [false, true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity, response) = disconnected(&db);
            if reuse {
                let file = db.edit(&db.editor("Source").unwrap(), Some(0), Some(Fixture::entry("one", "Edited"))).unwrap();
                db.edit(&file, Some(0), None).unwrap();
            }
            let first = if reuse { "one" } else { "new" };
            for (position, id, trigger) in [(2,"aaa","two"), (1,"zzz",first)] {
                db.put_record("source", &json!({"id":id,"position":position,"revision":1,"state":"active","trigger":trigger,"content":{"version":1,"type":"plain_text","text":trigger}})).unwrap();
            }
            let expected = db.editor("Source").unwrap().ids;
            db.apply_pull(&response, &identity).unwrap();
            let pending = db.pending().unwrap();
            if reuse { assert_eq!(pending[1].1["body"]["action"], "trash"); }
            let changes = pending.last().unwrap().1["body"]["changes"].as_array().unwrap();
            assert_eq!(changes.iter().map(|change| change["id"].as_str().unwrap()).collect::<Vec<_>>(), ["zzz","aaa"]);
            assert_eq!(db.editor("Source").unwrap().ids, expected);
        }
    }

    #[test]
    fn projection_removal_and_cleanup_release_only_unreferenced_assets() {
        let fixture = Fixture::new(); let db = fixture.db();
        let removed = "a".repeat(64);
        let kept = "b".repeat(64);
        for id in [&removed, &kept] {
            db.put_asset(&json!({"id":id,"mime_type":"image/png","source_urls":[]}), b"image", true).unwrap();
        }
        db.connection.execute("UPDATE assets SET created_at=0", []).unwrap();
        let row = |id: &str, asset: &str| json!({"id":id,"state":"active","revision":1,"content":{"type":"rich_text","version":2,"markdown":format!("![](typerelay-asset:{asset})"),"assets":[asset]}});
        let mut remote = json!({"_id":"source","name":"Source","revision":1,"state":"active","permissions":{"read":true,"edit":true},"records":[row("removed",&removed),row("kept",&kept)]});
        db.apply(&json!({"library":remote}), None).unwrap();
        remote["revision"] = json!(2);
        remote["records"].as_array_mut().unwrap().remove(0);
        db.apply(&json!({"library":remote}), None).unwrap();
        let bindings = || db.connection.query_row("SELECT count(*) FROM snippet_assets", [], |row| row.get::<_,i64>(0)).unwrap();
        assert_eq!(bindings(), 1);
        db.connection.execute("INSERT INTO snippet_assets VALUES('old-orphan',?1)", [&removed]).unwrap();
        db.cleanup().unwrap();
        assert_eq!(bindings(), 1);
        assert!(db.asset(&removed).unwrap().is_none());
        assert!(db.asset(&kept).unwrap().is_some());
    }

    #[test]
    fn reconnect_saves_each_trashed_owner_before_reusing_its_trigger() {
        for next_id in ["aaa","zzz"] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity,mut response) = disconnected(&db);
            let mut second = response["libraries"][0]["records"][0].clone();
            second["id"] = json!(next_id); second["trigger"] = json!("two"); second["position"] = json!(1);
            response["libraries"][0]["records"].as_array_mut().unwrap().push(second);
            db.apply(&response,None).unwrap();
            db.connection.execute("UPDATE libraries SET synced=0",[]).unwrap();
            let mut file = db.editor("Source").unwrap();
            let ids = file.ids.clone();
            for text in ["First","Second"] {
                file = db.edit(&file,Some(0),Some(Fixture::entry("one",text))).unwrap();
                file = db.edit(&file,Some(0),None).unwrap();
            }
            let replacement = db.edit(&file,None,Some(Fixture::entry("one","Replacement"))).unwrap();
            db.apply_pull(&response,&identity).unwrap();
            let pending = db.pending().unwrap();
            assert_eq!(pending.len(),5);
            for (index,id) in ids.iter().enumerate() {
                let edit = &pending[2*index].1["body"]["changes"];
                assert_eq!(edit.as_array().unwrap().len(),1);
                assert_eq!(edit[0]["id"],*id);
                let trash = &pending[2*index+1].1["body"];
                assert_eq!(trash["action"],"trash");
                assert_eq!(trash["target"]["id"],*id);
                assert_eq!(trash["target"]["revision"],2);
                let record = db.record("source",id).unwrap().unwrap();
                assert_eq!(record["state"],"trashed");
                assert_eq!(record["content"]["text"],["First","Second"][index]);
            }
            assert_eq!(pending[4].1["body"]["changes"][0]["id"],replacement.ids[0]);
            assert_eq!(db.editor("Source").unwrap().entries[0].replace,"Replacement");
        }
    }

    #[test]
    fn reconnect_reuses_a_trigger_only_after_the_saved_snippet_is_in_trash() {
        for conflict in [false,true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity,mut response) = disconnected(&db);
            let file = db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Saved before Trash"))).unwrap();
            let empty = db.edit(&file,Some(0),None).unwrap();
            let replacement = db.edit(&empty,None,Some(Fixture::entry("one","Replacement"))).unwrap();
            if conflict {
                response["libraries"][0]["revision"] = json!(4);
                response["libraries"][0]["records"][0]["revision"] = json!(2);
                response["libraries"][0]["records"][0]["content"]["text"] = json!("Peer");
            }
            db.apply_pull(&response,&identity).unwrap();
            let pending = db.pending().unwrap();
            assert_eq!(pending.len(),3);
            assert_eq!(pending[0].1["body"]["changes"].as_array().unwrap().len(),1);
            let saved = &pending[0].1["body"]["changes"][0];
            assert_eq!(saved["id"],file.ids[0]);
            assert_eq!(saved["value"]["content"]["text"],"Saved before Trash");
            assert_eq!(pending[1].1["body"]["action"],"trash");
            assert_eq!(pending[1].1["body"]["target"]["revision"],2);
            assert_eq!(pending[2].1["body"]["changes"][0]["id"],replacement.ids[0]);
            let remote = &mut response["libraries"][0];
            if conflict {
                db.apply(&json!({"library":remote,"conflicts":["conflict"],"conflict_snippets":file.ids}),Some((pending[0].0,&pending[0].1))).unwrap();
                assert_eq!(db.pending_count().unwrap(),1);
                let (seq,op) = db.next_pending().unwrap().unwrap();
                assert_eq!(op["body"]["changes"][0]["id"],replacement.ids[0]);
                db.reject_pending(seq,&op,"Duplicate trigger").unwrap();
                let recovery = db.recovery().unwrap();
                assert!(recovery.iter().any(|row| row["snippet"] == file.ids[0] && row["data"]["content"]["text"] == "Saved before Trash"));
                assert!(recovery.iter().any(|row| row["snippet"] == replacement.ids[0] && row["data"]["value"]["content"]["text"] == "Replacement"));
                assert_eq!(db.editor("Source").unwrap().entries[0].replace,"Peer");
            } else {
                remote["revision"] = json!(4);
                remote["records"][0]["revision"] = json!(2);
                remote["records"][0]["content"] = saved["value"]["content"].clone();
                db.apply(&json!({"library":remote,"conflicts":[]}),Some((pending[0].0,&pending[0].1))).unwrap();
                remote["revision"] = json!(5);
                remote["records"][0]["revision"] = json!(3);
                remote["records"][0]["state"] = json!("trashed");
                db.apply(&json!({"library":remote}),Some((pending[1].0,&pending[1].1))).unwrap();
                let mut new = pending[2].1["body"]["changes"][0]["value"].clone();
                new["id"] = json!(replacement.ids[0]); new["revision"] = json!(1); new["state"] = json!("active");
                remote["revision"] = json!(6);
                remote["records"].as_array_mut().unwrap().push(new);
                db.apply(&json!({"library":remote,"conflicts":[]}),Some((pending[2].0,&pending[2].1))).unwrap();
                assert_eq!(db.record("source",&file.ids[0]).unwrap().unwrap()["content"]["text"],"Saved before Trash");
                assert_eq!(db.trash().unwrap()[0]["id"],file.ids[0]);
                assert_eq!(db.editor("Source").unwrap().entries[0].replace,"Replacement");
                assert!(db.recovery().unwrap().is_empty());
            }
            assert!(!db.has_pending().unwrap());
        }
    }

    #[test]
    fn purged_intermediate_destination_recovers_the_outbound_move_edit() {
        for tombstone in [false,true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity,mut response) = disconnected(&db);
            let empty = |id:&str| json!({"_id":id,"name":id,"revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]});
            response["libraries"].as_array_mut().unwrap().extend([empty("final"),empty("middle")]);
            response["accessible"] = json!(["source","final","middle"]);
            db.apply_pull(&response,&identity).unwrap();
            let source = db.editor("Source").unwrap();
            db.batch(&source.id,Some("middle"),&db.batch_items(&source,&source.ids).unwrap()).unwrap();
            db.edit_move(&db.editor("middle").unwrap(),0,Fixture::entry("one","Latest"),"final").unwrap();
            response["libraries"].as_array_mut().unwrap().pop();
            response["accessible"] = json!(["source","final"]);
            response["purged"] = json!(["middle"]);
            if tombstone {
                response["libraries"][0]["records"] = json!([]);
                response["tombstones"] = json!([{"library":"source","id":source.ids[0],"revision":2}]);
            }
            db.apply_pull(&response,&identity).unwrap();
            assert!(!db.has_pending().unwrap());
            let rows = db.recovery().unwrap();
            if tombstone { assert!(rows.is_empty()); continue; }
            assert_eq!(rows.len(),1);
            assert_eq!(rows[0]["library"],"source");
            assert_eq!(rows[0]["snippet"],source.ids[0]);
            assert_eq!(rows[0]["data"]["item"]["value"]["content"]["text"],"Latest");
            assert_eq!(db.editor("Source").unwrap().entries[0].replace,"One");
        }
    }

    #[test]
    fn cancelled_bulk_move_keeps_later_edits_only_for_surviving_items() {
        let fixture = Fixture::new(); let db = fixture.db();
        let (identity, mut response) = disconnected(&db);
        let mut removed = response["libraries"][0]["records"][0].clone();
        removed["id"] = json!("removed"); removed["trigger"] = json!("other"); removed["position"] = json!(1);
        response["libraries"][0]["records"].as_array_mut().unwrap().push(removed);
        db.apply_pull(&response, &identity).unwrap();
        db.apply(&json!({"library":{"_id":"destination","name":"Other","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]}}), None).unwrap();
        let source = db.editor("Source").unwrap();
        db.batch(&source.id, Some("destination"), &db.batch_items(&source, &source.ids).unwrap()).unwrap();
        db.edit(&db.editor("Other").unwrap(), Some(0), Some(Fixture::entry("one", "Keep edit"))).unwrap();
        response["libraries"][0]["records"].as_array_mut().unwrap().pop();
        response["purged"] = json!(["destination"]);
        response["tombstones"] = json!([{"library":"source","id":"removed","revision":2}]);
        db.apply_pull(&response, &identity).unwrap();
        assert!(!db.has_pending().unwrap());
        let rows = db.recovery().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["snippet"], source.ids[0]);
        assert_eq!(rows[0]["data"]["item"]["value"]["content"]["text"], "Keep edit");
    }

    #[test]
    fn rejected_enrollment_recovers_the_latest_edit_of_an_inbound_move() {
        let fixture = Fixture::new(); let db = fixture.db();
        let (identity, response) = disconnected(&db);
        db.apply_pull(&response, &identity).unwrap();
        let file = db.create("Local").unwrap();
        db.enroll_id(&file.id).unwrap();
        let source = db.editor("Source").unwrap();
        db.edit_move(&source, 0, Fixture::entry("one", "First"), &file.id).unwrap();
        for text in ["Second", "Third"] {
            db.edit(&db.editor_id(&file.id).unwrap(), Some(0), Some(Fixture::entry("one", text))).unwrap();
        }
        db.apply_pull(&response, &identity).unwrap();
        let (seq, op) = db.next_pending().unwrap().unwrap();
        assert_eq!(op["kind"], "create");
        db.record_failed_operation(&op, "Too many libraries").unwrap();
        db.connection.execute("DELETE FROM outbox WHERE seq=?1", [seq]).unwrap();
        db.apply_pull(&response, &identity).unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.editor("Source").unwrap().entries[0].replace, "One");
        assert_eq!(db.recovery().unwrap()[0]["data"]["item"]["value"]["content"]["text"], "Third");
    }

    #[test]
    fn projecting_many_edits_only_scans_the_library_for_snapshot_validation() {
        let fixture = Fixture::new(); let db = fixture.db();
        let (identity,response) = disconnected(&db);
        db.apply_pull(&response,&identity).unwrap();
        let mut file = db.editor("Source").unwrap();
        for n in 0..12 {
            file = db.edit(&file,Some(0),Some(Fixture::entry(&format!("renamed{n}"),"Edited"))).unwrap();
        }
        let file = db.edit(&file,None,Some(Fixture::entry("one","Reused trigger"))).unwrap();
        db.edit(&file,None,Some(Fixture::entry("three","Third"))).unwrap();
        db.record_scans.set(0);
        db.apply_pull(&response,&identity).unwrap();
        // One canonical validation and one projected validation, regardless of queue length.
        assert_eq!(db.record_scans.get(),2);
        let rows = db.records("source").unwrap();
        assert_eq!(rows.len(),3);
        assert_eq!(rows[0]["trigger"],"renamed11");
        assert_eq!(rows[1]["trigger"],"one");
        assert_eq!(rows[2]["position"],2);
    }

    #[test]
    fn conflict_stops_dependent_writes_even_when_the_peer_owns_the_expected_revision() {
        for legacy in [false,true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity,mut response) = disconnected(&db);
            db.apply_pull(&response,&identity).unwrap();
            let file = db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Local 2"))).unwrap();
            let file = db.edit(&file,Some(0),Some(Fixture::entry("one","Local 3"))).unwrap();
            db.edit(&file,None,Some(Fixture::entry("two","Independent"))).unwrap();
            let remote = &mut response["libraries"][0];
            remote["revision"] = json!(4);
            remote["records"][0]["revision"] = json!(2);
            remote["records"][0]["content"]["text"] = json!("Peer 2");
            db.apply_pull(&response,&identity).unwrap();
            let (seq,operation) = db.next_pending().unwrap().unwrap();
            let mut receipt = json!({"library":response["libraries"][0],"conflicts":["conflict"]});
            if !legacy { receipt["conflict_snippets"] = json!(["snippet-0000000001"]); }
            db.apply(&receipt,Some((seq,&operation))).unwrap();
            let pending = db.pending().unwrap();
            assert_eq!(pending.len(),1);
            assert_eq!(pending[0].1["body"]["changes"][0]["value"]["content"]["text"],"Independent");
            assert!(pending[0].1["body"]["base_revision"].as_i64().unwrap() <= 4);
            assert_eq!(db.editor("Source").unwrap().entries[0].replace,"Peer 2");
            assert!(db.recovery().unwrap().iter().any(|row| row["data"]["content"]["text"] == "Local 3"));
        }
    }

    #[test]
    fn reconnect_edits_then_trashes_only_the_revision_it_saved() {
        for conflict in [false,true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity,mut response) = disconnected(&db);
            let file = db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Offline"))).unwrap();
            db.edit(&file,Some(0),None).unwrap();
            db.edit(&db.editor("Source").unwrap(),None,Some(Fixture::entry("other","Other"))).unwrap();
            if conflict {
                response["libraries"][0]["revision"] = json!(4);
                response["libraries"][0]["records"][0]["revision"] = json!(2);
                response["libraries"][0]["records"][0]["content"]["text"] = json!("Peer");
            }
            db.apply_pull(&response,&identity).unwrap();
            let pending = db.pending().unwrap();
            assert_eq!(pending.len(),2);
            let changes = pending[0].1["body"]["changes"].as_array().unwrap();
            let original = &file.ids[0];
            let change = changes.iter().find(|change| change["id"] == *original).unwrap();
            assert_eq!(change["base_revision"],1);
            assert_eq!(change["value"]["content"]["text"],"Offline");
            assert_eq!(pending[1].1["body"]["action"],"trash");
            assert_eq!(pending[1].1["body"]["target"]["revision"],2);
            let remote = &mut response["libraries"][0];
            let mut receipt = json!({"conflicts":[]});
            if conflict {
                receipt = json!({"conflicts":["conflict-id"],"conflict_snippets":[original]});
            } else {
                remote["records"][0]["revision"] = json!(2);
                remote["records"][0]["content"]["text"] = json!("Offline");
            }
            receipt["library"] = remote.clone();
            db.apply(&receipt,Some((pending[0].0,&pending[0].1))).unwrap();
            let row = db.record("source",original).unwrap().unwrap();
            if conflict {
                assert!(!db.has_pending().unwrap());
                assert_eq!(row["state"],"active");
                assert_eq!(row["content"]["text"],"Peer");
                let recovery = db.recovery().unwrap();
                assert!(recovery.iter().any(|row| row["data"]["content"]["text"] == "Offline"));
                assert!(recovery.iter().all(|row| row["snippet"] == *original));
            } else {
                assert_eq!(row["state"],"trashed");
                assert_eq!(row["content"]["text"],"Offline");
                assert!(db.recovery().unwrap().is_empty());
            }
        }
    }

    #[test]
    fn disconnected_snippet_restore_precedes_any_new_edits() {
        for (edit,stale) in [(false,false),(true,false),(true,true)] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity,mut response) = disconnected(&db);
            let row = &mut response["libraries"][0]["records"][0];
            row["state"] = json!("trashed");
            row["expires_at"] = json!((Utc::now()+Duration::days(3)).to_rfc3339());
            db.apply(&response,None).unwrap();
            db.connection.execute("UPDATE libraries SET synced=0", []).unwrap();
            db.trash_action(&db.trash().unwrap()[0],"restore").unwrap();
            if edit { db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Offline"))).unwrap(); }
            if stale {
                let row = &mut response["libraries"][0]["records"][0];
                row["revision"] = json!(2);
                row["state"] = json!("active");
                row["content"]["text"] = json!("Peer");
            }
            db.apply_pull(&response,&identity).unwrap();
            let pending = db.pending().unwrap();
            if stale {
                assert!(pending.is_empty());
                assert_eq!(db.editor("Source").unwrap().entries[0].replace,"Peer");
                assert!(db.recovery().unwrap().iter().any(|row| row["data"]["content"]["text"] == "Offline"));
                continue;
            }
            assert_eq!(pending.len(),if edit { 2 } else { 1 });
            assert_eq!(pending[0].1["body"]["action"],"restore");
            assert_eq!(pending[0].1["body"]["target"]["revision"],1);
            if edit { assert_eq!(pending[1].1["body"]["changes"][0]["base_revision"],2); }
            assert_eq!(db.editor("Source").unwrap().entries[0].replace,if edit { "Offline" } else { "One" });
            assert!(db.recovery().unwrap().is_empty());
        }
    }

    #[test]
    fn reconnect_preserves_never_uploaded_trash_until_restore() {
        let fixture = Fixture::new(); let db = fixture.db();
        let (identity, response) = disconnected(&db);
        let file = db.edit(&db.editor("Source").unwrap(), None, Some(Fixture::entry("two","Not uploaded"))).unwrap();
        db.edit(&file, Some(1), None).unwrap();
        let before = db.trash().unwrap();
        assert_eq!(before.len(), 1);
        db.apply_pull(&response, &identity).unwrap();
        db.apply_pull(&response, &identity).unwrap();
        assert_eq!(db.trash().unwrap(), before);
        assert!(!db.has_pending().unwrap());
        db.trash_action(&before[0], "restore").unwrap();
        let changes = db.pending().unwrap();
        assert_eq!(changes.len(), 1);
        let change = &changes[0].1["body"]["changes"][0];
        assert!(change["base_revision"].is_null());
        assert_eq!(change["value"]["content"]["text"], "Not uploaded");
    }

    #[test]
    fn rejected_reconnect_rolls_back_queue_and_retains_next_offline_edit() {
        let fixture = Fixture::new(); let db = fixture.db();
        let (identity,response) = disconnected(&db);
        db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Two"))).unwrap();
        let mut rejected = response.clone();
        for i in 0..256 {
            rejected["libraries"].as_array_mut().unwrap().push(json!({"_id":format!("extra-{i}"),"name":format!("Extra {i}"),"state":"active","records":[],"permissions":{"read":true}}));
            rejected["accessible"].as_array_mut().unwrap().push(json!(format!("extra-{i}")));
        }
        let backups = db.directory.parent().unwrap().join("backups");
        fs::create_dir_all(backups.join("reconnect-preserved")).unwrap();
        let count = || fs::read_dir(&backups).unwrap().count();
        let before = count();
        assert!(db.apply_pull(&rejected,&identity).unwrap_err().is::<SnapshotLimit>());
        assert_eq!(count(),before);
        assert!(backups.join("reconnect-preserved").is_dir());
        assert_eq!(db.detached_accounts().unwrap().len(),1);
        assert!(!db.synced("source").unwrap());
        assert!(!db.has_pending().unwrap());
        db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Three"))).unwrap();
        db.apply_pull(&response,&identity).unwrap();
        assert_eq!(count(),before+1);
        let backup = db.meta("last_reconnect_backup").unwrap().unwrap();
        assert!(std::path::Path::new(backup.as_str().unwrap()).join("typerelay.sqlite").is_file());
        assert_eq!(db.editor("Source").unwrap().entries[0].replace,"Three");
        assert_eq!(db.pending().unwrap()[0].1["body"]["changes"][0]["value"]["content"]["text"],"Three");
    }

    #[test]
    fn reconnect_never_publishes_a_teammates_or_unverified_offline_edits() {
        for moved in [false,true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (mut identity,response) = disconnected(&db);
            let entry = Fixture::entry("one","Offline");
            if moved {
                let local = db.create("Personal").unwrap();
                db.edit_move(&db.editor("Source").unwrap(),0,entry.clone(),&local.id).unwrap();
                identity["user"] = json!("bob");
            } else {
                db.set_meta("detached",&json!({"server":identity["server"],"account":"team","libraries":["source"]})).unwrap();
            }
            let name = if moved { "Personal" } else { "Source" };
            let local = db.editor(name).unwrap();
            db.edit(&local,Some(0),Some(entry.clone())).unwrap();
            let draft = crate::drafts::Draft::new(&local,Some(0),entry.clone(),None);
            db.put_draft(&Value::Null,&draft,None).unwrap();
            db.recover(&local.id,Some(&local.ids[0]),&entry.value(),"Offline").unwrap();
            db.set_meta("statistics_identity",&identity).unwrap();
            db.apply_restrictions(&json!({"purged":["source"],"tombstones":[{"library":"source","id":local.ids[0],"revision":4}]})).unwrap();
            assert_eq!(db.editor(name).unwrap().entries[0].replace,"Offline");
            db.apply_pull(&response,&identity).unwrap();
            assert!(!db.has_pending().unwrap());
            let kept = db.editor(name).unwrap();
            assert!(!db.synced(&kept.id).unwrap());
            assert_eq!(kept.entries[0].replace,"Offline");
            assert_ne!(kept.ids[0],local.ids[0]);
            assert_eq!(db.editor_id("source").unwrap().entries[0].replace,"One");
            assert_eq!(db.drafts(&Value::Null).unwrap()[0].file.ids,kept.ids);
            let recovered = &db.recovery().unwrap()[0];
            assert_eq!(recovered["library"],kept.id);
            assert_eq!(recovered["snippet"],kept.ids[0]);
        }
    }

    #[test]
    fn disconnected_trash_and_restore_use_the_reviewed_library_revision() {
        for (restore,edited,stale) in [(false,false,false),(false,true,false),(false,false,true),(true,false,false)] {
            let fixture = Fixture::new(); let db = fixture.db();
            let (identity,mut response) = disconnected(&db);
            let action = if restore { "restore" } else { "trash" };
            if restore {
                let remote = &mut response["libraries"][0];
                remote["state"] = json!("trashed");
                remote["expires_at"] = json!((Utc::now() + Duration::days(5)).to_rfc3339());
                db.apply(&response,None).unwrap();
                db.connection.execute("UPDATE libraries SET synced=0", []).unwrap();
            }
            if edited { db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Two"))).unwrap(); }
            let revision = db.library("source").unwrap()["revision"].clone();
            db.trash_action(&json!({"type":"library","library":"source","id":"source","revision":revision}),action).unwrap();
            if stale { response["libraries"][0]["revision"] = json!(4); }
            db.apply_pull(&response,&identity).unwrap();
            if stale {
                assert!(!db.has_pending().unwrap());
                assert_eq!(db.library("source").unwrap()["state"],"active");
                assert!(db.meta("last_failure").unwrap().unwrap().to_string().contains("changed while disconnected"));
            } else {
                let pending = db.pending().unwrap();
                let op = &pending.last().unwrap().1;
                assert_eq!(op["body"]["action"],action);
                assert_eq!(op["body"]["target"]["revision"],revision);
                assert_eq!(db.library("source").unwrap()["state"],if restore {"active"} else {"trashed"});
            }
        }
    }

    #[test]
    fn conflict_review_uses_the_current_server_version_and_omits_revoked_rows() {
        let fixture = Fixture::new(); let db = fixture.db();
        let (identity,mut response) = disconnected(&db);
        response["conflicts"] = json!([{"_id":"one","library":"source","snippet":"snippet-0000000001","server":{"title":"Old"}},{"_id":"two","library":"gone"}]);
        db.apply_pull(&response,&identity).unwrap();
        db.edit(&db.editor("Source").unwrap(),Some(0),Some(Fixture::entry("one","Queued"))).unwrap();
        let rows = db.review_conflicts().unwrap();
        assert_eq!(rows.len(),1);
        assert_eq!(rows[0]["base_revision"],3);
        assert_eq!(rows[0]["server"]["content"]["text"],"One");
        response["libraries"][0]["records"][0]["state"] = json!("trashed");
        db.apply(&response,None).unwrap();
        assert!(db.review_conflicts().unwrap()[0]["server"].is_null());
        response["libraries"][0]["permissions"]["edit"] = json!(false);
        db.apply(&response,None).unwrap();
        assert!(db.review_conflicts().unwrap().is_empty());
    }
	#[test]
	fn detached_reconnect_backs_up_and_overlays_local_edits_on_new_server_base() {
		let fixture=Fixture::new();let db=fixture.db();let id="0123456789abcdef01234567";
		let original=json!({"_id":id,"name":"Mine","revision":3,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","trigger":"one","title":"","content":{"version":1,"type":"plain_text","text":"One"},"revision":1,"state":"active","position":0},{"id":"snippet-0000000002","trigger":"two","title":"","content":{"version":1,"type":"plain_text","text":"Two"},"revision":1,"state":"active","position":1}]});
		db.apply(&json!({"libraries":[original],"accessible":[id]}),None).unwrap();db.connection.execute("UPDATE libraries SET synced=0 WHERE id=?1",[id]).unwrap();db.set_meta("detached",&json!({"server":"https://app.example.test","user":"alice","account":"account-one","libraries":[id]})).unwrap();
		let file=db.editor("Mine").unwrap();db.edit(&file,Some(0),Some(Fixture::entry("one","Local one"))).unwrap();assert!(db.pending().unwrap().is_empty());
		let remote=json!({"_id":id,"name":"Mine","revision":4,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","trigger":"one","title":"","content":{"version":1,"type":"plain_text","text":"One"},"revision":1,"state":"active","position":0},{"id":"snippet-0000000002","trigger":"two","title":"","content":{"version":1,"type":"plain_text","text":"Server two"},"revision":2,"state":"active","position":1}]});let response=json!({"libraries":[remote],"accessible":[id],"cursor":4});
		db.apply_pull(&response, &json!({"server":"https://app.example.test","user":"alice","account":"account-one"})).unwrap();assert_eq!(db.pending().unwrap().len(),1);let backup=PathBuf::from(db.meta("last_reconnect_backup").unwrap().unwrap().as_str().unwrap());
		let restored=Database::open(&backup).unwrap();
		let integrity:String=restored.connection.query_row("PRAGMA integrity_check",[],|row|row.get(0)).unwrap();
		assert_eq!(integrity,"ok");
		let entries=restored.editor("Mine").unwrap().entries;
		assert_eq!(entries[0].replace,"Local one");
		assert_eq!(entries[1].replace,"Two");
		assert!(restored.pending().unwrap().is_empty());
		let entries=db.editor("Mine").unwrap().entries;assert_eq!(entries[0].replace,"Local one");assert_eq!(entries[1].replace,"Server two");
	}
	#[test]
	fn detached_library_from_another_account_is_preserved_as_independent_local_data() {
		let fixture=Fixture::new();let db=fixture.db();let id="0123456789abcdef01234567";let original=json!({"_id":id,"name":"Mine","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","trigger":"one","title":"","content":{"version":1,"type":"plain_text","text":"Local"},"revision":1,"state":"active","position":0}]});db.apply(&json!({"libraries":[original],"accessible":[id]}),None).unwrap();db.connection.execute("UPDATE libraries SET synced=0 WHERE id=?1",[id]).unwrap();db.set_meta("detached",&json!({"server":"https://app.example.test","user":"alice","account":"old-account","libraries":[id]})).unwrap();let remote=json!({"_id":id,"name":"Mine","revision":2,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000002","trigger":"two","title":"","content":{"version":1,"type":"plain_text","text":"Remote"},"revision":1,"state":"active","position":0}]});let response=json!({"libraries":[remote],"accessible":[id]});db.apply_pull(&response, &json!({"server":"https://app.example.test","user":"alice","account":"new-account"})).unwrap();let libraries=db.libraries().unwrap();assert_eq!(libraries.len(),2);assert_eq!(db.snapshot().unwrap().len(),2);assert_eq!(libraries.iter().filter(|library|db.synced(library["_id"].as_str().unwrap()).unwrap()).count(),1);
	}
	#[test]
	fn detached_reconnect_replays_a_local_move_as_one_revisioned_batch() {
		let fixture=Fixture::new();let db=fixture.db();let source="0123456789abcdef01234567";let destination="1123456789abcdef01234567";let record=json!({"id":"snippet-0000000001","trigger":"one","title":"","content":{"version":1,"type":"plain_text","text":"One"},"revision":1,"state":"active","position":0});let source_remote=json!({"_id":source,"name":"Source","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[record]});let destination_remote=json!({"_id":destination,"name":"Destination","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]});db.apply(&json!({"libraries":[source_remote,destination_remote],"accessible":[source,destination]}),None).unwrap();db.connection.execute("UPDATE libraries SET synced=0",[]).unwrap();db.set_meta("detached",&json!({"server":"https://app.example.test","user":"alice","account":"account-one","libraries":[source,destination]})).unwrap();let file=db.editor("Source").unwrap();let items=db.batch_items(&file,&file.ids).unwrap();db.batch(source,Some(destination),&items).unwrap();let response=json!({"libraries":[source_remote,destination_remote],"accessible":[source,destination]});db.apply_pull(&response, &json!({"server":"https://app.example.test","user":"alice","account":"account-one"})).unwrap();let pending=db.pending().unwrap();assert_eq!(pending.len(),1);assert_eq!(pending[0].1["kind"],"batch");assert_eq!(pending[0].1["body"]["destination_library"],destination);assert!(db.editor("Source").unwrap().entries.is_empty());assert_eq!(db.editor("Destination").unwrap().entries[0].trigger,"one");
	}
    #[test]
    fn detached_reconnect_preserves_edited_moves_into_local_libraries() {
        for enroll in [false, true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let source = "0123456789abcdef01234567"; let snippet = "snippet-0000000001";
            let record = json!({"id":snippet,"trigger":"one","content":{"version":1,"type":"plain_text","text":"Original"},"revision":1,"state":"active","position":0});
            let remote = json!({"_id":source,"name":"Source","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[record]});
            let response = json!({"libraries":[remote],"accessible":[source]});
            db.apply(&response, None).unwrap();
            db.connection.execute("UPDATE libraries SET synced=0", []).unwrap();
            db.set_meta("detached", &json!({"server":"https://app.example.test","user":"alice","account":"one","libraries":[source]})).unwrap();
            let local = db.create("Private").unwrap();
            let asset = "a".repeat(64);
            db.put_asset(&json!({"id":asset,"mime_type":"image/png","source_urls":[]}), b"image", false).unwrap();
            let mut entry = Match { kind:"rich_text".into(), replace:format!("Edited ![](typerelay-asset:{asset})"), ..Fixture::entry("one", "") };
            db.edit_move(&db.editor_id(source).unwrap(), 0, entry.clone(), &local.id).unwrap();
            let mut local = db.editor_id(&local.id).unwrap();
            if enroll {
                db.enroll(&local.name).unwrap();
                local = db.editor_id(&local.id).unwrap();
                entry.title = "Edited after enrollment".into();
                local = db.edit(&local, Some(0), Some(entry.clone())).unwrap();
            }
            let draft = crate::drafts::Draft::new(&local, Some(0), entry.clone(), None);
            db.put_draft(&Value::Null, &draft, None).unwrap();
            db.apply_pull(&response, &json!({"server":"https://app.example.test","user":"alice","account":"one"})).unwrap();

            let local = db.editor_id(&local.id).unwrap();
            assert_eq!(local.entries, vec![entry]);
            assert_ne!(local.ids[0], snippet);
            let draft = db.drafts(&Value::Null).unwrap().remove(0);
            assert_eq!(draft.file.ids, local.ids);
            assert_eq!(draft.origin_snippet.as_ref(), local.ids.first());
            let tracked: String = db.connection.query_row("SELECT asset FROM snippet_assets WHERE snippet=?1", [&local.ids[0]], |row| row.get(0)).unwrap();
            assert_eq!(tracked, asset);
            let mut pending = db.pending().unwrap();
            if enroll {
                let (_, create) = pending.remove(0);
                assert_eq!(create["body"]["snippets"][0]["id"], local.ids[0]);
                assert_eq!(create["body"]["snippets"][0]["revision"], 1);
                let (_, edit) = pending.remove(0);
                assert_eq!(edit["body"]["base_revision"], 1);
                assert_eq!(edit["body"]["changes"][0]["id"], local.ids[0]);
                assert_eq!(edit["body"]["changes"][0]["base_revision"], 1);
                assert_eq!(edit["body"]["changes"][0]["base"]["id"], local.ids[0]);
            }
            assert_eq!(pending.len(), 1);
            let op = pending.remove(0).1;
            assert_eq!(op["library"], source);
            assert_eq!(op["body"]["changes"][0]["id"], snippet);
            assert_eq!(op["body"]["changes"][0]["value"], Value::Null);
            assert!(db.recovery().unwrap().is_empty());
        }
    }
    #[test]
    fn known_server_purges_scrub_offline_moves_and_pending_enrollment() {
        for whole in [false, true] {
            let fixture = Fixture::new(); let db = fixture.db();
            let source = "0123456789abcdef01234567"; let snippet = "snippet-0000000001";
            let record = json!({"id":snippet,"trigger":"one","content":{"version":1,"type":"plain_text","text":"Original"},"revision":1,"state":"active","position":0});
            let mut remote = json!({"_id":source,"name":"Source","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[record]});
            db.apply(&json!({"libraries":[remote],"accessible":[source]}), None).unwrap();
            db.connection.execute("UPDATE libraries SET synced=0", []).unwrap();
            db.set_meta("detached", &json!({"server":"https://app.example.test","user":"alice","account":"one","libraries":[source]})).unwrap();
            let mut local = db.import("Private", "matches: [{trigger: safe, replace: Keep me}]").unwrap();
            let edited = Fixture::entry("one", "Purged content must not return");
            db.edit_move(&db.editor_id(source).unwrap(), 0, edited.clone(), &local.id).unwrap();
            local = db.editor_id(&local.id).unwrap();
            db.enroll(&local.name).unwrap();
            local = db.editor_id(&local.id).unwrap();
            local = db.edit(&local, Some(1), Some(edited.clone())).unwrap();
            let draft = crate::drafts::Draft::new(&local, Some(1), edited, None);
            db.put_draft(&Value::Null, &draft, None).unwrap();

            remote["records"] = json!([]);
            let response = if whole { json!({"libraries":[],"accessible":[],"purged":[source]}) }
                else { json!({"libraries":[remote],"accessible":[source],"tombstones":[{"id":snippet,"library":source,"revision":2}]}) };
            db.apply_pull(&response, &json!({"server":"https://app.example.test","user":"alice","account":"one"})).unwrap();
            assert_eq!(db.editor_id(&local.id).unwrap().entries, [Fixture::entry("safe", "Keep me")]);
            let pending = db.pending().unwrap();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].1["body"]["snippets"].as_array().unwrap().len(), 1);
            assert!(!pending[0].1.to_string().contains("Purged content"));
            assert_eq!(db.record(source, snippet).unwrap().unwrap()["state"], "purged");
            assert!(db.drafts(&Value::Null).unwrap().is_empty());
            assert!(db.recovery().unwrap().is_empty());
        }
    }
	#[test]
    fn merge_requires_both_reviewed_versions_even_for_same_count_or_sync_changes() {
        let fixture = Fixture::new(); let db = fixture.db();
        let source = db.import("Source","matches: [{trigger: one, replace: One}]").unwrap();
        let destination = db.import("Destination","matches: [{trigger: two, replace: Two}]").unwrap();
        let reviewed = || {
            let libraries = crate::panel::Panel::libraries(&db.directory).unwrap();
            let destinations = crate::panel::Panel::merge_destinations(&db.directory,&source.id).unwrap();
            let row = libraries.as_array().unwrap().iter().find(|row|row["id"]==source.id).unwrap();
            (row["version"].as_str().unwrap().to_owned(),destinations[0]["version"].as_str().unwrap().to_owned())
        };
        let merge = |(a,b):(String,String)| db.merge_reviewed(&source.id,&destination.id,&a,&b);
        let versions = reviewed();
        db.edit(&source,Some(0),Some(Fixture::entry("one","Changed"))).unwrap();
        assert!(merge(versions).is_err());
        let versions = reviewed();
        db.enroll(&destination.name).unwrap();
        assert!(merge(versions).is_err());
        let versions = reviewed();
        db.edit(&destination,Some(0),Some(Fixture::entry("two","Changed"))).unwrap();
        assert!(merge(versions).is_err());
        assert!(!db.pending_merge(&source.id).unwrap());
        assert_eq!(db.editor("Source").unwrap().entries.len(),1);
        assert!(merge(reviewed()).unwrap());
    }
    #[test]
    fn local_library_merge_moves_ordered_records_and_trashes_source() {
		let fixture=Fixture::new();let db=fixture.db();let destination=db.import("Destination","matches: [{trigger: first, replace: First}]").unwrap();let source=db.import("Recovered","matches: [{trigger: second, replace: Second}, {trigger: third, replace: Third}]").unwrap();assert!(!db.merge(&source.id,&destination.id).unwrap());let merged=db.editor("Destination").unwrap();assert_eq!(merged.entries.iter().map(|entry|entry.trigger.as_str()).collect::<Vec<_>>(),vec!["first","second","third"]);assert_eq!(db.library(&source.id).unwrap()["state"],"trashed");assert!(db.pending().unwrap().is_empty());assert!(db.trash().unwrap().iter().any(|row|row["id"]==source.id));
	}
	#[test]
	fn local_to_synced_merge_waits_for_ack_then_trashes_source() {
		let fixture=Fixture::new();let db=fixture.db();let destination="0123456789abcdef01234567";let remote=json!({"_id":destination,"name":"Synced","revision":2,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","trigger":"first","title":"","content":{"version":1,"type":"plain_text","text":"First"},"revision":1,"state":"active","position":0}]});db.apply(&json!({"libraries":[remote],"accessible":[destination]}),None).unwrap();let source=db.import("Recovered","matches: [{trigger: second, replace: Second}]").unwrap();assert!(db.merge(&source.id,destination).unwrap());assert_eq!(db.library(&source.id).unwrap()["state"],"active");assert_eq!(db.pending().unwrap()[0].1["kind"],"merge_local");assert_eq!(db.pending().unwrap()[0].1["body"]["destination_audience"],"personal");assert!(db.editable(&source.id).is_err());assert!(db.enroll("Recovered").is_err());let (seq,operation)=db.pending().unwrap().remove(0);let mut accepted=remote.clone();accepted["revision"]=json!(3);let mut records=accepted["records"].as_array().unwrap().clone();let mut moved=db.records(&source.id).unwrap()[0].clone();moved["revision"]=json!(1);moved["position"]=json!(1);records.push(moved);accepted["records"]=json!(records);db.apply(&json!({"library":accepted,"conflicts":[]}),Some((seq,&operation))).unwrap();assert_eq!(db.library(&source.id).unwrap()["state"],"trashed");assert_eq!(db.editor("Synced").unwrap().entries.len(),2);assert!(db.pending().unwrap().is_empty());
	}
	#[test]
	fn enrollment_id_remap_updates_every_queued_merge_reference() {
		let fixture=Fixture::new();let db=fixture.db();let destination="0123456789abcdef01234567";db.apply(&json!({"libraries":[{"_id":destination,"name":"Destination","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]}],"accessible":[destination]}),None).unwrap();let source=db.import("Source","matches: [{trigger: source, replace: Source}]").unwrap();db.enroll("Source").unwrap();assert!(db.merge(&source.id,destination).unwrap());let replacement="2123456789abcdef01234567";db.remap(&source.id,replacement).unwrap();let operation=&db.pending().unwrap()[1].1;assert_eq!(operation["library"],replacement);assert_eq!(operation["source"],replacement);assert_eq!(operation["move_body"]["source_library"],replacement);assert_eq!(operation["move_body"]["destination_library"],destination);
	}
	#[test]
	fn synced_merge_queues_stable_move_and_blocks_synced_to_local() {
		let fixture=Fixture::new();let db=fixture.db();let source="0123456789abcdef01234567";let destination="1123456789abcdef01234567";let library=|id:&str,name:&str,trigger:&str|json!({"_id":id,"name":name,"revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":format!("snippet-{trigger}-000000"),"trigger":trigger,"title":"","content":{"version":1,"type":"plain_text","text":trigger},"revision":1,"state":"active","position":0}]});db.apply(&json!({"libraries":[library(source,"Source","source"),library(destination,"Destination","destination")],"accessible":[source,destination]}),None).unwrap();let local=db.import("Local","matches: [{trigger: local, replace: Local}]").unwrap();assert!(db.merge(source,&local.id).is_err());assert!(db.merge(source,destination).unwrap());let operation=&db.pending().unwrap()[0].1;assert_eq!(operation["kind"],"merge_synced");assert_eq!(operation["move_body"]["destination_audience"],"personal");assert!(operation["move_body"]["operation_id"].as_str().is_some());assert!(operation["trash_operation_id"].as_str().is_some());assert!(db.editable(source).is_err());assert!(db.merge_destinations(source).is_err());
	}
    #[test]
    fn sync_metadata_does_not_interrupt_active_expansion_snapshots() {
        let fixture = Fixture::new(); let db = fixture.db();
        let file = db.create("Local").unwrap();
        db.edit(&file, None, Some(Fixture::entry("hi", "Hello"))).unwrap();
        let mut snapshot = DatabaseSnapshot::open(&fixture.directory).unwrap();
        db.set_meta("cursor", &json!(99)).unwrap();
        assert!(snapshot.reload().unwrap().is_none());
    }
    #[test]
    fn revocation_preserves_unsent_edits_outside_active_snapshot() {
        let fixture = Fixture::new(); let db = fixture.db();
        let remote = json!({"_id":"0123456789abcdef01234567","name":"Shared","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":false},"records":[{"id":"snippet-0000000001","trigger":"team","content":{"version":1,"type":"plain_text","text":"Server"},"revision":1,"state":"active","position":0}]});
        db.apply(&json!({"libraries":[remote],"accessible":["0123456789abcdef01234567"]}), None).unwrap();
        let file = db.editor("Shared").unwrap();
        db.edit(&file, Some(0), Some(Fixture::entry("team", "Unsent"))).unwrap();
        db.apply(&json!({"libraries":[],"accessible":[],"cursor":2}), None).unwrap();
        assert_eq!(db.snapshot().unwrap().len(), 0);
        assert!(db.pending().unwrap().is_empty());
        assert_eq!(db.connection.query_row("SELECT count(*) FROM recovery", [], |row|row.get::<_,i64>(0)).unwrap(), 1);
    }
    #[test]
    fn bulk_move_indexes_reversed_ids_and_queues_only_the_wire_fields() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let entries = (0..1000).map(|index|json!({"trigger":format!("row{index}"),"replace":"Value"})).collect::<Vec<_>>();
        let source = db.import("Source", &json!({"matches":entries}).to_string()).unwrap();
        let destination = db.create("Destination").unwrap();
        db.enroll("Source").unwrap();
        db.enroll("Destination").unwrap();
        let ids = source.ids.iter().rev().cloned().collect::<Vec<_>>();
        let items = db.batch_items(&source, &ids).unwrap();
        assert!(db.batch(&source.id, None, &[items[0].clone(), items[0].clone()]).is_err());
        db.batch(&source.id, Some(&destination.id), &items).unwrap();
        assert_eq!(db.editor("Destination").unwrap().ids, source.ids);
        let pending = db.pending().unwrap();
        let queued = pending.last().unwrap().1["body"]["items"].as_array().unwrap();
        assert_eq!(queued.len(), ids.len());
        for (item, id) in queued.iter().zip(ids) {
            assert_eq!(item, &json!({"id":id,"base_revision":1}));
        }
    }
    #[test]
    fn bulk_move_and_edit_keep_identity_order_and_rollback_collisions() {
        let fixture = Fixture::new(); let db = fixture.db();
        let source = db.import("Source", "matches: [{trigger: one, replace: One}, {trigger: two, replace: Two}]").unwrap();
        let destination = db.import("Destination", "matches: [{trigger: existing, replace: Existing}]").unwrap();
        let items = db.batch_items(&source, &source.ids.iter().rev().cloned().collect::<Vec<_>>()).unwrap();
        db.batch(&source.id, Some(&destination.id), &items).unwrap();
        assert!(db.editor("Source").unwrap().entries.is_empty());
        let moved = db.editor("Destination").unwrap();
        assert_eq!(&moved.ids[1..], &source.ids);
        assert_eq!(db.snapshot().unwrap().len(), 3);
        assert!(db.batch(&source.id, Some(&destination.id), &items).is_err());
        let destination2 = db.create("Other").unwrap();
        db.edit_move(&moved, 1, Fixture::entry("changed", "Edited\nText"), &destination2.id).unwrap();
        let edited = db.editor("Other").unwrap();
        assert_eq!(edited.ids[0], source.ids[0]);
        assert_eq!(edited.entries[0].replace, "Edited\nText");
        db.enroll("Other").unwrap();
        assert!(db.destinations(&destination.id).unwrap().iter().all(|row|row["_id"] != destination2.id));
        assert!(db.batch(&destination.id, Some(&destination2.id), &db.batch_items(&db.editor("Destination").unwrap(), &[source.ids[1].clone()]).unwrap()).is_err());
    }
    #[test]
    fn move_uses_reviewed_audience_even_after_another_pull() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let record = json!({"id":"snippet","state":"active","trigger":"private","revision":1,"content":{"version":1,"type":"plain_text","text":"Personal"}});
        let library = |id: &str| json!({"_id":id,"name":id,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true},"records":[]});
        let mut source = library("source");
        source["records"] = json!([record]);
        let mut destination = library("destination");
        db.apply(&json!({"libraries":[source,destination]}), None).unwrap();
        let file = db.editor_id("source").unwrap();
        let items = db.batch_items(&file, &file.ids).unwrap();
        let original = db.destinations("source").unwrap().remove(0);
        let mut draft = crate::drafts::Draft::new(&file, Some(0), Fixture::entry("private", "Draft"), Some("destination".into()));
        draft.destination_audience = Some(Database::audience(&original).into());
        db.put_draft(&Value::Null, &draft, None).unwrap();
        destination["shared"] = json!(true);
        destination["audience"] = json!("group-one");
        destination["revision"] = json!(2);
        db.apply(&json!({"libraries":[destination]}), None).unwrap();
        assert!(db.batch_reviewed("source", Some(&original), &items).is_err());
        assert!(db.save_draft(&Value::Null, &draft, false).is_err());
        assert!(db.save_draft(&Value::Null, &draft, true).is_err());
        assert_eq!(db.drafts(&Value::Null).unwrap()[0].entry.replace, "Draft");
        assert!(!db.has_pending().unwrap());
        let reviewed = db.destinations("source").unwrap().remove(0);
        destination["revision"] = json!(3);
        db.apply(&json!({"libraries":[destination]}), None).unwrap();
        db.batch_reviewed("source", Some(&reviewed), &items).unwrap();
        db.edit(&db.editor_id("destination").unwrap(), None, Some(Fixture::entry("other", "Offline"))).unwrap();
        destination["audience"] = json!("group-two");
        destination["revision"] = json!(4);
        db.apply(&json!({"libraries":[destination]}), None).unwrap();
        assert!(db.editor_id("destination").unwrap().entries.is_empty());
        assert_eq!(db.editor_id("source").unwrap().entries[0].replace, "Personal");
        assert_eq!(db.pending_count().unwrap(), 2);
        for (_, operation) in db.pending().unwrap() { assert_eq!(operation["body"]["destination_audience"], "group-one"); }
    }
    #[test]
    fn empty_trash_only_decodes_selected_records() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let file = db.import("Local", "matches: [{replace: First}, {replace: Second}]").unwrap();
        db.batch(&file.id, None, &db.batch_items(&file, &file.ids).unwrap()).unwrap();
        let targets = db.trash().unwrap();
        // A full library scan would try to parse this unrelated row.
        db.connection.execute("INSERT INTO snippets(id,library,data) VALUES('unrelated',?1,'invalid')", [&file.id]).unwrap();
        db.empty(&targets).unwrap();
        for id in file.ids { assert_eq!(db.record(&file.id, &id).unwrap().unwrap()["state"], "purged"); }
    }
    #[test]
    fn batch_outbox_and_pending_enrollment_references_are_atomic() {
        let fixture = Fixture::new(); let db = fixture.db();
        let source = db.import("Source", "matches: [{trigger: one, replace: One}]").unwrap();
        let destination = db.create("Destination").unwrap();
        db.enroll("Source").unwrap(); db.enroll("Destination").unwrap();
        let items = db.batch_items(&source, &source.ids).unwrap();
        db.batch(&source.id, Some(&destination.id), &items).unwrap();
        assert_eq!(db.pending().unwrap().len(), 3);
        let transaction = db.connection.unchecked_transaction().unwrap();
        db.remap(&source.id, "111111111111111111111111").unwrap();
        db.remap(&destination.id, "222222222222222222222222").unwrap();
        transaction.commit().unwrap();
        let operation = &db.pending().unwrap()[2].1;
        assert_eq!(operation["library"], "111111111111111111111111");
        assert_eq!(operation["body"]["source_library"], "111111111111111111111111");
        assert_eq!(operation["body"]["destination_library"], "222222222222222222222222");
        assert_eq!(operation["body"]["destination_audience"], "personal");
        assert_eq!(db.records("222222222222222222222222").unwrap()[0]["id"], source.ids[0]);
    }
	#[test]
	fn rich_text_assets_and_bundle_round_trip_without_inline_binary() {
        use base64::Engine as _;
        use sha2::Digest as _;
        let source = tempfile::tempdir().unwrap(); let db = Database::open(source.path()).unwrap();
        let png = base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap();
        let id = format!("{:x}", sha2::Sha256::digest(&png));
        let metadata = json!({"id":id,"mime_type":"image/png","size":png.len(),"width":1,"height":1,"animated":false,"source_urls":["https://private.test/hash-only.png"]});
        db.put_asset(&metadata, &png, false).unwrap();
        let file = db.create("Rich").unwrap();
        let markdown = format!("# Hello\n\n<img src=\"typerelay-asset:{id}\" alt=\"dot\">");
        let entry = Match { trigger: "rich".into(), replace: markdown.clone(), kind: "rich_text".into(), ..Default::default() };
        db.edit(&file, None, Some(entry.clone())).unwrap();
        let yaml = source.path().join("missing-directory/rich.yml");
        assert!(db.export("Rich", &yaml).unwrap_err().to_string().contains(".typerelay.zip"));
        assert!(!yaml.parent().unwrap().exists());
        let bundle = source.path().join("rich.typerelay.zip");
        db.export("Rich", &bundle).unwrap();
        let urls = |path: &Path| {
            let mut archive = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
            let manifest: Value = serde_json::from_reader(archive.by_name("bundle.json").unwrap()).unwrap();
            manifest["asset_metadata"][&id]["source_urls"].clone()
        };
        assert_eq!(urls(&bundle), json!([]));
        let proven = json!(["https://portable.test/library.png"]);
        db.connection.execute("INSERT INTO library_asset_sources(library,asset,urls) VALUES(?1,?2,?3)", params![file.id,id,proven.to_string()]).unwrap();
        let bundle = source.path().join("scoped.typerelay.zip");
        db.export("Rich", &bundle).unwrap();
        assert_eq!(urls(&bundle), proven);
        let unrelated = db.create("Unrelated").unwrap();
        db.edit(&unrelated, None, Some(Match { trigger: "unrelated".into(), ..entry.clone() })).unwrap();
        let unrelated_bundle = source.path().join("unrelated.typerelay.zip");
        db.export("Unrelated", &unrelated_bundle).unwrap();
        assert_eq!(urls(&unrelated_bundle), json!([]));
        let destination = tempfile::tempdir().unwrap(); let target = Database::open(destination.path()).unwrap();
        let imported = target.import_bundle("Imported", &bundle).unwrap();
        assert_eq!(imported.entries, vec![entry]);
        assert_eq!(target.asset(&id).unwrap().unwrap().1, png);
        let reexport = destination.path().join("reexport.typerelay.zip");
        target.export_library(&imported.id, &reexport).unwrap();
        assert_eq!(urls(&reexport), proven);
        target.enroll(&imported.name).unwrap();
        assert_eq!(target.next_pending().unwrap().unwrap().1["body"]["library_asset_sources"], json!({id: proven}));
        assert!(std::fs::metadata(bundle).unwrap().len() < 100_000);
    }

    #[test]
    fn synced_library_source_bindings_follow_references_and_leave_on_account_switch() {
        let fixture = Fixture::new(); let db = fixture.db();
        let id = "a".repeat(64);
        let private = "https://supplier.test/private.png";
        let local_source = "https://imported.test/local.png";
        let proven = "https://supplier.test/library.png";
        let owned = "0123456789abcdef01234567";
        let unrelated = "1123456789abcdef01234567";
        let local = db.create("Local import").unwrap();
        db.put_asset(&json!({"id":id,"mime_type":"image/png","source_urls":[private]}), b"image", false).unwrap();
        let binding = |library: &str| db.connection.query_row("SELECT urls FROM library_asset_sources WHERE library=?1 AND asset=?2", params![library,id], |row| row.get::<_,String>(0)).optional().unwrap().map(|urls| serde_json::from_str::<Value>(&urls).unwrap());
        db.connection.execute("INSERT INTO library_asset_sources(library,asset,urls) VALUES(?1,?2,?3)", params![local.id,id,json!([local_source]).to_string()]).unwrap();
        let remote = |id: &str, name, records| json!({"_id":id,"name":name,"revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":records});
        let enrolled = db.create("Owned").unwrap();
        db.edit(&enrolled, None, Some(Match { kind: "rich_text".into(), replace: format!("![](typerelay-asset:{id})"), ..Default::default() })).unwrap();
        db.enroll("Owned").unwrap();
        let (seq, operation) = db.next_pending().unwrap().unwrap();
        let created = remote(owned, "Owned", operation["body"]["snippets"].clone());
        db.apply(&json!({"library":created}), Some((seq, &operation))).unwrap();
        let libraries = json!([created, remote(unrelated, "Unrelated", json!([]))]);
        let assets = json!([{"id":id,"library_source_urls":{owned:[proven],unrelated:[proven]}}]);
        db.apply(&json!({"libraries":libraries,"accessible":[owned,unrelated],"assets":assets}), None).unwrap();
        assert_eq!(binding(owned), Some(json!([proven])));
        assert!(binding(unrelated).is_none(), "an unreferenced image must not gain a source");
        assert_eq!(db.asset(&id).unwrap().unwrap().0["uploaded"], false);

        crate::sync::Sync::new(fixture.directory.parent().unwrap().to_owned(), fixture.directory.clone()).unwrap().disconnect().unwrap();
        db.apply(&json!({"libraries":libraries,"accessible":[owned,unrelated],"assets":[{"id":id,"source_urls":[]}]}), None).unwrap();
        assert!(binding(owned).is_none(), "the next actor must not inherit a cloud binding");
        assert_eq!(binding(&local.id), Some(json!([local_source])));
        assert_eq!(db.asset(&id).unwrap().unwrap().0["source_urls"], json!([local_source]));
    }

    #[test]
    fn usage_queue_survives_restart_and_isolates_accounts() {
        let root=tempfile::tempdir().unwrap();
        let identity=json!({"server":"https://example.test","account":"one","user":"owner"});
        let event=Database::usage_event("111111111111111111111111","snippet",true,"insert","desktop",42);
        { let db=Database::open(root.path()).unwrap(); db.queue_usage(&identity,&event).unwrap(); db.queue_usage(&identity,&event).unwrap(); }
        let db=Database::open(root.path()).unwrap();
        assert_eq!(db.pending_usage(&identity).unwrap(),vec![event.clone()]);
        assert!(db.pending_usage(&json!({"server":"https://other.test","account":"one","user":"owner"})).unwrap().is_empty());
        assert!(db.pending_usage(&json!({"server":"https://example.test","account":"one","user":"other"})).unwrap().is_empty());
        db.acknowledge_usage(&[event["event_id"].clone()]).unwrap();
        assert!(db.pending_usage(&identity).unwrap().is_empty());
        let file=db.create("Local").unwrap(); db.set_meta("statistics_identity",&identity).unwrap(); db.usage(&file.id,"snippet","copy","terminal",40).unwrap(); assert!(db.pending_usage(&identity).unwrap().is_empty());
    }
    #[test]
    fn usage_follows_remap_and_other_identities_are_dropped() {
        let root=tempfile::tempdir().unwrap(); let db=Database::open(root.path()).unwrap();
        let identity=json!({"server":"https://example.test","account":"one","user":"owner"}); let other=json!({"server":"https://example.test","account":"two","user":"owner"});
        let file=db.create("Local").unwrap(); db.enroll("Local").unwrap(); db.set_meta("statistics_identity",&identity).unwrap(); db.usage(&file.id,"snippet","copy","terminal",4).unwrap();
        db.queue_usage(&other,&Database::usage_event("222222222222222222222222","snippet",false,"insert","desktop",1)).unwrap();
        db.remap(&file.id,"333333333333333333333333").unwrap(); assert_eq!(db.pending_usage(&identity).unwrap()[0]["library"],"333333333333333333333333");
        db.retain_usage(Some(&identity)).unwrap(); assert!(db.pending_usage(&other).unwrap().is_empty()); assert_eq!(db.pending_usage(&identity).unwrap().len(),1);
        db.retain_usage(None).unwrap(); assert!(db.pending_usage(&identity).unwrap().is_empty());
    }
    fn legacy_dismiss(connection: &Connection, id: &str) {
        let transaction = connection.unchecked_transaction().unwrap();
        let reason: String = transaction.query_row("DELETE FROM recovery WHERE id=?1 RETURNING reason", [id], |row| row.get(0)).unwrap();
        transaction.execute("DELETE FROM meta WHERE key='last_failure' AND value=?1 AND NOT EXISTS(SELECT 1 FROM recovery WHERE reason=?2)", params![json!(reason).to_string(), reason]).unwrap();
        transaction.commit().unwrap();
    }

    #[test]
    fn recovery_lists_reason_and_dismisses() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open(root.path()).unwrap();
        let other_connection = Connection::open(root.path().join("typerelay.sqlite")).unwrap();
        let reason = "Server 410: Library is gone";
        let operation = json!({"kind":"edit","library":"library","body":{"changes":[{"id":"first","value":{"trigger":"hi","content":{"text":"Hi"}}},{"id":"second"}]}});
        let unrelated = db.recover("library", Some("other"), &json!({"content":{"text":"Other edit"}}), reason).unwrap();
        db.set_meta("last_failure_recovery", &json!([unrelated])).unwrap();
        db.record_failed_operation(&operation, reason).unwrap();
        db.record_failed_operation(&operation, reason).unwrap();
        assert_eq!(db.meta("last_failure_recovery").unwrap(), None);
        let rows = db.recovery().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1]["reason"], reason);
        assert_eq!(rows[1]["snippet"], "first");
        assert_eq!(rows[1]["data"]["value"]["content"]["text"], "Hi");
        assert_eq!(db.latest_recovery_failure().unwrap(), (Some(reason.into()), Some(reason.into()), true));
        legacy_dismiss(&other_connection, rows[1]["id"].as_str().unwrap());
        assert_eq!(db.meta("last_failure").unwrap(), Some(json!(reason)));
        legacy_dismiss(&other_connection, rows[2]["id"].as_str().unwrap());
        assert_eq!(db.recovery().unwrap()[0]["id"], unrelated);
        assert_eq!(db.meta("last_failure").unwrap(), None);
        assert_eq!(db.meta("last_failure_link").unwrap(), None);
        db.set_meta("staged", &json!({"large":true})).unwrap();
        assert!(Database::open(root.path()).unwrap().meta("staged").unwrap().is_none());
    }

    #[test]
    fn dismiss_keeps_unlinked_failures_with_the_same_reason() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open(root.path()).unwrap();
        let legacy = Connection::open(root.path().join("typerelay.sqlite")).unwrap();
        let reason = "Server 403: Library is read-only";
        let edit = json!({"kind":"edit","library":"library","body":{"changes":[{"id":"snippet"}]}});
        for kind in ["merge_local", "merge_synced", "unlinked"] {
            db.record_failed_operation(&edit, reason).unwrap();
            if kind == "unlinked" {
                db.set_meta("last_failure", &json!(reason)).unwrap();
            } else {
                db.record_failed_operation(&json!({"kind":kind}), reason).unwrap();
            }
            assert_eq!(db.latest_recovery_failure().unwrap(), (Some(reason.into()), Some(reason.into()), false));
            let rows = db.recovery().unwrap();
            assert_eq!(rows.len(), 1);
            legacy_dismiss(&legacy, rows[0]["id"].as_str().unwrap());
            assert_eq!(db.meta("last_failure").unwrap(), Some(json!(reason)));
        }
    }

    #[test]
    fn legacy_sql_failure_overwrite_severs_recovery_provenance() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open(root.path()).unwrap();
        let legacy = Connection::open(root.path().join("typerelay.sqlite")).unwrap();
        let reason = "Server 422: Invalid snippet \"é\"\nCheck its content ";
        let edit = json!({"kind":"edit","library":"library","body":{"changes":[{"id":"snippet"}]}});
        for latest in ["Server 403: Library is read-only", reason] {
            db.record_failed_operation(&edit, reason).unwrap();
            assert_eq!(db.latest_recovery_failure().unwrap(), (Some(reason.into()), Some(reason.into()), true));
            let rows = db.recovery().unwrap();
            let id = rows[0]["id"].as_str().unwrap();
            let stored: String = legacy.query_row("SELECT value FROM meta WHERE key='last_failure'", [], |row| row.get(0)).unwrap();
            let old_reader_value: Value = serde_json::from_str(&stored).unwrap();
            assert_eq!(old_reader_value.as_str(), Some(reason));
            assert_eq!(db.meta("last_failure").unwrap(), Some(json!(reason)));

            // The older writer leaves split-key metadata behind. SQLite discards the outdated link.
            legacy.execute("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value", params!["last_failure",json!(latest).to_string()]).unwrap();
            assert!(db.meta("last_failure_link").unwrap().is_none());
            assert_eq!(db.latest_recovery_failure().unwrap(), (Some(reason.into()), Some(latest.into()), false));
            legacy.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('last_failure_recovery',?1)", [json!([id]).to_string()]).unwrap();
            assert_eq!(db.latest_recovery_failure().unwrap(), (Some(reason.into()), Some(latest.into()), false));
            legacy_dismiss(&legacy, id);
            assert!(db.recovery().unwrap().is_empty());
            assert_eq!(db.meta("last_failure").unwrap(), Some(json!(latest)));
            assert_eq!(db.latest_recovery_failure().unwrap(), (None, Some(latest.into()), false));
        }
    }

    #[test]
    fn legacy_rejection_links_its_own_recovery_in_either_dismissal_order() {
        for mode in ["old-first", "new-first", "reused"] {
            let root = tempfile::tempdir().unwrap();
            let db = Database::open(root.path()).unwrap();
            let legacy = Connection::open(root.path().join("typerelay.sqlite")).unwrap();
            let reason = "Server 403: Library is read-only";
            let first = json!({"id":"snippet","value":{"text":"First edit"}});
            let latest = if mode == "reused" { first.clone() } else { json!({"id":"snippet","value":{"text":"New edit"}}) };
            db.record_failed_operation(&json!({"kind":"edit","library":"library","body":{"changes":[first]}}), reason).unwrap();
            let original = db.recovery().unwrap()[0]["id"].as_str().unwrap().to_owned();
            let rejected = json!({"kind":"edit","library":"library","body":{"changes":[latest]}});
            db.queue(&rejected).unwrap();

            let transaction = legacy.unchecked_transaction().unwrap();
            let data = latest.to_string();
            transaction.execute("INSERT INTO recovery(id,library,snippet,data,reason)
                SELECT 'new-edit','library','snippet',?1,?2 WHERE NOT EXISTS(SELECT 1 FROM recovery WHERE library='library' AND snippet='snippet' AND data=?1)", params![data, reason]).unwrap();
            transaction.execute("DELETE FROM outbox", []).unwrap();
            transaction.execute("INSERT INTO meta(key,value) VALUES('last_failure',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value", [json!(reason).to_string()]).unwrap();
            transaction.commit().unwrap();

            let linked_id = if mode == "reused" { original.as_str() } else { "new-edit" };
            assert_eq!(db.meta("last_failure_link").unwrap().unwrap()["recovery_ids"], json!([linked_id]));
            if mode == "old-first" {
                legacy_dismiss(&legacy, &original);
                assert_eq!(db.meta("last_failure").unwrap(), Some(json!(reason)));
            }
            legacy_dismiss(&legacy, linked_id);
            assert_eq!(db.meta("last_failure").unwrap(), None);
            if mode == "new-first" { db.dismiss_recovery(&original).unwrap(); }
            assert!(db.recovery().unwrap().is_empty());
        }
    }

    #[test]
    fn upgrade_clears_only_orphaned_exact_failure_links() {
        for case in ["dismissed", "remaining", "legacy-overwrite"] {
            let root = tempfile::tempdir().unwrap();
            let db = Database::open(root.path()).unwrap();
            let reason = "Server 403: Library is read-only";
            db.record_failed_operation(&json!({"kind":"edit","library":"library","body":{"changes":[{"id":"snippet"}]}}), reason).unwrap();
            let original = db.recovery().unwrap()[0]["id"].as_str().unwrap().to_owned();
            // Model the previous schema and a dismissal before the cleanup triggers were installed.
            db.connection.execute_batch("DROP TRIGGER legacy_failure_write; DROP TRIGGER legacy_failure_capture; DROP TRIGGER recovery_clear_failure;").unwrap();
            if case == "legacy-overwrite" { db.set_meta("last_failure", &json!(reason)).unwrap(); }
            if case != "remaining" { db.dismiss_recovery(&original).unwrap(); }
            assert_eq!(db.meta("last_failure").unwrap(), Some(json!(reason)));
            let reopened = Database::open(root.path()).unwrap();
            assert_eq!(reopened.meta("last_failure").unwrap(), (case != "dismissed").then(|| json!(reason)));
            assert_eq!(reopened.meta("last_failure_link").unwrap().is_some(), case != "dismissed");
        }
    }

    #[test]
    fn legacy_batch_rejection_matches_saved_item_and_record() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open(root.path()).unwrap();
        let item = json!({"id":"snippet","base_revision":2});
        let record = json!({"id":"snippet","content":{"text":"Saved text"}});
        let operation = json!({"kind":"batch","library":"library","body":{"action":"move","items":[item]},"records":[record]});
        let reason = "Server 403: Library is read-only";
        let unrelated = db.recover("library", Some("snippet"), &json!({"action":"move","item":item,"record":null}), reason).unwrap();
        let expected = db.recover_operation(&operation, reason).unwrap();
        db.queue(&operation).unwrap();
        db.connection.execute("DELETE FROM outbox", []).unwrap();
        db.set_meta("last_failure", &json!(reason)).unwrap();
        assert_eq!(db.meta("last_failure_link").unwrap().unwrap()["recovery_ids"], json!(expected));
        db.dismiss_recovery(&expected[0]).unwrap();
        assert_eq!(db.meta("last_failure").unwrap(), None);
        assert_eq!(db.recovery().unwrap()[0]["id"], unrelated);
    }

    #[test]
    fn packed_failure_is_migrated_for_legacy_readers_and_still_matches_recovery() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open(root.path()).unwrap();
        let reason = "Server 422: Invalid snippet";
        for reopen in [true, false] {
            let id = db.recover("library", Some("snippet"), &json!({"content":"Rejected"}), reason).unwrap();
            db.set_meta("last_failure", &json!({"message":reason,"recovery_ids":[id]})).unwrap();
            let migrated = reopen.then(|| Database::open(root.path()).unwrap());
            let reader = migrated.as_ref().unwrap_or(&db);
            if reopen {
                let stored: String = db.connection.query_row("SELECT value FROM meta WHERE key='last_failure'", [], |row| row.get(0)).unwrap();
                assert_eq!(serde_json::from_str::<String>(&stored).unwrap(), reason);
            }
            assert_eq!(reader.latest_recovery_failure().unwrap(), (Some(reason.into()), Some(reason.into()), true));
            assert_eq!(reader.meta("last_failure").unwrap(), Some(json!(reason)));
            reader.dismiss_recovery(&id).unwrap();
            assert_eq!(reader.meta("last_failure").unwrap(), None);
        }
    }

    #[test]
    fn failed_operation_rolls_back_recovery_and_provenance_if_message_write_fails() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let old = json!({"kind":"edit","library":"library","body":{"changes":[{"id":"old"}]}});
        db.record_failed_operation(&old, "Previous failure").unwrap();
        let recovery_before = db.recovery().unwrap();
        let link_before = db.meta("last_failure_link").unwrap();
        db.connection.execute_batch("CREATE TRIGGER reject_failure_write BEFORE UPDATE OF value ON meta
            WHEN NEW.key='last_failure' BEGIN SELECT RAISE(ABORT, 'test write failure'); END;").unwrap();

        let new = json!({"kind":"edit","library":"library","body":{"changes":[{"id":"new"}]}});
        assert!(db.record_failed_operation(&new, "New failure").is_err());
        assert_eq!(db.meta("last_failure").unwrap(), Some(json!("Previous failure")));
        assert_eq!(db.meta("last_failure_link").unwrap(), link_before);
        assert_eq!(db.recovery().unwrap(), recovery_before);
    }

    #[test]
    fn dismiss_clears_the_bulk_cancellation_linked_to_recovery() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let library = "0123456789abcdef01234567";
        let records = ["one", "two"].map(|id| json!({"id":id,"trigger":id,"title":"","content":{"version":1,"type":"plain_text","text":id},"revision":1,"state":"active","position":0}));
        db.apply(&json!({"libraries":[{"_id":library,"name":"Synced","state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true},"records":records}]}), None).unwrap();
        let file = db.editor_id(library).unwrap();
        let items = db.batch_items(&file, &file.ids).unwrap();
        db.batch(library, None, &items).unwrap();
        db.apply(&json!({"tombstones":[{"library":library,"id":"one","revision":2}]}), None).unwrap();
        let rows = db.recovery().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["snippet"], "two");
        assert_eq!(db.latest_recovery_failure().unwrap(), (Some("A selected snippet was permanently removed".into()), Some("A selected snippet was permanently removed; the bulk action was cancelled".into()), true));
        db.dismiss_recovery(rows[0]["id"].as_str().unwrap()).unwrap();
        assert_eq!(db.meta("last_failure").unwrap(), None);
    }

    #[test]
    fn legacy_receipt_recovers_an_unmatched_offline_edit_without_recreating_it() {
        use base64::Engine as _;
        use sha2::Digest as _;
        let fixture = Fixture::new();
        let db = fixture.db();
        let source = "matches: [{trigger: tw, replace: Original}]";
        let file = db.import("Legacy", source).unwrap();
        let mut remote = json!({"_id":"remote","name":"Legacy","revision":2,"state":"active","permissions":{"read":true,"edit":true},"records":db.records(&file.id).unwrap()});
        remote["records"][0]["trigger"] = json!("renamed");
        db.enroll_id(&file.id).unwrap();
        db.set_meta("legacy_pending", &json!({"source":source})).unwrap();
        let png = base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap();
        let asset = format!("{:x}", sha2::Sha256::digest(&png));
        db.put_asset(&json!({"id":asset,"mime_type":"image/png","width":1,"height":1,"source_urls":[]}), &png, false).unwrap();
        let edit = Match { trigger:"tw".into(), title:"Offline".into(), replace:format!("**Edited**\n\n![](typerelay-asset:{asset})"), kind:"rich_text".into(), ..Default::default() };
        db.edit(&file, Some(0), Some(edit.clone())).unwrap();
        db.reconcile_legacy("Legacy", &remote, source, &json!({})).unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.meta("legacy_pending").unwrap(), Some(Value::Null));
        assert_eq!(db.records("remote").unwrap(), remote["records"].as_array().unwrap().clone());
        let rows = db.recovery().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["library"], "remote");
        assert_eq!(rows[0]["snippet"], file.ids[0]);
        assert_eq!(rows[0]["data"], edit.value());
        assert!(Database::recovery_has_assets(&rows[0]));
        db.connection.execute("UPDATE assets SET created_at=0", []).unwrap();
        db.cleanup().unwrap();
        db.export_recovery(rows[0]["id"].as_str().unwrap(), &fixture.directory.join("Recovery.typerelay.zip")).unwrap();
    }

    #[test]
    fn legacy_receipt_never_edits_or_deletes_reused_abbreviations() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let source = "matches: [{trigger: tw, replace: Original}, {trigger: old, replace: Deleted}]";
        let file = db.import("Legacy", source).unwrap();
        let mut remote = json!({"_id":"remote","name":"Legacy","revision":2,"state":"active","permissions":{"read":true,"edit":true},"records":db.records(&file.id).unwrap()});
        remote["records"][0]["id"] = json!("replacement");
        remote["records"][1]["id"] = json!("other");
        let versions = json!({(file.ids[0].clone()):1,(file.ids[1].clone()):1});
        let edit = Match { trigger:"tw".into(), replace:"Changed".into(), ..Default::default() };
        let file = db.edit(&file, Some(0), Some(edit.clone())).unwrap();
        db.edit(&file, Some(1), None).unwrap();
        db.reconcile_legacy("Legacy", &remote, source, &versions).unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.records("remote").unwrap(), remote["records"].as_array().unwrap().clone());
        let rows = db.recovery().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["snippet"], file.ids[0]);
        assert_eq!(rows[0]["data"], edit.value());
    }

    #[test]
    fn legacy_empty_receipt_cannot_overwrite_a_concurrent_addition() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let file = db.import("Legacy", "matches: [{trigger: tw, replace: Offline}]").unwrap();
        let mut records = db.records(&file.id).unwrap();
        records[0]["id"] = json!("other-device");
        records[0]["content"]["text"] = json!("Other device");
        let remote = json!({"_id":"remote","name":"Legacy","revision":1,"state":"active","permissions":{"read":true,"edit":true},"records":records});
        db.reconcile_legacy("Legacy", &remote, "matches: []", &json!({})).unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.records("remote").unwrap(), records);
        assert_eq!(db.recovery().unwrap()[0]["data"], file.entries[0].value());
    }

    #[test]
    fn legacy_receipt_keeps_structured_offline_edits_and_additions() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let source = "matches: [{trigger: tw, replace: Original}]";
        let file = db.import("Legacy", source).unwrap();
        let remote = json!({"_id":"remote","name":"Legacy","revision":1,"state":"active","permissions":{"read":true,"edit":true},"records":db.records(&file.id).unwrap()});
        let code = Match { trigger:"tw".into(), title:"Edited".into(), replace:"let answer = 42;".into(), kind:"code".into(), language:"rust".into(), ..Default::default() };
        let rich = Match { title:"Added".into(), replace:"**New**".into(), kind:"rich_text".into(), ..Default::default() };
        let file = db.edit(&file, Some(0), Some(code.clone())).unwrap();
        db.edit(&file, None, Some(rich.clone())).unwrap();
        db.reconcile_legacy("Legacy", &remote, source, &json!({})).unwrap();
        let pending = db.pending().unwrap();
        assert_eq!(pending.len(), 1);
        let changes = &pending[0].1["body"]["changes"];
        assert_eq!(changes[0]["value"], code.value());
        assert_eq!(changes[1]["value"], rich.value());
        assert_eq!(db.editor_id("remote").unwrap().entries, vec![code, rich]);
    }

    #[test]
    fn enrollment_never_substitutes_a_replacement_with_the_same_name() {
        let fixture = Fixture::new();
        let db = fixture.db();
        let selected = db.create("Alpha").unwrap();
        for (revision, action) in [(1,"trash"), (2,"purge")] {
            db.trash_action(&json!({"type":"library","id":selected.id,"library":selected.id,"revision":revision}), action).unwrap();
        }
        let replacement = db.create("Alpha").unwrap();
        assert!(db.enroll_id(&selected.id).is_err());
        assert!(!db.synced(&replacement.id).unwrap());
        assert!(!db.has_pending().unwrap());
    }

    #[test]
    fn editor_id_returns_original_library_after_rename_and_name_reuse() {
        let root=tempfile::tempdir().unwrap(); let db=Database::open(root.path()).unwrap();
        let original=db.import("Alpha","matches: [{trigger: a, replace: Original}]").unwrap();
        db.connection.execute("UPDATE libraries SET name='Renamed' WHERE id=?1",[&original.id]).unwrap();
        let other=db.import("Alpha","matches: [{trigger: b, replace: Other}]").unwrap();
        let opened=db.editor_id(&original.id).unwrap(); assert_eq!(opened.id,original.id); assert_eq!(opened.name,"Renamed"); assert_eq!(opened.entries[0].replace,"Original");
        assert_eq!(db.editor_id(&other.id).unwrap().entries[0].replace,"Other"); assert!(db.editor_id("missing").is_err());
    }
}

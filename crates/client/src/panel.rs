//! Shared, offline-only search and immutable selection validation for desktop panels.
use crate::{clipboard_payload::{ClipboardPayload, ClipboardStep}, database::Database, editor::Paths};
use anyhow::{Context, Result, ensure};
use rusqlite::TransactionBehavior;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, fs, path::Path};
use base64::{Engine as _,engine::general_purpose::STANDARD};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Hit { pub id: String, pub library: String, pub library_name: String, pub revision: i64, pub fingerprint: String, pub title: String, pub abbreviation: String, pub preview: String }
#[derive(Debug, Serialize, Deserialize)]
pub struct EditTarget { pub library: String, pub id: String, pub revision: i64, pub fingerprint: String }
impl From<&Hit> for EditTarget {
    fn from(hit: &Hit) -> Self {
        Self { library: hit.library.clone(), id: hit.id.clone(), revision: hit.revision, fingerprint: hit.fingerprint.clone() }
    }
}
pub type LauncherMember = (String, String);
#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LauncherLists { pins: Vec<LauncherMember>, lists: Vec<LauncherList> }
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct LauncherList { name: String, members: Vec<LauncherMember> }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PanelSettings { pub shortcut: String, pub launch_at_login: bool, pub keyboard: String, pub keyboard_fallback: String }
impl Default for PanelSettings { fn default() -> Self { Self { shortcut: "Ctrl+Shift+Semicolon".into(), launch_at_login: true, keyboard: String::new(), keyboard_fallback: String::new() } } }
pub struct Panel;
impl Panel {
    pub fn recovery(directory: &Path) -> Result<serde_json::Value> {
        let db = Database::open(directory)?;
        let mut rows = db.recovery()?;
        for row in &mut rows {
            if Database::recovery_has_assets(row) {
                let id = row["id"].as_str().context("Recovery ID missing")?;
                let preserved = db.meta(&format!("tui_recovery_preserved:{id}"))?.is_some_and(|value| value == true);
                row["has_images"] = true.into();
                row["preserved"] = preserved.into();
            }
        }
        Ok(rows.into())
    }
    pub fn dismiss_recovery(directory: &Path, id: &str) -> Result<()> {
        let db = Database::open(directory)?;
        let row = db.recovery()?.into_iter().find(|row| row["id"] == id).context("Recovery removed; reopen Recovery")?;
        ensure!(!Database::recovery_has_assets(&row) || db.meta(&format!("tui_recovery_preserved:{id}"))?.is_some_and(|value| value == true), "Export this edit with images as a .typerelay.zip bundle before dismissing it. In the TUI, press F12, select the edit and press e.");
        db.dismiss_recovery(id)
    }
    pub fn conflicts(directory:&Path)->Result<serde_json::Value>{Ok(serde_json::Value::Array(Database::open(directory)?.review_conflicts()?))}
    pub fn libraries(directory:&Path)->Result<serde_json::Value> {
		let db=Database::open(directory)?;let transaction=db.connection.unchecked_transaction()?;let mut rows=Vec::new();let merging=db.pending_merges()?;let libraries=db.libraries()?;let synced=libraries.iter().filter_map(|library|library["_id"].as_str().map(|id|(id.to_owned(),db.synced(id).unwrap_or(false)))).collect::<std::collections::BTreeMap<_,_>>();for library in &libraries{if library["state"]!="active"{continue;}let id=library["_id"].as_str().context("Missing library ID")?;let snippets=db.records(id)?.iter().filter(|record|record["state"]=="active").count();let merge_pending=merging.contains(id);let source_synced=synced.get(id).copied().unwrap_or(false);let destination=libraries.iter().any(|candidate|{let candidate_id=candidate["_id"].as_str().unwrap_or("");candidate_id!=id&&candidate["state"]=="active"&&candidate["permissions"]["edit"]==true&&!merging.contains(candidate_id)&&!(source_synced&&!synced.get(candidate_id).copied().unwrap_or(false))});rows.push(serde_json::json!({"id":id,"version":db.merge_version(id)?,"name":library["name"],"synced":source_synced,"snippets":snippets,"can_merge":snippets>0&&library["permissions"]["manage"]==true&&!merge_pending&&destination,"merge_pending":merge_pending}));}
        transaction.commit()?;Ok(serde_json::json!(rows))
    }
	pub fn merge_destinations(directory:&Path,source:&str)->Result<serde_json::Value>{let db=Database::open(directory)?;let transaction=db.connection.unchecked_transaction()?;let mut rows=Vec::new();for library in db.merge_destinations(source)?{let id=library["_id"].as_str().context("Missing library ID")?;rows.push(serde_json::json!({"id":id,"version":db.merge_version(id)?,"name":library["name"],"shared":library["shared"] == true,"synced":db.synced(id)?,"snippets":db.records(id)?.iter().filter(|record|record["state"]=="active").count()}));}transaction.commit()?;Ok(serde_json::json!(rows))}
    pub fn settings(root: &Path) -> Result<PanelSettings> {
        match fs::read(root.join("panel.json")) { Ok(bytes) => Ok(serde_json::from_slice(&bytes)?), Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(PanelSettings::default()), Err(error) => Err(error.into()) }
    }
    pub fn save_settings(root: &Path, settings: &PanelSettings) -> Result<()> { Self::shortcut(&settings.shortcut)?; Paths::atomic_write(&root.join("panel.json"), &serde_json::to_vec(settings)?, false) }
    /// Linux evdev codes and modifier groups; portable validation shares the same supported keys.
    pub fn shortcut(value: &str) -> Result<(u16, Vec<&'static [u16]>)> {
        let parts: Vec<_> = value.split('+').collect(); ensure!((2..=5).contains(&parts.len()), "Use modifiers plus one key, e.g. Ctrl+Shift+Semicolon");
        let mut modifiers: Vec<&'static [u16]> = Vec::new();
        for part in &parts[..parts.len()-1] { let keys: &'static [u16] = match *part { "Ctrl" | "Control" => &[29,97], "Shift" => &[42,54], "Alt" => &[56,100], "Super" | "Meta" => &[125,126], _ => anyhow::bail!("Unknown shortcut modifier") }; ensure!(!modifiers.contains(&keys), "Repeated shortcut modifier"); modifiers.push(keys); }
        let key = *parts.last().unwrap();
        let code = match key { "Comma" => 51, "Space" => 57, "Period" => 52, "Slash" => 53, "Semicolon" => 39, _ => {
            let names = ["A","B","C","D","E","F","G","H","I","J","K","L","M","N","O","P","Q","R","S","T","U","V","W","X","Y","Z","0","1","2","3","4","5","6","7","8","9","F1","F2","F3","F4","F5","F6","F7","F8","F9","F10","F11","F12"];
            let codes = [30,48,46,32,18,33,34,35,23,36,37,38,50,49,24,25,16,19,31,20,22,47,17,45,21,44,11,2,3,4,5,6,7,8,9,10,59,60,61,62,63,64,65,66,67,68,87,88];
            codes[names.iter().position(|name| *name == key).context("Unsupported shortcut key; use A–Z, 0–9, F1–F12, Comma, Period, Slash, Semicolon or Space")?]
        }};
        Ok((code, modifiers))
    }
    fn typo_distance(left: &str, right: &str, limit: usize) -> usize {
        let left:Vec<_>=left.chars().collect();let right:Vec<_>=right.chars().collect();if left.len().abs_diff(right.len())>limit{return limit+1;}
        let mut previous:Vec<_>=(0..=right.len()).collect();let mut before=previous.clone();
        for(i,a)in left.iter().enumerate(){let mut current=vec![limit+1;right.len()+1];current[0]=i+1;for j in i.saturating_sub(limit)..right.len().min(i+limit+1){current[j+1]=(previous[j+1]+1).min(current[j]+1).min(previous[j]+usize::from(*a!=right[j]));if i>0&&j>0&&*a==right[j-1]&&left[i-1]==right[j]{current[j+1]=current[j+1].min(before[j-1]+1);}}if *current.iter().min().unwrap()>limit{return limit+1;}before=previous;previous=current;}
        previous[right.len()]
    }
    fn search_transaction(db: &Database, behavior: TransactionBehavior) -> Result<rusqlite::Transaction<'_>> {
        loop {
            db.search_index()?;
            let transaction = rusqlite::Transaction::new_unchecked(&db.connection, behavior)?;
            if db.connection.query_row("SELECT built=version FROM search_state WHERE id=1", [], |row| row.get::<_,bool>(0))? { return Ok(transaction); }
            transaction.rollback()?;
        }
    }
    pub fn search(directory: &Path, query: &str, scope: Option<&str>) -> Result<Vec<Hit>> {
        if query.trim().is_empty() { return Ok(Vec::new()); }
        Self::search_page(directory, query, scope, None, 0, 50)
    }
    pub fn launcher_search(directory: &Path, query: &str, members: Option<&[LauncherMember]>, offset: u32, limit: u32) -> Result<Vec<Hit>> {
        ensure!((1..=1000).contains(&limit), "Invalid launcher page size");
        Self::search_page(directory, query, None, members, offset, limit)
    }
    fn search_page(directory: &Path, query: &str, scope: Option<&str>, members: Option<&[LauncherMember]>, offset: u32, limit: u32) -> Result<Vec<Hit>> {
        let query = query.trim().to_lowercase();
        ensure!(query.len()<=512, "Search is too long");
        if members.is_some_and(|pairs| pairs.is_empty()) { return Ok(Vec::new()); }
        let db=Database::open(directory)?;
        let transaction=Self::search_transaction(&db, TransactionBehavior::Deferred)?;
        let mut values: Vec<rusqlite::types::Value> = vec![query.clone().into(), scope.map(str::to_owned).into(), members.map(serde_json::to_string).transpose()?.into(), i64::from(offset).into(), i64::from(limit).into()];
        let (matches, order) = if query.is_empty() {
            ("1".to_owned(), "COALESCE(NULLIF(trim(title),''),abbreviation) COLLATE NOCASE,library,id".to_owned())
        } else {
            db.connection.execute_batch("CREATE VIRTUAL TABLE temp.search_query USING fts5(text,tokenize='unicode61 remove_diacritics 2'); CREATE VIRTUAL TABLE temp.query_vocab USING fts5vocab(search_query,'row');")?;db.connection.execute("INSERT INTO temp.search_query(text) VALUES(?1)",[&query])?;
            let tokens=db.connection.prepare("SELECT term FROM temp.query_vocab ORDER BY term")?.query_map([],|row|row.get::<_,String>(0))?.collect::<std::result::Result<Vec<_>,_>>()?;ensure!(tokens.len()<=32,"Use at most 32 search words");if tokens.is_empty(){return Ok(Vec::new());}
            let mut clauses=Vec::new();let mut counts=Vec::new();let mut exact=Vec::new();
            for token in tokens {
                let literal=format!("\"{}\"*",token.replace('"',"\"\""));values.push(literal.clone().into());exact.push(format!("(rowid IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?{}))",values.len()));
                let length=token.chars().count();let limit=if length>=8{2}else if length>=4{1}else{0};let mut alternatives=vec![literal];
                if limit>0 {let mut statement=db.connection.prepare("SELECT term FROM search_vocab WHERE length(term) BETWEEN ?1 AND ?2")?;let candidates=statement.query_map(rusqlite::params![(length-limit) as i64,(length+limit) as i64],|row|row.get::<_,String>(0))?;let mut corrections=Vec::new();for term in candidates{let term=term?;let distance=Self::typo_distance(&token,&term,limit);if distance>0&&distance<=limit{corrections.push((distance,term));}}corrections.sort();for(_,term)in corrections.into_iter().take(8){alternatives.push(format!("\"{}\"",term.replace('"',"\"\"")));}}
                let clause=format!("({})",alternatives.join(" OR "));values.push(clause.clone().into());counts.push(format!("(rowid IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?{}))",values.len()));clauses.push(clause);
            }
            values.push(clauses.join(" OR ").into());
            let matches = format!("search_fts MATCH ?{}", values.len());
            let order = format!("CASE WHEN lower(abbreviation)=?1 THEN 0 WHEN substr(lower(abbreviation),1,length(?1))=?1 THEN 1 WHEN instr(lower(title),?1)>0 OR instr(lower(body),?1)>0 THEN 2 ELSE 3 END, ({}) DESC, ({}) DESC, bm25(search_fts,0,0,0,0,10,5,1),lower(library_name),lower(abbreviation),lower(title),id,library",counts.join("+"),exact.join("+"));
            (matches, order)
        };
        let sql = format!("SELECT id,library,library_name,revision,title,abbreviation,substr(body,1,800),
            (SELECT data FROM snippets WHERE id=search_fts.id AND library=search_fts.library)
            FROM search_fts WHERE {matches} AND (?2 IS NULL OR library=?2)
                AND (?3 IS NULL OR (library,id) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?3)))
            ORDER BY {order} LIMIT ?5 OFFSET ?4");
        let mut statement=db.connection.prepare(&sql)?;
        let mut results=statement.query(rusqlite::params_from_iter(values))?;
        let mut hits=Vec::new();
        while let Some(row)=results.next()? {
            let record=serde_json::from_str(&row.get::<_,String>(7)?)?;
            hits.push(Hit{id:row.get(0)?,library:row.get(1)?,library_name:row.get(2)?,revision:row.get(3)?,title:row.get(4)?,abbreviation:row.get(5)?,preview:row.get(6)?,fingerprint:Database::fingerprint(&record)?});
        }
        drop(results);
        drop(statement);
        transaction.commit()?;Ok(hits)
    }
    pub fn launcher_lists(directory: &Path, value: Option<LauncherLists>) -> Result<LauncherLists> {
        let db = Database::open(directory)?;
        let writing = value.is_some();
        let behavior = if writing { TransactionBehavior::Immediate } else { TransactionBehavior::Deferred };
        let transaction = Self::search_transaction(&db, behavior)?;
        let mut preferences = match value {
            Some(value) => value,
            None => db.meta("launcher_lists")?.map(serde_json::from_value).transpose()?.unwrap_or_default(),
        };
        if writing {
            let mut names = HashSet::from(["all snippets".to_owned(), "pinned".to_owned()]);
            for list in &mut preferences.lists {
                list.name = list.name.trim().to_owned();
                ensure!(!list.name.is_empty() && list.name.chars().count() <= 48, "List names must contain 1 to 48 characters");
                ensure!(names.insert(list.name.to_lowercase()), "List names must be unique");
            }
            for members in std::iter::once(&preferences.pins).chain(preferences.lists.iter().map(|list| &list.members)) {
                let mut seen = HashSet::new();
                for pair in members {
                    ensure!(!pair.0.trim().is_empty() && !pair.1.trim().is_empty(), "Invalid snippet reference");
                    ensure!(seen.insert(pair), "Duplicate snippet reference");
                }
            }
        }
        if !preferences.pins.is_empty() || preferences.lists.iter().any(|list| !list.members.is_empty()) {
            let available = db.connection.prepare("SELECT library,id FROM search_fts")?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<HashSet<LauncherMember>>>()?;
            preferences.pins.retain(|pair| available.contains(pair));
            for list in &mut preferences.lists { list.members.retain(|pair| available.contains(pair)); }
        }
        if writing { db.set_meta("launcher_lists", &serde_json::to_value(&preferences)?)?; }
        transaction.commit()?;
        Ok(preferences)
    }
    pub fn personal_rows(directory: &Path, hits: &[Hit]) -> Result<serde_json::Value> {
        if hits.is_empty() { return Ok(serde_json::json!([])); }
        let db = Database::open(directory)?;
        let transaction = Self::search_transaction(&db, TransactionBehavior::Deferred)?;
        // The search index covers every readable, active snippet, including matches outside the result limit.
        let collisions = db.connection.prepare("SELECT abbreviation FROM search_fts WHERE abbreviation<>'' GROUP BY abbreviation HAVING count(*)>1")?.query_map([], |row| row.get::<_,String>(0))?.collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
        let overrides = db.personal_state()?;
        let capable = db.meta("personal_capability")? == Some(serde_json::json!(1));
        let mut rows = Vec::with_capacity(hits.len());
        for hit in hits {
            let Some(mut record) = db.record(&hit.library, &hit.id)? else { continue; };
            if record["state"] != "active" || record["revision"] != hit.revision || Database::fingerprint(&record)? != hit.fingerprint { continue; }
            let library = db.library(&hit.library)?;
            if library["state"] != "active" || library["permissions"]["read"] != true { continue; }
            let shared = library["shared"] == true && db.synced(&hit.library)?;
            Database::apply_personal(&mut record, shared, &overrides);
            let mut value=serde_json::to_value(hit)?;
            value["abbreviation"]=serde_json::json!(record["effective_trigger"].as_str().unwrap_or_default()); value["shared_trigger"]=record["trigger"].clone(); value["personal"]=record["personal"].clone();
            value["can_edit"]=serde_json::json!(library["permissions"]["edit"]==true);
            value["can_personal"]=serde_json::json!(shared && library["permissions"]["edit"]==true && capable);
            value["review_personal"]=serde_json::json!(record["personal"]["rejected"].is_object() || record["personal"]["conflicts"].as_array().is_some_and(|rows|!rows.is_empty()));
            value["abbreviation_collision"]=serde_json::json!(collisions.contains(record["effective_trigger"].as_str().unwrap_or("")));
            rows.push(value);
        }
        transaction.commit()?; Ok(serde_json::json!(rows))
    }
    pub fn content(directory: &Path, hit: &Hit) -> Result<serde_json::Value> {
        let db = Database::open(directory)?;
        let transaction = db.connection.unchecked_transaction()?;
        let content = Self::hit_record(&db, &hit.library, &hit.id, hit.revision, &hit.fingerprint)?["content"].take();
        transaction.commit()?; Ok(content)
    }
    fn hit_record(db: &Database, library: &str, id: &str, revision: i64, fingerprint: &str) -> Result<serde_json::Value> {
        let library_data = db.library(library).context("Library is no longer available")?;
        ensure!(library_data["state"] == "active" && library_data["permissions"]["read"] == true, "Library is no longer available");
        let entry = db.record(library, id)?.filter(|entry|entry["state"] == "active").context("Snippet moved or was removed; search again")?;
        ensure!(entry["revision"] == revision && Database::fingerprint(&entry)? == fingerprint, "Snippet changed; search again");
        Ok(entry)
    }
    // The caller holds the read transaction through any subsequent editor lookup.
    pub fn editable_hit(db: &Database, target: &EditTarget) -> Result<()> {
        Self::hit_record(db, &target.library, &target.id, target.revision, &target.fingerprint)?;
        db.editable(&target.library)
    }
    pub fn record_usage(directory: &Path, hit: &Hit, action: &str, client: &str, characters: usize) {
        if let Err(error) = Database::open(directory).and_then(|db| db.usage(&hit.library, &hit.id, action, client, characters)) { eprintln!("TypeRelay usage could not be queued: {error}"); }
    }
    /// One long-lived worker connection keeps SQLite off input threads; events are dropped when the queue is full.
    pub fn usage_recorder(directory: std::path::PathBuf) -> std::sync::mpsc::SyncSender<(Hit, &'static str, usize)> {
        let (sender, receiver) = std::sync::mpsc::sync_channel::<(Hit, &'static str, usize)>(64);
        std::thread::spawn(move || { let mut db = None; for (hit, action, characters) in receiver { let result = match db.take() { Some(open) => Ok(open), None => Database::open(&directory) }.and_then(|open| { open.usage(&hit.library, &hit.id, action, "desktop", characters)?; Ok(open) }); match result { Ok(open) => db = Some(open), Err(error) => eprintln!("TypeRelay usage could not be queued: {error}") } } });
        sender
    }
    pub fn usage_characters(steps: &[ClipboardStep], erase: usize) -> usize { steps.iter().map(|step| match step { ClipboardStep::Payload(payload) => payload.characters, ClipboardStep::Enter | ClipboardStep::Tab => 0 }).sum::<usize>().saturating_sub(erase) }
    pub fn selected(directory: &Path, hit: &Hit) -> Result<String> { let content = Self::content(directory, hit)?; ensure!(content["type"] != "template", "Fill this template before copying/inserting"); Ok(content["text"].as_str().context("Missing text")?.into()) }
    pub fn render(directory: &Path, hit: &Hit, values: std::collections::BTreeMap<String,String>, preview: bool) -> Result<typerelay_core::template::Rendered> { Self::render_at(directory,hit,values,preview,crate::templates::Templates::clock()) }

    pub fn render_at(directory:&Path,hit:&Hit,values:std::collections::BTreeMap<String,String>,preview:bool,clock:(i64,i32))->Result<typerelay_core::template::Rendered>{crate::templates::Templates::render_at(&Self::content(directory,hit)?,values,preview,clock)}
	pub fn rich_render(directory:&Path,content:&serde_json::Value,values:std::collections::BTreeMap<String,String>,preview:bool,clock:(i64,i32))->Result<typerelay_core::rich_text::RichRendered>{ensure!(content["type"]=="rich_text","Snippet is not rich text");let db=Database::open(directory)?;let mut assets=std::collections::BTreeMap::new();for id in content["assets"].as_array().into_iter().flatten(){let id=id.as_str().context("Invalid asset ID")?;let(metadata,bytes)=db.asset(id)?.context("Rich-text image is unavailable")?;assets.insert(id.into(),format!("data:{};base64,{}",metadata["mime_type"].as_str().context("Missing asset MIME")?,STANDARD.encode(bytes)));}typerelay_core::rich_text::RichText::render(typerelay_core::rich_text::RichRequest{markdown:content["markdown"].as_str().context("Missing rich text")?.into(),variables:serde_json::from_value(content.get("variables").cloned().unwrap_or_else(||serde_json::json!({})))?,values,assets,now_ms:clock.0,offset_minutes:clock.1,preview}).map_err(anyhow::Error::msg)}
	pub fn rich_payload(directory:&Path,content:&serde_json::Value,values:std::collections::BTreeMap<String,String>,preview:bool)->Result<(typerelay_core::rich_text::RichRendered,crate::clipboard_payload::ClipboardPayload)>{let rendered=Self::rich_render(directory,content,values,preview,crate::templates::Templates::clock())?;let payload=crate::clipboard_payload::ClipboardPayload{characters:rendered.characters,plain:rendered.text.clone(),html:Some(rendered.html.clone()),rtf:Some(rendered.rtf.clone()),cursor:None};Ok((rendered,payload))}
    pub fn steps_at(directory:&Path, hit:&Hit, values:std::collections::BTreeMap<String,String>, preview:bool, clock:(i64,i32)) -> Result<Vec<ClipboardStep>> {
        use typerelay_core::{rich_text::RichStep, template::Step};
        let content=Self::content(directory,hit)?;
        if content["type"]=="rich_text" {
            let rendered=Self::rich_render(directory,&content,values,preview,clock)?;
            Ok(rendered.steps.into_iter().map(|step|match step {
                RichStep::Content{text,html,rtf,characters,..}=>ClipboardStep::Payload(ClipboardPayload{characters,plain:text,html:Some(html),rtf:Some(rtf),cursor:None}),
                RichStep::Enter=>ClipboardStep::Enter,
                RichStep::Tab=>ClipboardStep::Tab,
            }).collect())
        } else {
            let rendered=crate::templates::Templates::render_at(&content,values,preview,clock)?;
            Ok(rendered.steps.into_iter().map(|step|match step {
                Step::Text{text}=>{
                    let mut payload=ClipboardPayload::text(text);
                    payload.cursor=rendered.cursor.clone();
                    ClipboardStep::Payload(payload)
                },
                Step::Enter=>ClipboardStep::Enter,
                Step::Tab=>ClipboardStep::Tab,
            }).collect())
        }
    }

}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rich_trailing_newline_does_not_duplicate_confirmation_enter() {
        let root = tempfile::tempdir().unwrap();
        let db = Database::open(root.path()).unwrap();
        db.import("Actions", "matches:\n- trigger: submit\n  type: rich_text\n  replace: |\n    **First**\n\n    {{key:enter}}\n").unwrap();
        let hit = Panel::search(root.path(), "submit", None).unwrap().remove(0);
        let steps = Panel::steps_at(root.path(), &hit, Default::default(), false, (0,0)).unwrap();
        assert!(matches!(ClipboardStep::with_confirmation(steps, true).as_slice(), [ClipboardStep::Payload(first), ClipboardStep::Enter] if first.plain == "First"));
    }
    #[test]
    fn panel_converts_template_and_rich_tab_actions_in_order() {
        let root=tempfile::tempdir().unwrap();
        let db=Database::open(root.path()).unwrap();
        db.import("Actions", "matches:\n- trigger: fields\n  type: template\n  replace: 'First{{key:tab}}{{name}}{{key:enter}}Last'\n- trigger: blocks\n  type: rich_text\n  replace: |\n    **First**\n\n    {{key:tab}}\n\n    {{name}}\n\n    {{key:enter}}\n\n    Last\n- trigger: onlytabs\n  type: rich_text\n  replace: |\n    {{key:tab}}\n\n    {{key:tab}}\n").unwrap();
        for trigger in ["fields","blocks"] {
            let hit=Panel::search(root.path(),trigger,None).unwrap().remove(0);
            let values=[("name".into(),"Second\tField".into())].into();
            let steps=Panel::steps_at(root.path(),&hit,values,false,(0,0)).unwrap();
            let [ClipboardStep::Payload(first),ClipboardStep::Tab,ClipboardStep::Payload(second),ClipboardStep::Enter,ClipboardStep::Payload(last)] = steps.as_slice() else {panic!("Unexpected steps: {steps:?}")};
            assert_eq!(first.plain,"First");
            assert_eq!(second.plain,"Second\tField");
            assert_eq!(last.plain,"Last");
            assert_eq!(first.html.is_some(),trigger=="blocks");
            assert_eq!(Panel::usage_characters(&steps,0), first.characters+second.characters+last.characters);
        }
        let only=Panel::search(root.path(),"onlytabs",None).unwrap().remove(0);
        assert_eq!(Panel::steps_at(root.path(),&only,Default::default(),false,(0,0)).unwrap(),[ClipboardStep::Tab,ClipboardStep::Tab]);
        use typerelay_core::{Engine, Input};
        let mut engine=Engine::new(db.snapshot().unwrap());
        for key in ";onlytabs".chars() {engine.feed(Input::Character(key));}
        assert!(engine.feed(Input::Space).unwrap().template.unwrap().rich);
    }
    #[test]
    fn indexed_words_typos_unicode_scope_and_refresh() {
        let temp=tempfile::tempdir().unwrap();let db=Database::open(temp.path()).unwrap();let local=db.import("Local","matches: [{trigger: missed, title: Missed meeting, replace: Please reschedule our meeting}, {trigger: cafe, replace: Café résumé}]").unwrap();let other=db.import("Other","matches: [{trigger: other, replace: Missed meeting elsewhere}]").unwrap();
        for query in ["meeting missed","meeitng","reschedlue","cafe resume",r#""meeting" OR :*"#] {assert!(!Panel::search(temp.path(),query,Some(&local.id)).unwrap().is_empty(),"{query}");}
        assert_eq!(Panel::search(temp.path(),"missed",None).unwrap()[0].abbreviation,"missed");assert!(Panel::search(temp.path(),"meeting",Some(&local.id)).unwrap().iter().all(|hit|hit.library==local.id));
        let before:i64=db.connection.query_row("SELECT built FROM search_state",[],|r|r.get(0)).unwrap();Panel::search(temp.path(),"meeting",None).unwrap();assert_eq!(db.connection.query_row("SELECT built FROM search_state",[],|r|r.get::<_,i64>(0)).unwrap(),before);
        db.connection.execute("UPDATE libraries SET synced=1,data=json_set(data,'$.shared',json('true')) WHERE id=?1",[&local.id]).unwrap();db.set_meta("personal_abbreviations",&serde_json::json!([{ "snippet":local.ids[0],"trigger":"mine","revision":1 }])).unwrap();assert_eq!(Panel::search(temp.path(),"mine",Some(&local.id)).unwrap()[0].abbreviation,"mine");
        db.edit(&local,Some(0),None).unwrap();assert!(Panel::search(temp.path(),"meeting",Some(&local.id)).unwrap().is_empty());
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.read',json('false')) WHERE id=?1",[other.id]).unwrap();assert!(Panel::search(temp.path(),"meeting",None).unwrap().is_empty());
        assert!(!temp.path().join("native-ai/endpoint.json").exists());
    }
    #[test]
    fn usage_worker_queues_events_and_content_reads_one_record() {
        let temp=tempfile::tempdir().unwrap();let db=Database::open(temp.path()).unwrap();let file=db.import("Local","matches: [{trigger: one, replace: First}, {trigger: two, replace: Second}]").unwrap();db.enroll("Local").unwrap();let identity=serde_json::json!({"server":"https://example.test","account":"one","user":"owner"});db.set_meta("statistics_identity",&identity).unwrap();
        let record=db.record(&file.id,&file.ids[1]).unwrap().unwrap();let hit=Hit{id:file.ids[1].clone(),library:file.id.clone(),revision:record["revision"].as_i64().unwrap(),fingerprint:Database::fingerprint(&record).unwrap(),library_name:String::new(),title:String::new(),abbreviation:String::new(),preview:String::new()};
        assert_eq!(Panel::content(temp.path(),&hit).unwrap()["text"],"Second");assert!(db.record("other",&file.ids[1]).unwrap().is_none());assert!(Panel::content(temp.path(),&Hit{revision:hit.revision+1,..hit.clone()}).is_err());
        let usage=Panel::usage_recorder(temp.path().to_owned());for characters in [3,4]{usage.try_send((hit.clone(),"insert",characters)).unwrap();}drop(usage);
        let deadline=std::time::Instant::now()+std::time::Duration::from_secs(5);while db.pending_usage(&identity).unwrap().len()<2&&std::time::Instant::now()<deadline{std::thread::sleep(std::time::Duration::from_millis(20));}
        let events=db.pending_usage(&identity).unwrap();assert_eq!(events.iter().map(|event|event["characters"].as_u64().unwrap()).collect::<Vec<_>>(),vec![3,4]);assert_eq!(events[0]["snippet"],hit.id);
    }
    #[test]
    fn indexed_scope_precedes_limit() {
        let temp=tempfile::tempdir().unwrap();let db=Database::open(temp.path()).unwrap();let entries:Vec<_>=(0..70).map(|n|serde_json::json!({"trigger":format!("a{n}"),"replace":"Meeting"})).collect();let other=db.import("Other",&serde_json::json!({"matches":entries}).to_string()).unwrap();let local=db.import("Selected","matches: [{trigger: z, replace: Meeting}]").unwrap();assert_eq!(Panel::search(temp.path(),"meeting",None).unwrap().len(),50);assert_eq!(Panel::search(temp.path(),"meeting",Some(&local.id)).unwrap().len(),1);db.edit_move(&local,0,local.entries[0].clone(),&other.id).unwrap();assert!(Panel::search(temp.path(),"meeting",Some(&local.id)).unwrap().is_empty());assert_eq!(Panel::search(temp.path(),"z",Some(&other.id)).unwrap()[0].library,other.id);
    }
    #[test]
    fn launcher_filters_before_browsing_and_full_text_pagination() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(temp.path()).unwrap();
        let entries = |prefix: char, count| {
            let rows = (0..count).map(|n| serde_json::json!({"trigger": format!("{prefix}{n:02}"), "replace": "Common meeting"})).collect::<Vec<_>>();
            serde_json::json!({"matches": rows}).to_string()
        };
        let other = db.import("Other", &entries('a', 70)).unwrap();
        let selected = db.import("Selected", &entries('z', 58)).unwrap();
        let mut members = selected.ids.iter().map(|id| (selected.id.clone(), id.clone())).collect::<Vec<_>>();
        members.push((other.id.clone(), selected.ids[0].clone()));
        assert!(Panel::search(temp.path(), " ", None).unwrap().is_empty());
        for query in [" ", "meeting"] {
            let search = |members, offset| Panel::launcher_search(temp.path(), query, members, offset, 50).unwrap();
            let all = search(None, 0);
            assert_eq!(all.len(), 50);
            assert!(all.iter().all(|hit| hit.library == other.id));
            let first = search(Some(&members), 0);
            let second = search(Some(&members), 50);
            assert_eq!(first.len(), 50);
            assert_eq!(second.len(), 8);
            let refreshed = Panel::launcher_search(temp.path(), query, Some(&members), 0, 100).unwrap();
            assert!(refreshed.iter().map(|hit| &hit.id).eq(first.iter().chain(&second).map(|hit| &hit.id)));
            assert!(first.iter().chain(&second).all(|hit| hit.library == selected.id));
            assert_eq!(first.iter().chain(&second).map(|hit| &hit.id).collect::<Vec<_>>(), selected.ids.iter().collect::<Vec<_>>());
            assert!(search(Some(&members), 58).is_empty());
            assert!(search(Some(&[]), 0).is_empty());
        }
        let titled = db.import("Titles", "matches: [{trigger: ztitle, title: Alpha, replace: Title}]").unwrap();
        assert_eq!(Panel::launcher_search(temp.path(), "", None, 0, 1000).unwrap().len(), 129);
        for size in [0, 1001] { assert!(Panel::launcher_search(temp.path(), "", None, 0, size).is_err()); }
        assert_eq!(Panel::launcher_search(temp.path(), "", None, 0, 50).unwrap()[0].id, other.ids[0]);
        db.edit(&other, Some(0), None).unwrap();
        // The title sorts after all a-prefixed abbreviations and before the z-prefixed ones.
        assert_eq!(Panel::launcher_search(temp.path(), "", None, 69, 50).unwrap()[0].id, titled.ids[0]);
    }
    #[test]
    fn launcher_lists_persist_and_hide_unavailable_members() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(temp.path()).unwrap();
        let local = db.import("Local", "matches: [{trigger: keep, replace: Keep}, {trigger: remove, replace: Remove}]").unwrap();
        let private = db.import("Private", "matches: [{trigger: private, replace: Private}]").unwrap();
        let keep = (local.id.clone(), local.ids[0].clone());
        let remove = (local.id.clone(), local.ids[1].clone());
        let revoked = (private.id.clone(), private.ids[0].clone());
        assert_eq!(Panel::launcher_lists(temp.path(), None).unwrap(), LauncherLists::default());
        let preferences = LauncherLists {
            pins: vec![remove.clone(), keep.clone(), revoked.clone()],
            lists: vec![LauncherList { name: " My list ".into(), members: vec![revoked.clone()] }],
        };
        let saved = Panel::launcher_lists(temp.path(), Some(preferences)).unwrap();
        assert_eq!(saved.lists[0].name, "My list");
        assert_eq!(saved.pins, vec![remove.clone(), keep.clone(), revoked.clone()]);
        assert_eq!(Panel::launcher_lists(temp.path(), None).unwrap(), saved);
        assert_eq!(db.meta("launcher_lists").unwrap(), Some(serde_json::to_value(&saved).unwrap()));

        db.edit(&local, Some(1), None).unwrap();
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.read',json('false')) WHERE id=?1", [&private.id]).unwrap();
        let hits = Panel::launcher_search(temp.path(), "", Some(&saved.pins), 0, 50).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, keep.1);
        let available = Panel::launcher_lists(temp.path(), None).unwrap();
        assert_eq!(available.pins, vec![keep]);
        assert_eq!(available.lists, vec![LauncherList { name: "My list".into(), members: vec![] }]);
        assert_eq!(Panel::launcher_lists(temp.path(), Some(saved)).unwrap(), available);
        assert_eq!(Panel::launcher_lists(temp.path(), None).unwrap(), available);
    }
    #[test]
    fn invalid_launcher_lists_do_not_replace_saved_preferences() {
        use serde_json::json;
        let temp = tempfile::tempdir().unwrap();
        let valid = json!({"pins": [], "lists": [{"name": "Work", "members": []}]});
        let saved = Panel::launcher_lists(temp.path(), Some(serde_json::from_value(valid).unwrap())).unwrap();
        for pins in [json!([["lib", "id", "revision"]]), json!([["lib", 1]]), json!(["lib", "id"])] {
            assert!(serde_json::from_value::<LauncherLists>(json!({"pins":pins,"lists":[]})).is_err());
        }
        for value in [
            json!({"pins":[["lib","id"],["lib","id"]],"lists":[]}),
            json!({"pins":[[" ","id"]],"lists":[]}),
            json!({"pins":[],"lists":[{"name":"Project","members":[["lib","id"],["lib","id"]]}]}),
            json!({"pins":[],"lists":[{"name":"Work","members":[]},{"name":" work ","members":[]}]}),
            json!({"pins":[],"lists":[{"name":"all SNIPPETS","members":[]}]}),
            json!({"pins":[],"lists":[{"name":"Pinned","members":[]}]}),
            json!({"pins":[],"lists":[{"name":" ","members":[]}]}),
            json!({"pins":[],"lists":[{"name":"x".repeat(49),"members":[]}]}),
        ] {
            assert!(Panel::launcher_lists(temp.path(), Some(serde_json::from_value(value).unwrap())).is_err());
            assert_eq!(Panel::launcher_lists(temp.path(), None).unwrap(), saved);
        }
    }
    #[test]
    fn library_inventory_includes_synced_and_local_libraries_with_active_counts() {
        let dir=tempfile::tempdir().unwrap();let db=Database::open(dir.path()).unwrap();
        let synced=db.import("mysnippets.yml","matches: [{trigger: rw, replace: First}, {trigger: old, replace: Old}]").unwrap();
        db.edit(&synced,Some(1),None).unwrap();db.connection.execute("UPDATE libraries SET synced=1 WHERE id=?1",[&synced.id]).unwrap();
        db.import("test","matches: [{trigger: local, replace: Local}]").unwrap();
        let rows=Panel::libraries(dir.path()).unwrap();let rows=rows.as_array().unwrap();assert_eq!(rows.len(),2);
        let row=rows.iter().find(|row|row["id"]==synced.id).unwrap();assert_eq!(row["name"],"mysnippets.yml");assert_eq!(row["synced"],true);assert_eq!(row["snippets"],1);
        assert_eq!(rows.iter().find(|row|row["name"]=="test").unwrap()["synced"],false);
    }
    #[test]
    fn same_revision_replacement_after_the_preview_is_rejected_everywhere() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(temp.path()).unwrap();
        let body = "a".repeat(810);
        let file = db.import("Local", &format!("matches: [{{trigger: sample, replace: {body}}}]")).unwrap();
        let hit = Panel::search(temp.path(), "sample", None).unwrap().remove(0);
        let hit: Hit = serde_json::from_value(serde_json::to_value(hit).unwrap()).unwrap();
        db.connection.execute("UPDATE snippets SET data=json_set(data,'$.content.text',?1) WHERE id=?2", [&format!("{body} changed"), &file.ids[0]]).unwrap();
        assert!(Panel::personal_rows(temp.path(), std::slice::from_ref(&hit)).unwrap().as_array().unwrap().is_empty());
        assert!(Panel::content(temp.path(), &hit).is_err());
        assert!(Panel::render(temp.path(), &hit, Default::default(), true).is_err());
        assert!(Panel::render(temp.path(), &hit, Default::default(), false).is_err());
        assert!(Panel::steps_at(temp.path(), &hit, Default::default(), false, (0,0)).is_err());
        let replacement = Panel::search(temp.path(), "sample", None).unwrap().remove(0);
        assert_eq!(replacement.revision, hit.revision);
        assert_eq!(replacement.preview, hit.preview);
        assert_eq!(Panel::selected(temp.path(), &replacement).unwrap(), format!("{body} changed"));
    }
    #[test]
    fn search_rank_optional_abbreviation_and_stale_selection() {
        let dir = tempfile::tempdir().unwrap(); let db = Database::open(dir.path()).unwrap();
        let file = db.import("Library", "matches: [{trigger: abc, replace: First}, {trigger: abcd, replace: Second}, {trigger: '', replace: ABC body}]").unwrap();
        let hits = Panel::search(dir.path(), "AbC", None).unwrap(); assert_eq!(hits.len(),3); assert_eq!(hits[0].abbreviation,"abc"); assert_eq!(hits[1].abbreviation,"abcd"); assert!(hits[2].abbreviation.is_empty());
        assert_eq!(Panel::selected(dir.path(),&hits[0]).unwrap(),"First"); db.edit(&file,Some(0),None).unwrap(); assert!(Panel::selected(dir.path(),&hits[0]).is_err());
        assert_eq!(Panel::search(dir.path(),"abc", None).unwrap().len(),2);
    }
    #[test]
    fn personal_refresh_counts_collisions_outside_results_and_honors_access() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(dir.path()).unwrap();
        let file = db.import("Shared", "matches: [{trigger: team, replace: Target}]").unwrap();
        let other = db.import("Other", "matches: [{trigger: mine, replace: Unrelated}]").unwrap();
        db.connection.execute("UPDATE libraries SET synced=1,data=json_set(data,'$.shared',json('true')) WHERE id=?1", [&file.id]).unwrap();
        db.set_meta("personal_capability", &serde_json::json!(1)).unwrap();
        let hits = Panel::search(dir.path(), "Target", None).unwrap();
        assert_eq!(hits.len(), 1);
        db.set_meta("personal_abbreviations", &serde_json::json!([{"snippet":file.ids[0],"trigger":"mine","revision":1,"conflicts":[{}]}])).unwrap();
        let rows = Panel::personal_rows(dir.path(), &hits).unwrap();
        assert_eq!(rows[0]["shared_trigger"], "team");
        assert_eq!(rows[0]["abbreviation"], "mine");
        assert_eq!(rows[0]["can_personal"], true);
        assert_eq!(rows[0]["can_edit"], true);
        assert_eq!(rows[0]["review_personal"], true);
        assert_eq!(rows[0]["abbreviation_collision"], true);
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.read',json('false')) WHERE id=?1", [&other.id]).unwrap();
        assert_eq!(Panel::personal_rows(dir.path(), &hits).unwrap()[0]["abbreviation_collision"], false);
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.edit',json('false')) WHERE id=?1", [&file.id]).unwrap();
        assert_eq!(Panel::personal_rows(dir.path(), &hits).unwrap()[0]["can_edit"], false);
        db.connection.execute("UPDATE libraries SET data=json_set(data,'$.permissions.read',json('false')) WHERE id=?1", [&file.id]).unwrap();
        assert_eq!(Panel::personal_rows(dir.path(), &hits).unwrap(), serde_json::json!([]));
        assert_eq!(Panel::personal_rows(&dir.path().join("unused"), &[]).unwrap(), serde_json::json!([]));
        assert!(!dir.path().join("unused").exists());
    }
    #[test]
    fn personal_refresh_preserves_search_hits_without_abbreviations() {
        let dir=tempfile::tempdir().unwrap();let db=Database::open(dir.path()).unwrap();
        let file=db.import("Library","matches: [{trigger: '', replace: Searchable body}]").unwrap();
        db.connection.execute("UPDATE snippets SET data=json_set(data,'$.trigger',NULL) WHERE library=?1",[&file.id]).unwrap();
        let hits=Panel::search(dir.path(),"Searchable", None).unwrap();assert_eq!(hits.len(),1);
        let rows=Panel::personal_rows(dir.path(),&hits).unwrap();let refreshed:Vec<Hit>=serde_json::from_value(rows).unwrap();
        assert_eq!(refreshed[0].abbreviation,"");assert_eq!(Panel::selected(dir.path(),&refreshed[0]).unwrap(),"Searchable body");
        assert!(serde_json::from_value::<Vec<Hit>>(Panel::personal_rows(dir.path(),&refreshed).unwrap()).is_ok());
    }
    #[test]
    fn keyboard_settings_migrate_and_survive_restart() {
        let root=tempfile::tempdir().unwrap();fs::write(root.path().join("panel.json"),br#"{"shortcut":"Ctrl+Shift+Semicolon","launch_at_login":false}"#).unwrap();
        let mut settings=Panel::settings(root.path()).unwrap();assert!(settings.keyboard.is_empty());settings.keyboard="Any USB keyboard".into();Panel::save_settings(root.path(),&settings).unwrap();
        let saved=Panel::settings(root.path()).unwrap();assert_eq!(saved.keyboard,"Any USB keyboard");assert_eq!(saved.shortcut,settings.shortcut);assert!(!saved.launch_at_login);
    }
    #[test]
    fn validates_shortcuts() { assert_eq!(PanelSettings::default().shortcut,"Ctrl+Shift+Semicolon");assert_eq!(Panel::shortcut("Ctrl+Shift+Semicolon").unwrap().0,39); for bad in ["Semicolon","Ctrl+Ctrl+A","Ctrl+Unknown", "Fake+A"] { assert!(Panel::shortcut(bad).is_err()); } }
}

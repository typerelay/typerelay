use super::*;
use typerelay_client::config::Match;

struct Fixture { private: tempfile::TempDir, shared: tempfile::TempDir, library: String }
impl Fixture {
    fn new() -> Self {
        let private = tempfile::tempdir().unwrap(); let shared = tempfile::tempdir().unwrap();
        let db = Database::open(private.path()).unwrap();
        let remote = json!({"_id":"0123456789abcdef01234567","name":"Team","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-one","trigger":"hello","title":"Greeting","revision":1,"position":0,"state":"active","content":{"version":1,"type":"plain_text","text":"Hello"}}]});
        db.apply(&json!({"libraries":[remote],"accessible":["0123456789abcdef01234567"],"protocol":6,"cursor":1}), None).unwrap();
        Self { private, shared, library: "0123456789abcdef01234567".into() }
    }
    fn call(&self, request: Value) -> Result<Value> { Mobile::dispatch(self.private.path(), self.shared.path(), &request) }
    fn key(&self, library: &str) -> Value {
        let state = self.call(json!({"action":"state"})).unwrap();
        state["libraries"].as_array().unwrap().iter().find(|row| row["_id"] == library).unwrap()["records"][0]["record_key"].clone()
    }
    fn edit(&self, revision: i64, text: &str) -> Result<Value> { self.call(json!({"action":"save","destination_audience":"personal","operation_id":format!("save-operation-{revision}"),"library":self.library,"id":"snippet-one","record_key":self.key(&self.library),"record_revision":revision,"entry":Match{trigger:"hello".into(),replace:text.into(),..Default::default()}})) }
}

#[test]
fn offline_edits_survive_restart_and_use_the_existing_outbox() {
    let fixture = Fixture::new(); fixture.edit(1, "Offline change").unwrap();
    let db = Database::open(fixture.private.path()).unwrap();
    assert_eq!(db.pending().unwrap().len(), 1);
    let operation = db.pending().unwrap()[0].1.clone();
    assert_eq!(operation["body"]["changes"][0]["base_revision"], 1);
    assert_eq!(operation["body"]["changes"][0]["value"]["content"]["text"], "Offline change");
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["libraries"][0]["records"][0]["content"]["text"], "Offline change");
    assert!(fixture.edit(1, "Stale overwrite").is_err());
    assert_eq!(db.pending().unwrap()[0].1["body"]["operation_id"], operation["body"]["operation_id"]);
}

#[test]
fn equal_revision_conflict_invalidates_draft_delete_and_clipboard_without_touching_the_server_copy() {
    let fixture = Fixture::new();
    fixture.edit(1, "Offline A").unwrap();
    let db = Database::open(fixture.private.path()).unwrap();
    let first = fixture.call(json!({"action":"state"})).unwrap();
    let reviewed = &first["libraries"][0]["records"][0];
    let mut request = json!({"action":"save","destination_audience":"personal","operation_id":"offline-edit-operation","library":fixture.library,"id":"snippet-one","record_revision":reviewed["revision"],"record_key":reviewed["record_key"],"entry":Match{trigger:"hello".into(),replace:"Draft A".into(),..Default::default()}});
    fixture.call(json!({"action":"draft","draft":{"editing":request}})).unwrap();
    let (sequence, pending) = db.pending().unwrap().remove(0);
    let mut remote = db.library(&fixture.library).unwrap();
    remote["records"] = json!(db.records(&fixture.library).unwrap());
    remote["records"][0]["content"]["text"] = json!("Server B");
    db.apply(&json!({"libraries":[remote],"accessible":[fixture.library],"protocol":6,"cursor":2,"conflicts":["conflict"]}), Some((sequence, &pending))).unwrap();
    let updated = fixture.call(json!({"action":"state"})).unwrap();
    let current = &updated["libraries"][0]["records"][0];
    assert_eq!(current["revision"], reviewed["revision"]);
    assert_eq!(current["content"]["text"], "Server B");
    assert_eq!(updated["draft"]["editing"], request);
    assert_ne!(reviewed["record_key"], current["record_key"]);
    for action in ["save", "delete"] {
        request["action"] = json!(action);
        assert!(fixture.call(request.clone()).unwrap_err().to_string().contains("changed"));
        let mut legacy = request.clone();
        legacy.as_object_mut().unwrap().remove("record_key");
        assert!(fixture.call(legacy).unwrap_err().to_string().contains("changed"));
    }
    assert_eq!(db.record(&fixture.library,"snippet-one").unwrap().unwrap()["content"]["text"], "Server B");
    assert!(db.pending().unwrap().is_empty());
    let mut copy = json!({"action":"keyboard_render","clipboard":true,"library":fixture.library,"id":"snippet-one","generation":updated["generation"],"record_key":reviewed["record_key"]});
    assert!(fixture.call(copy.clone()).unwrap_err().is::<StaleKeyboardSnapshot>());
    copy["record_key"] = current["record_key"].clone();
    assert_eq!(fixture.call(copy).unwrap()["text"], "Server B");
}

#[cfg(unix)]
#[test]
fn keyboard_cache_reuses_unchanged_snapshots_and_honors_replacement_and_sign_out() {
    let shared = tempfile::tempdir().unwrap();
    let path = shared.path().join("keyboard.json");
    let mut cache = KeyboardCache::default();
    Paths::atomic_write(&path, br#"{"generation":"one"}"#, false).unwrap();
    let first = cache.read(shared.path()).unwrap();
    assert!(Arc::ptr_eq(&first, &cache.read(shared.path()).unwrap()));

    Paths::atomic_write(&path, br#"{"generation":"two"}"#, false).unwrap();
    let second = cache.read(shared.path()).unwrap();
    assert_eq!(second["generation"], "two");
    assert!(Arc::ptr_eq(&second, &cache.read(shared.path()).unwrap()));
    let marker = shared.path().join("keyboard.signed-out");
    fs::write(&marker, "signed out").unwrap();
    assert_eq!(*cache.read(shared.path()).unwrap(), Mobile::signed_out_snapshot());
    assert!(cache.0.is_none());
    fs::remove_file(marker).unwrap();
    assert!(!Arc::ptr_eq(&second, &cache.read(shared.path()).unwrap()));
    fs::remove_file(path).unwrap();
    assert!(cache.read(shared.path()).is_err());
}

#[test]
fn keyboard_generation_is_stable_across_connections_and_rejects_stale_selection() {
    let fixture = Fixture::new();
    let first = fixture.call(json!({"action":"state"})).unwrap();
    assert_eq!(first["mobile_bridge_version"], 3);
    assert_eq!(first["generation"], fixture.call(json!({"action":"state"})).unwrap()["generation"]);
    let request = json!({"action":"keyboard_render","generation":first["generation"],"library":fixture.library,"id":"snippet-one"});
    assert_eq!(fixture.call(request.clone()).unwrap()["text"], "Hello");
    fixture.edit(1, "New content").unwrap();
    let bridge = |request: &Value| serde_json::from_str::<Value>(&Mobile::call(fixture.private.path().to_str().unwrap(), fixture.shared.path().to_str().unwrap(), &request.to_string())).unwrap();
    assert_eq!(bridge(&request)["status"], 409);
    let refreshed = bridge(&json!({"action":"keyboard"}))["data"]["generation"].clone();
    assert_ne!(first["generation"], refreshed);
    for mode in ["typing", "search"] {
        let mut request = json!({"action":"keyboard_matches","generation":first["generation"],"mode":mode,"context":"hel","query":""});
        assert_eq!(bridge(&request)["status"], 409);
        request["generation"] = refreshed.clone();
        assert_eq!(bridge(&request)["data"]["matches"][0]["preview"], "New content");
    }
}

#[test]
fn keyboard_answers_survive_only_unrelated_snapshot_changes() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    let identity = json!({"server":"https://example.test","account":"account","user":"user"});
    db.set_meta("statistics_identity", &identity).unwrap();
    let mut library = db.library(&fixture.library).unwrap();
    library["records"] = json!(db.records(&fixture.library).unwrap());
    library["records"][0]["content"] = json!({"version":1,"type":"template","text":"Hi {{name}}"});
    db.apply(&json!({"libraries":[library],"accessible":[fixture.library],"protocol":6,"cursor":2}), None).unwrap();
    let first = fixture.call(json!({"action":"state"})).unwrap();
    let mut request = json!({"action":"keyboard_render","generation":first["generation"],"library":fixture.library,"id":"snippet-one","preview":true,"selection_key":""});
    let preview = fixture.call(request.clone()).unwrap();
    assert_eq!(preview["fields"], json!(["name"]));
    request["preview"] = json!(false);
    request["values"] = json!({"name":"Ada"});
    request["selection_key"] = preview["selection_key"].clone();

    let mut updated = fixture.call(json!({"action":"keyboard"})).unwrap();
    updated["generation"] = json!("other-change");
    updated["libraries"][0]["records"].as_array_mut().unwrap().push(json!({"id":"other","state":"active","revision":1}));
    Mobile::publish(&db, fixture.shared.path(), &updated).unwrap();
    let rendered = fixture.call(request.clone()).unwrap();
    assert_eq!(rendered["text"], "Hi Ada");
    assert_eq!(rendered["generation"], updated["generation"]);
    assert_eq!(rendered["selection_key"], preview["selection_key"]);

    let usage = json!({"action":"keyboard_usage","kind":"copy","characters":6,"generation":first["generation"],"selection_key":preview["selection_key"],"library":fixture.library,"id":"snippet-one"});
    fixture.call(usage.clone()).unwrap();
    assert_eq!(fs::read_dir(fixture.shared.path().join("usage")).unwrap().count(), 1);
    let stale = || {
        assert!(fixture.call(request.clone()).unwrap_err().is::<StaleKeyboardSnapshot>());
        assert!(fixture.call(usage.clone()).unwrap_err().is::<StaleKeyboardSnapshot>());
    };
    for (path, value) in [
        ("/libraries/0/records/0/revision", json!(2)),
        ("/libraries/0/records/0/content/text", json!("Changed {{name}}")),
        ("/libraries/0/records/0/id", json!("replacement")),
        ("/libraries/0/permissions/read", json!(false)),
        ("/libraries/0/_id", json!("other-library")),
        ("/libraries", json!([])),
    ] {
        let mut changed = updated.clone();
        *changed.pointer_mut(path).unwrap() = value;
        Mobile::publish(&db, fixture.shared.path(), &changed).unwrap();
        stale();
    }
    for field in ["server", "account", "user"] {
        let mut changed = identity.clone();
        changed[field] = json!("different");
        db.set_meta("statistics_identity", &changed).unwrap();
        assert_ne!(fixture.call(json!({"action":"state"})).unwrap()["generation"], first["generation"]);
        stale();
    }
    db.set_meta("statistics_identity", &Value::Null).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    stale();
}

#[test]
fn keyboard_matches_bare_abbreviations_without_expanding_ambiguous_text() {
    let snapshot = json!({"libraries":[{"_id":"one","records":[
        {"id":"short","trigger":"xe","title":"Short","content":{"text":"Short text"}},
        {"id":"long","trigger":"xeod","title":"End-of-day update","content":{"text":"Update"}},
        {"id":"duplicate","trigger":"xeod","title":"Another update","content":{"text":"Other"}}
    ]}]});
    let typing = |context: &str| Mobile::keyboard_matches(&snapshot, &json!({"mode":"typing","context":context})).unwrap();
    assert_eq!(typing("Hello X")["matches"][0]["trigger"], "xe");
    assert!(typing("xe")["exact"].is_null());
    assert!(typing("xeod")["exact"].is_null());
    assert!(typing("héxe")["matches"].as_array().unwrap().is_empty());
    assert!(typing("hello ")["matches"].as_array().unwrap().is_empty());
    let unique = json!({"libraries":[{"_id":"one","records":[{"id":"only","trigger":"xeod","title":"End-of-day update","content":{"text":"Update"}}]}]});
    let result = Mobile::keyboard_matches(&unique, &json!({"mode":"typing","context":"Hello XEOD"})).unwrap();
    assert_eq!(result["exact"]["id"], "only");
    assert_eq!(result["exact"], result["matches"][0]);
    assert_eq!(Mobile::keyboard_matches(&unique, &json!({"mode":"typing","context":format!("{} xeod", "नमस्ते👩‍💻".repeat(32))})).unwrap()["exact"]["id"], "only");
    assert!(Mobile::keyboard_matches(&unique, &json!({"mode":"search","query":"👍🏽".repeat(65)})).is_err());
}

#[test]
fn keyboard_search_ranks_abbreviations_before_content_and_rejects_stale_generation() {
    let ranked = json!({"libraries":[{"_id":"one","records":[
        {"id":"body","trigger":"note","title":"Note","content":{"text":"hello body"}},
        {"id":"title","trigger":"memo","title":"Hello title","content":{"text":"body"}},
        {"id":"prefix","trigger":"helloworld","title":"Prefix","content":{"text":"body"}},
        {"id":"exact","trigger":"hello","title":"Exact","content":{"text":"body"}}
    ]}]});
    let matches = Mobile::keyboard_matches(&ranked, &json!({"mode":"search","query":"hello"})).unwrap();
    assert_eq!(matches["matches"].as_array().unwrap().iter().map(|hit| hit["id"].as_str().unwrap()).collect::<Vec<_>>(), ["exact", "prefix", "title", "body"]);
    assert_eq!(matches["matches"][3]["preview"], "hello body");
    let multiline = json!({"libraries":[{"_id":"one","records":[{"id":"snippet","trigger":"hi","title":"hi","content":{"text":"First line\n  second line"}}]}]});
    assert_eq!(Mobile::keyboard_matches(&multiline, &json!({"mode":"search","query":""})).unwrap()["matches"][0]["preview"], "First line second line");
    let fixture = Fixture::new();
    fixture.call(json!({"action":"state"})).unwrap();
    let snapshot = fixture.call(json!({"action":"keyboard"})).unwrap();
    let generation = &snapshot["generation"];
    let result = fixture.call(json!({"action":"keyboard_matches","generation":generation,"mode":"search","query":"hello"})).unwrap();
    assert_eq!(result["matches"][0]["id"], "snippet-one");
    assert!(fixture.call(json!({"action":"keyboard_matches","generation":"old","mode":"typing","context":"hello"})).is_err());
}

#[test]
fn keyboard_matches_preserve_order_counts_and_unicode_previews_past_each_limit() {
    let make_records = |count| (0..count).rev().map(|index| json!({
        "id":format!("{index:02}"),"trigger":"HELLO","content":{"text":format!(" \nalpha\t {}  trailing", "é".repeat(238))}
    })).collect::<Vec<_>>();
    let snapshot = json!({"libraries":[{"_id":"z","records":make_records(32)},{"_id":"a","records":make_records(32)}]});
    let typing = Mobile::keyboard_matches(&snapshot, &json!({"mode":"typing","context":"hello"})).unwrap();
    assert_eq!(typing["truncated"], true);
    assert!(typing["exact"].is_null());
    assert_eq!(typing["matches"].as_array().unwrap().iter().map(|hit| (&hit["library"], &hit["id"])).collect::<Vec<_>>(), [(&json!("a"), &json!("00")), (&json!("a"), &json!("01")), (&json!("a"), &json!("02"))]);
    let search = Mobile::keyboard_matches(&snapshot, &json!({"mode":"search","query":""})).unwrap();
    assert_eq!(search["truncated"], true);
    let matches = search["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 60);
    assert_eq!(matches[31]["library"], "a");
    assert_eq!(matches[32]["library"], "z");
    assert_eq!(matches[59]["id"], "27");
    assert_eq!(matches[0]["preview"], format!("alpha {}", "é".repeat(234)));
}

#[test]
fn snapshot_excludes_drafts_and_revoked_libraries_and_reset_scrubs_data() {
    let fixture = Fixture::new();
    fixture.call(json!({"action":"draft","draft":{"secret":"Unsent draft"}})).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    assert!(!fs::read_to_string(fixture.shared.path().join("keyboard.json")).unwrap().contains("Unsent draft"));
    Database::open(fixture.private.path()).unwrap().apply(&json!({"accessible":[],"libraries":[],"cursor":2}), None).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    assert_eq!(fixture.call(json!({"action":"keyboard"})).unwrap()["libraries"], json!([]));
    fixture.call(json!({"action":"reset"})).unwrap();
    assert!(!fixture.private.path().join("typerelay.sqlite").exists());
}

#[test]
fn suspended_keyboard_stays_empty_when_app_reads_state() {
    let fixture = Fixture::new(); fixture.call(json!({"action":"suspend"})).unwrap();
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["libraries"].as_array().unwrap().len(), 1);
    assert!(fixture.call(json!({"action":"keyboard"})).unwrap()["libraries"].as_array().unwrap().is_empty());
    let db = Database::open(fixture.private.path()).unwrap();
    db.set_meta("statistics_identity", &json!({"user":"new"})).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    let snapshot = fixture.call(json!({"action":"keyboard"})).unwrap();
    assert_eq!(snapshot["generation"], "suspended");
    assert_eq!(snapshot["statistics_identity"]["user"], "new");
}

#[test]
fn invalid_answers_can_reopen_the_keyboard_fields_with_multiline_metadata() {
    let content = json!({"version":1,"type":"template","text":"{{name}} {{notes}}","variables":{"name":{},"notes":{"multiline":true}}});
    let preview = |values: Value| Mobile::render(&content, &json!({"preview":true,"values":values}), BTreeMap::new());
    assert!(preview(json!({"name":"one\ntwo"})).is_err());
    let retry = preview(json!({})).unwrap();
    assert_eq!(retry["fields"], json!(["name", "notes"]));
    assert_eq!(retry["template"]["variables"]["name"]["multiline"], false);
    assert_eq!(retry["template"]["variables"]["notes"]["multiline"], true);
    assert!(preview(json!({"name":"one","notes":"two\nthree"})).is_ok());
}

#[test]
fn keyboard_renderer_shares_template_validation_and_retains_action_limits() {
    let content = json!({"version":1,"type":"template","text":"Hi {{name}}{{key:enter}}","variables":{"name":{"required":true}}});
    assert!(Mobile::render(&content, &json!({}), BTreeMap::new()).is_err());
    let rendered = Mobile::render(&content, &json!({"values":{"name":"Nitai"}}), BTreeMap::new()).unwrap();
    assert_eq!(rendered["text"], "Hi Nitai"); assert_eq!(rendered["enter_actions"], 1);
    let cursor = Mobile::render(&json!({"version":1,"type":"template","text":"Hi {{cursor:here}}😀"}), &json!({}), BTreeMap::new()).unwrap(); assert_eq!(cursor["text"],"Hi 😀"); assert_eq!(cursor["cursor"]["utf16"],3); assert_eq!(cursor["cursor"]["backward_utf16"],2);
    let code = json!({"version":1,"type":"code","text":"{{name}}"});
    assert_eq!(Mobile::render(&code, &json!({}), BTreeMap::new()).unwrap()["text"], "{{name}}");
}

#[test]
fn rich_assets_are_shared_without_credentials_and_removed_after_revocation() {
    let fixture = Fixture::new();
    let metadata = fixture.call(json!({"action":"asset_import","base64":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="})).unwrap();
    let id = metadata["id"].as_str().unwrap();
    fixture.call(json!({"action":"save","destination_audience":"personal","operation_id":"rich-save-operation","library":fixture.library,"id":"snippet-one","record_key":fixture.key(&fixture.library),"record_revision":1,"entry":Match{trigger:"hello".into(),replace:format!("**Hello**\n\n![dot](typerelay-asset:{id})"),kind:"rich_text".into(),..Default::default()}})).unwrap();
    let snapshot = fixture.call(json!({"action":"keyboard"})).unwrap();
    let output = fixture.call(json!({"action":"keyboard_render","generation":snapshot["generation"],"library":fixture.library,"id":"snippet-one"})).unwrap();
    assert!(!output["html"].as_str().unwrap().contains("data:image/"));
    assert_eq!(output["assets"][0], id);
    let asset = fixture.shared.path().join("assets").join(id);
    let expected = fs::read(&asset).unwrap();
    for damaged in [vec![b'x'; expected.len()], b"truncated".to_vec()] {
        fs::write(&asset, damaged).unwrap();
        fixture.call(json!({"action":"state"})).unwrap();
        assert_eq!(fs::read(&asset).unwrap(), expected);
    }
    let unchanged = fs::metadata(&asset).unwrap().modified().unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    assert_eq!(fs::metadata(&asset).unwrap().modified().unwrap(), unchanged);
    fs::remove_file(&asset).unwrap();
    fs::write(fixture.shared.path().join("assets/orphan"), b"unused").unwrap();
    #[cfg(unix)]
    let mut cache = KeyboardCache::default();
    #[cfg(unix)]
    let before = cache.read(fixture.shared.path()).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    #[cfg(unix)]
    assert!(Arc::ptr_eq(&before, &cache.read(fixture.shared.path()).unwrap()));
    assert!(asset.exists());
    assert!(!fixture.shared.path().join("assets/orphan").exists());
    let clipboard = fixture.call(json!({"action":"keyboard_render","generation":snapshot["generation"],"library":fixture.library,"id":"snippet-one","clipboard":true})).unwrap();
    assert!(clipboard["html"].as_str().unwrap().contains("data:image/"));
    let db = Database::open(fixture.private.path()).unwrap();
    let (_, bytes) = db.asset(id).unwrap().unwrap();
    db.connection.execute("UPDATE assets SET data=X'00' WHERE id=?1",[id]).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    assert_eq!(fs::read(&asset).unwrap(), expected);
    fs::write(&asset,b"data:image/png;base64,AA==").unwrap();
    assert!(fixture.call(json!({"action":"keyboard_render","generation":snapshot["generation"],"library":fixture.library,"id":"snippet-one","clipboard":true})).is_err());
    fixture.call(json!({"action":"state"})).unwrap();
    assert!(!asset.exists());
    db.put_asset(&metadata,&bytes,true).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    assert_eq!(fs::read(&asset).unwrap(), expected);
    assert!(!fixture.private.path().join("sync/credentials.json").exists());
    Database::open(fixture.private.path()).unwrap().apply(&json!({"accessible":[],"libraries":[]}), None).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    assert!(!fixture.shared.path().join("assets").join(id).exists());
}

#[test]
fn lost_native_response_replays_the_same_local_save_once() {
    let fixture = Fixture::new();
    let request = json!({"action":"save","destination_audience":"personal","operation_id":"stable-native-operation","library":fixture.library,"entry":Match{trigger:"new".into(),replace:"New snippet".into(),..Default::default()}});
    let result = fixture.call(request.clone()).unwrap();
    assert_eq!(fixture.call(request.clone()).unwrap(), result);
    let db = Database::open(fixture.private.path()).unwrap();
    assert_eq!(db.pending().unwrap().len(), 1);
    assert_eq!(db.records(&fixture.library).unwrap().len(), 2);
    let mut different = request; different["entry"]["replace"] = json!("Different content");
    assert!(fixture.call(different).is_err());
}

#[test]
fn rejected_save_rolls_back_record_outbox_and_acknowledgement() {
    let fixture = Fixture::new();
    let request = json!({"action":"save","destination_audience":"personal","operation_id":"rejected-native-operation","library":fixture.library,"entry":Match{trigger:"hello".into(),replace:"Collision".into(),..Default::default()}});
    assert!(fixture.call(request).is_err());
    let db = Database::open(fixture.private.path()).unwrap();
    assert!(db.pending().unwrap().is_empty());
    assert!(db.meta("mobile-save-rejected-native-operation").unwrap().is_none());
    assert_eq!(db.records(&fixture.library).unwrap().len(), 1);
}

#[test]
fn mobile_delete_is_offline_durable_and_idempotent() {
    let fixture = Fixture::new();
    let request = json!({"action":"delete","operation_id":"delete-operation-one","library":fixture.library,"id":"snippet-one","record_key":fixture.key(&fixture.library),"record_revision":1});
    let path = fixture.shared.path().join("keyboard.json");
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(fixture.call(request.clone()).is_err());
    assert_eq!(Database::open(fixture.private.path()).unwrap().pending_count().unwrap(), 1);
    fs::remove_dir(&path).unwrap();
    let result = fixture.call(request.clone()).unwrap();
    assert_eq!(result["deleted"], true);
    assert_eq!(fixture.call(request).unwrap(), result);
    let db = Database::open(fixture.private.path()).unwrap();
    assert_eq!(db.pending().unwrap().len(), 1);
    assert!(db.records(&fixture.library).unwrap().iter().all(|record| record["state"] != "active"));
    assert!(fixture.call(json!({"action":"keyboard"})).unwrap()["libraries"][0]["records"].as_array().unwrap().is_empty());
    let trash = fixture.call(json!({"action":"trash"})).unwrap();
    assert_eq!(trash[0]["name"], "Greeting"); assert_eq!(trash[0]["library_name"], "Team"); assert_eq!(trash[0]["can_restore"], true);
    let restore = json!({"action":"trash_action","trash_action":"restore","operation_id":"restore-operation-one","target":trash[0]});
    let restored = fixture.call(restore.clone()).unwrap(); assert_eq!(fixture.call(restore).unwrap(), restored);
    let db = Database::open(fixture.private.path()).unwrap(); assert_eq!(db.pending().unwrap().len(), 2);
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["libraries"][0]["records"][0]["state"], "active");
}

#[test]
fn failed_snapshot_reset_keeps_storage_signed_out_and_clears_other_paths() {
    let fixture = Fixture::new();
    let old = fixture.call(json!({"action":"state"})).unwrap();
    let path = fixture.shared.path().join("keyboard.json");
    let old_snapshot = fs::read(&path).unwrap();
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    fs::create_dir(fixture.shared.path().join("usage")).unwrap();
    assert!(fixture.call(json!({"action":"reset"})).is_err());
    assert!(!fixture.private.path().exists());
    assert!(!fixture.shared.path().join("usage").exists());
    assert!(!fixture.shared.path().join("assets").exists());

    fs::remove_dir(&path).unwrap();
    fs::write(&path, old_snapshot).unwrap();
    assert_eq!(fixture.call(json!({"action":"keyboard"})).unwrap()["libraries"], json!([]));
    assert!(fixture.call(json!({"action":"keyboard_render","generation":old["generation"],"library":fixture.library,"id":"snippet-one"})).is_err());
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["libraries"], json!([]));
    assert!(!fixture.private.path().exists());
    // Model a private directory that volume cleanup could not remove.
    let stale = Database::open(fixture.private.path()).unwrap();
    stale.apply(&json!({"libraries":old["libraries"]}), None).unwrap();
    stale.set_meta("mobile_identity", &json!({"server":"https://example.test","account":"old"})).unwrap();
    drop(stale);
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["libraries"], json!([]));
    assert!(fixture.call(json!({"action":"check_binding","user":"one","server":"https://example.test","account":"old"})).is_err());
    fixture.call(json!({"action":"bind","user":"one","server":"https://example.test","account":"new"})).unwrap();
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["libraries"], json!([]));
    assert!(!fixture.shared.path().join("keyboard.signed-out").exists());
}

#[test]
fn trash_receipt_failure_rolls_back_and_replay_republishes() {
    let fixture = Fixture::new();
    fixture.call(json!({"action":"delete","operation_id":"delete-operation-one","library":fixture.library,"id":"snippet-one","record_key":fixture.key(&fixture.library),"record_revision":1})).unwrap();
    let trash = fixture.call(json!({"action":"trash"})).unwrap();
    let request = json!({"action":"trash_action","trash_action":"restore","operation_id":"restore-operation-one","target":trash[0]});
    let db = Database::open(fixture.private.path()).unwrap();
    db.connection.execute_batch("CREATE TRIGGER fail_trash_receipt BEFORE INSERT ON meta WHEN NEW.key LIKE 'mobile-trash-%' BEGIN SELECT RAISE(ABORT, 'receipt failed'); END;").unwrap();
    assert!(fixture.call(request.clone()).unwrap_err().to_string().contains("receipt failed"));
    assert_eq!(fixture.call(json!({"action":"trash"})).unwrap(), trash);
    assert_eq!(db.pending_count().unwrap(), 1);
    db.connection.execute_batch("DROP TRIGGER fail_trash_receipt;").unwrap();

    let path = fixture.shared.path().join("keyboard.json");
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(fixture.call(request.clone()).is_err());
    assert_eq!(db.pending_count().unwrap(), 2);
    fs::remove_dir(&path).unwrap();
    assert_eq!(fixture.call(request.clone()).unwrap()["items"], json!([]));
    assert_eq!(fixture.call(json!({"action":"keyboard"})).unwrap()["libraries"][0]["records"][0]["id"], "snippet-one");
    assert_eq!(db.pending_count().unwrap(), 2);
    let receipt = db.meta("mobile-trash-restore-operation-one").unwrap().unwrap();
    assert!(receipt.get("result").is_none());
    let revision = db.record(&fixture.library, "snippet-one").unwrap().unwrap()["revision"].clone();
    fixture.call(json!({"action":"delete","operation_id":"delete-operation-two","library":fixture.library,"id":"snippet-one","record_key":fixture.key(&fixture.library),"record_revision":revision})).unwrap();
    let current = fixture.call(json!({"action":"trash"})).unwrap();
    assert_eq!(current.as_array().unwrap().len(), 1);
    assert_eq!(fixture.call(request.clone()).unwrap()["items"], current);
    let mut legacy = receipt;
    legacy["result"] = json!({"completed":true,"items":[]});
    db.set_meta("mobile-trash-restore-operation-one", &legacy).unwrap();
    assert_eq!(fixture.call(request).unwrap()["items"], current);
    assert_eq!(db.pending_count().unwrap(), 3);
}

#[test]
fn a_resumable_draft_retains_its_create_receipt_after_a_lost_reply() {
    let fixture = Fixture::new();
    let editing = json!({"operation_id":"create-operation-one","library":fixture.library,"destination_audience":"personal"});
    fixture.call(json!({"action":"draft","draft":{"editing":editing,"fields":{"replace":"Copy"}}})).unwrap();
    let mut request = editing;
    request["action"] = json!("save");
    request["entry"] = json!(Match { replace:"Copy".into(), ..Default::default() });
    let saved = fixture.call(request.clone()).unwrap();
    let db = Database::open(fixture.private.path()).unwrap();
    let key = "mobile-save-create-operation-one";
    db.connection.execute("UPDATE meta SET value=json_set(value,'$.at',0) WHERE key=?1", [key]).unwrap();
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["draft"]["editing"]["operation_id"], request["operation_id"]);
    assert_eq!(fixture.call(request).unwrap(), saved);
    assert_eq!(db.pending_count().unwrap(), 1);
    assert_eq!(db.records(&fixture.library).unwrap().len(), 2);
    fixture.call(json!({"action":"draft","draft":null})).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    assert!(db.meta(key).unwrap().is_none());
}

#[test]
fn operation_receipts_expire_after_thirty_days_but_keep_recent_idempotency() {
    let fixture = Fixture::new();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let db = Database::open(fixture.private.path()).unwrap();
    db.set_meta("mobile-save-recent-operation", &json!({"signature":"x","result":{"id":"a"},"at":now})).unwrap();
    db.set_meta("mobile-save-old-operation", &json!({"signature":"x","result":{"id":"b"},"at":now - 31 * 24 * 60 * 60})).unwrap();
    db.set_meta("mobile-delete-legacy-operation", &json!({"signature":"x","result":{"deleted":true}})).unwrap();
    db.set_meta("mobile-trash-ancient-operation", &json!({"signature":"x","result":{},"at":now - 40 * 24 * 60 * 60})).unwrap();
    fixture.call(json!({"action":"state"})).unwrap();
    let db = Database::open(fixture.private.path()).unwrap();
    assert!(db.meta("mobile-save-recent-operation").unwrap().is_some());
    assert!(db.meta("mobile-save-old-operation").unwrap().is_none());
    let legacy = db.meta("mobile-delete-legacy-operation").unwrap().expect("legacy receipt must be stamped, not dropped, on first open");
    assert!(legacy["at"].as_i64().is_some_and(|at| at >= now - 1 && at <= now + 1));
    assert!(db.meta("mobile-trash-ancient-operation").unwrap().is_none());
    assert_eq!(db.meta("mobile_identity").unwrap(), None);
}

#[test]
fn identities_cannot_mix_accounts_or_server_origins() {
    let fixture = Fixture::new();
    let request = json!({"action":"bind","user":"one","server":"https://example.test","account":"account-one"});
    let check = json!({"action":"check_binding","user":"one","server":"https://example.test","account":"account-one"});
    assert!(fixture.call(check.clone()).is_err());
    assert_eq!(Database::open(fixture.private.path()).unwrap().meta("mobile_identity").unwrap(), None);
    fixture.call(request.clone()).unwrap();
    fixture.call(check).unwrap();
    let draft = json!({"text":"Keep my draft"});
    fixture.call(json!({"action":"draft","draft":draft})).unwrap();
    assert!(fixture.call(json!({"action":"bind","user":"one","server":"https://other.test","account":"account-one"})).is_err());
    assert!(fixture.call(json!({"action":"bind","user":"one","server":"https://example.test","account":"account-two"})).is_err());
    for action in ["bind", "check_binding"] {
        assert!(fixture.call(json!({"action":action,"server":"https://example.test","account":"account-one","user":"two"})).is_err());
        assert!(fixture.call(json!({"action":action,"server":"https://example.test","account":"account-one"})).is_err());
    }
    fixture.call(request).unwrap();
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["draft"], draft);
}

#[test]
fn legacy_binding_requires_the_last_synced_user_or_the_existing_device_grant() {
    for synced in [true, false] {
        let fixture = Fixture::new();
        let db = Database::open(fixture.private.path()).unwrap();
        let old = json!({"server":"https://example.test","account":"team"});
        db.set_meta("mobile_identity", &old).unwrap();
        db.set_meta("mobile_draft", &json!({"text":"Unsaved"})).unwrap();
        let mut expected = old.clone();
        expected["user"] = json!("one");
        if synced { db.set_meta("statistics_identity", &expected).unwrap(); }
        let mut request = json!({"action":"bind","server":"https://example.test","account":"team","user":"two"});
        assert!(fixture.call(request.clone()).is_err());
        assert_eq!(db.meta("mobile_identity").unwrap(), Some(old));
        request["user"] = json!("one");
        if !synced {
            assert!(fixture.call(request.clone()).is_err());
            request["action"] = json!("check_binding");
            request["legacy_refresh"] = json!(true);
        }
        fixture.call(request.clone()).unwrap();
        assert_eq!(db.meta("mobile_identity").unwrap(), Some(expected));
        request["user"] = json!("two");
        assert!(fixture.call(request).is_err());
        assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["draft"]["text"], "Unsaved");
    }
}

#[test]
fn conflict_resolution_is_durable_and_duplicate_taps_do_not_queue_twice() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    db.set_meta("conflicts", &json!([{"_id":"conflict-one","library":fixture.library,"snippet":"snippet-one"}])).unwrap();
    let request = json!({"action":"resolve","id":"conflict-one","choice":"local","operation_id":"resolve-operation-one","base_library":fixture.library,"base_revision":1});
    fixture.call(request.clone()).unwrap(); fixture.call(request).unwrap();
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["conflicts"][0]["pending_choice"], "local");
    let other = json!({"action":"resolve","id":"conflict-one","choice":"server","operation_id":"resolve-operation-two"});
    assert!(fixture.call(other).unwrap_err().to_string().contains("different decision"));
    let operations = Database::open(fixture.private.path()).unwrap().pending().unwrap();
    assert_eq!(operations.len(), 1); assert_eq!(operations[0].1["kind"], "resolve");
    assert_eq!(operations[0].1["body"]["base_revision"], 1);
    assert_eq!(operations[0].1["body"]["base_library"], fixture.library);
}

#[test]
fn conflict_review_uses_current_server_record_and_rejects_unseen_changes() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    let conflicts = json!([{"_id":"conflict","library":fixture.library,"snippet":"snippet-one","server":{"title":"Historical"}}]);
    db.set_meta("conflicts", &conflicts).unwrap();
    let reviewed = fixture.call(json!({"action":"state"})).unwrap()["conflicts"][0].clone();
    assert_eq!(reviewed["server"]["title"], "Greeting");
    let mut decision = json!({"action":"resolve","id":"conflict","choice":"local","operation_id":"resolve-operation-one","base_library":reviewed["library"],"base_revision":reviewed["base_revision"]});
    let mut updated = db.library(&fixture.library).unwrap();
    updated["records"] = json!(db.records(&fixture.library).unwrap());
    updated["revision"] = json!(2);
    updated["records"][0]["revision"] = json!(2);
    updated["records"][0]["content"]["text"] = json!("New version");
    db.apply(&json!({"libraries":[updated],"accessible":[fixture.library],"conflicts":conflicts,"protocol":6,"cursor":2}), None).unwrap();
    assert!(fixture.call(decision.clone()).unwrap_err().to_string().contains("changed"));
    let latest = fixture.call(json!({"action":"state"})).unwrap()["conflicts"][0].clone();
    assert_eq!(latest["server"]["content"]["text"], "New version");
    assert_eq!(latest["base_revision"], 2);
    decision["base_revision"] = latest["base_revision"].clone();
    decision["base_library"] = json!("other");
    assert!(fixture.call(decision.clone()).unwrap_err().to_string().contains("changed"));
    assert!(!db.has_pending().unwrap());
    decision["base_library"] = latest["library"].clone();
    fixture.call(decision).unwrap();
    assert_eq!(db.pending().unwrap()[0].1["body"]["base_revision"], 2);
}

#[test]
fn mobile_sync_retries_a_lost_server_response_without_persisting_credentials() {
    use std::{io::{Read, Write}, net::TcpListener, time::{Duration, Instant}};
    let fixture = Fixture::new(); fixture.edit(1, "Offline change").unwrap();
    let db = Database::open(fixture.private.path()).unwrap();
    let mut remote = db.library(&fixture.library).unwrap();
    remote["records"] = json!(db.records(&fixture.library).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let server = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let worker = std::thread::spawn(move || {
        let mut submissions = Vec::new(); let mut requests = 0;
        let deadline = Instant::now() + Duration::from_secs(10);
        while requests < 5 {
            assert!(Instant::now() < deadline, "Mock sync server timed out");
            let (mut stream, _) = match listener.accept() { Ok(value) => value, Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => { std::thread::sleep(Duration::from_millis(5)); continue; }, Err(error) => panic!("{error}") };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut bytes = Vec::new(); let mut byte = [0];
            // Skip connections that close early or come from other local programs probing ports.
            while !bytes.ends_with(b"\r\n\r\n") { if stream.read_exact(&mut byte).is_err() { break; } bytes.push(byte[0]); }
            if !bytes.ends_with(b"\r\n\r\n") { continue; }
            let headers = String::from_utf8(bytes).unwrap().to_lowercase();
            if !headers.contains("authorization: bearer test-access") { continue; }
            assert!(headers.contains("x-typerelay-sync-protocol: 6"));
            let size = headers.lines().find_map(|line|line.strip_prefix("content-length: ")).map(|size|size.parse::<usize>().unwrap()).unwrap_or(0);
            let mut body = vec![0; size]; stream.read_exact(&mut body).unwrap(); requests += 1;
            let response = if headers.starts_with("post ") {
                let body: Value = serde_json::from_slice(&body).unwrap(); submissions.push(body["operation_id"].clone());
                if submissions.len() == 1 { continue; } // Accepted remotely, but its HTTP response was lost.
                json!({"library":remote,"conflicts":[]})
            } else { json!({"protocol":6,"cursor":2,"accessible":[remote["_id"]],"libraries":[remote],"assets":[],"conflicts":[]}) };
            let json = response.to_string();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", json.len(), json).unwrap();
        }
        assert_eq!(submissions.len(), 2); assert_eq!(submissions[0], submissions[1]);
    });
    let request = json!({"action":"sync","server":server,"access_token":"test-access"});
    assert!(fixture.call(request.clone()).is_err());
    assert_eq!(Database::open(fixture.private.path()).unwrap().pending().unwrap().len(), 1);
    fixture.call(json!({"action":"suspend"})).unwrap();
    assert_eq!(fixture.call(json!({"action":"keyboard"})).unwrap()["generation"], "suspended");
    let result = fixture.call(request).unwrap(); worker.join().unwrap();
    let keyboard = fixture.call(json!({"action":"keyboard"})).unwrap();
    assert_eq!(keyboard["generation"], result["generation"]);
    assert_ne!(keyboard["generation"], "suspended");
    assert_eq!(keyboard["libraries"][0]["records"], result["libraries"][0]["records"]);
    assert!(Database::open(fixture.private.path()).unwrap().pending().unwrap().is_empty());
    assert!(!fixture.private.path().join("sync/credentials.json").exists());
}

#[test]
fn keyboard_usage_is_durable_content_free_and_generation_bound() {
    let fixture=Fixture::new(); let db=Database::open(fixture.private.path()).unwrap();
    let identity=json!({"server":"https://example.test","account":"account","user":"user"});db.set_meta("statistics_identity",&identity).unwrap();
    let state=fixture.call(json!({"action":"state"})).unwrap();
    fixture.call(json!({"action":"keyboard_usage","generation":state["generation"],"library":fixture.library,"id":"snippet-one","kind":"insert","characters":12})).unwrap();
    let files=fs::read_dir(fixture.shared.path().join("usage")).unwrap().collect::<std::io::Result<Vec<_>>>().unwrap();assert_eq!(files.len(),1);
    let value:Value=serde_json::from_slice(&fs::read(files[0].path()).unwrap()).unwrap();assert_eq!(value["identity"],identity);assert_eq!(value["event"]["characters"],12);assert!(value["event"].get("text").is_none());
    assert!(fixture.call(json!({"action":"keyboard_usage","generation":"stale","library":fixture.library,"id":"snippet-one","kind":"insert","characters":12})).is_err());
    fixture.call(json!({"action":"reset"})).unwrap();assert!(!fixture.shared.path().join("usage").exists());
}

#[test]
fn same_named_libraries_keep_distinct_editors_for_create_update_and_delete() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    let second = "aaaaaaaaaaaaaaaaaaaaaaaa";
    let remote = json!({"_id":second,"name":"Team","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]});
    db.apply(&json!({"libraries":[remote],"accessible":[fixture.library,second],"protocol":6,"cursor":2}), None).unwrap();
    let state = fixture.call(json!({"action":"state"})).unwrap();
    let libraries = state["libraries"].as_array().unwrap();
    assert_eq!(libraries.len(), 2);
    assert_eq!(libraries[0]["name"], "Team");
    assert_eq!(libraries[1]["name"], format!("Team [{second}]"));
    let mut save = json!({"action":"save","destination_audience":"personal","operation_id":"new-team-snippet","library":second,"entry":Match{trigger:"new".into(),replace:"Private".into(),..Default::default()}});
    let saved = fixture.call(save.clone()).unwrap();
    assert_eq!(saved["library"], second);
    save["id"] = saved["id"].clone();
    save["record_revision"] = json!(1);
    save["record_key"] = fixture.key(second);
    save["operation_id"] = json!("edit-team-snippet");
    save["entry"]["replace"] = json!("Edited");
    assert_eq!(fixture.call(save).unwrap()["library"], second);
    let deleted = fixture.call(json!({"action":"delete","operation_id":"delete-team-snippet","library":second,"id":saved["id"],"record_key":fixture.key(second),"record_revision":2})).unwrap();
    assert_eq!(deleted["library"], second);
    assert_eq!(db.records(&fixture.library).unwrap().len(), 1);
    assert_eq!(db.records(second).unwrap()[0]["state"], "trashed");
}

#[test]
fn dismissal_only_removes_the_selected_recovery_and_its_linked_failure() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    let first = db.recover(&fixture.library, Some("snippet-one"), &json!({"text":"First"}), "First failure").unwrap();
    let old = db.recover(&fixture.library, Some("snippet-two"), &json!({"text":"Second"}), "Second failure").unwrap();
    fixture.edit(1, "New edit").unwrap();
    db.record_failed_operation(&db.pending().unwrap()[0].1, "Rejected").unwrap();
    let entries = fixture.call(json!({"action":"recovery"})).unwrap();
    assert_eq!(entries[2]["reason"], "Rejected");
    for _ in 0..2 { fixture.call(json!({"action":"dismiss_recovery","id":old})).unwrap(); }
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["last_failure"], "Rejected");
    assert_eq!(fixture.call(json!({"action":"recovery"})).unwrap(), json!([entries[0], entries[2]]));
    fixture.call(json!({"action":"dismiss_recovery","id":entries[2]["id"]})).unwrap();
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["last_failure"], "First failure");
    fixture.call(json!({"action":"dismiss_recovery","id":first})).unwrap();
    assert!(fixture.call(json!({"action":"state"})).unwrap()["last_failure"].is_null());
}

#[test]
fn a_downgraded_draft_can_save_a_fresh_copy_while_its_source_is_readable() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    let destination = "abcdef0123456789abcdef01";
    let mut source = db.library(&fixture.library).unwrap();
    source["permissions"]["edit"] = json!(false);
    source["records"] = json!(db.records(&fixture.library).unwrap());
    let personal = json!({"_id":destination,"name":"Personal","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]});
    db.apply(&json!({"libraries":[source,personal],"accessible":[fixture.library,destination],"protocol":6,"cursor":2}), None).unwrap();
    let draft = json!({"editing":{"id":"snippet-one","library":fixture.library},"fields":{"replace":"Local draft"}});
    fixture.call(json!({"action":"draft","draft":draft})).unwrap();
    assert!(fixture.edit(1, "Local draft").is_err());
    let mut request = json!({"action":"save","destination_audience":"personal","operation_id":"draft-copy-operation","library":destination,"source_library":fixture.library,"entry":Match{replace:"Local draft".into(),..Default::default()}});
    let shared = json!({"_id":destination,"name":"Personal","revision":2,"shared":true,"audience":"team-a","state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]});
    db.apply(&json!({"libraries":[shared],"accessible":[fixture.library,destination],"protocol":6,"cursor":3}), None).unwrap();
    for audience in ["personal", "team-b"] {
        request["destination_audience"] = json!(audience);
        assert!(fixture.call(request.clone()).unwrap_err().to_string().contains("sharing changed"));
        assert!(db.pending().unwrap().is_empty());
        assert!(db.records(destination).unwrap().is_empty());
        assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["draft"], draft);
    }
    request["destination_audience"] = json!("team-a");
    let copy = fixture.call(request.clone()).unwrap();
    assert_ne!(copy["id"], "snippet-one");
    assert_eq!(copy["library"], destination);
    assert_eq!(db.pending().unwrap()[0].1["body"]["destination_audience"], "team-a");
    assert_eq!(db.records(&fixture.library).unwrap()[0]["content"]["text"], "Hello");
    assert_eq!(fixture.call(request.clone()).unwrap(), copy);
    request["resume"] = json!(true);
    request["entry"]["replace"] = json!("Edited after lost reply");
    let mut retry = fixture.call(request.clone()).unwrap()["rebase"].clone();
    assert_eq!(retry["source_library"], fixture.library);
    retry["action"] = json!("save");
    retry["operation_id"] = json!("edited-copy-operation");
    retry["entry"] = request["entry"].clone();
    retry["destination_audience"] = json!("team-a");
    let mut invalid = retry.clone();
    invalid["id"] = json!("snippet-one");
    assert!(fixture.call(invalid).unwrap_err().to_string().contains("Reopen the saved copy"));
    request["operation_id"] = json!("second-copy-operation");
    db.apply(&json!({"libraries":[],"accessible":[destination],"protocol":6,"cursor":4}), None).unwrap();
    assert!(fixture.call(request).unwrap_err().to_string().contains("no longer readable"));
    assert!(fixture.call(retry).unwrap_err().to_string().contains("no longer readable"));
    assert_eq!(fixture.call(json!({"action":"state"})).unwrap()["draft"], draft);
}

#[test]
fn editor_revision_does_not_rotate_or_rewrite_the_keyboard_snapshot() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    let first = fixture.call(json!({"action":"state"})).unwrap();
    let keyboard = fixture.call(json!({"action":"keyboard"})).unwrap();
    assert!(keyboard["libraries"][0].get("editor_revision").is_none());
    assert_eq!(first["generation"], format!("{:x}", Sha256::digest(serde_json::to_vec(&(db.meta("statistics_identity").unwrap(), &keyboard["libraries"])).unwrap())));
    db.connection.execute("UPDATE libraries SET version=version+1", []).unwrap();
    let next = fixture.call(json!({"action":"state"})).unwrap();
    assert_eq!(next["libraries"][0]["editor_revision"], first["libraries"][0]["editor_revision"].as_i64().unwrap() + 1);
    assert_eq!(first["generation"], next["generation"]);
    assert_eq!(keyboard, fixture.call(json!({"action":"keyboard"})).unwrap());
}

#[test]
fn malformed_keyboard_events_are_quarantined_while_valid_events_reach_sync() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    let identity = json!({"server":"https://example.test","account":"account","user":"user"});
    let usage = fixture.shared.path().join("usage");
    fs::create_dir(&usage).unwrap();
    let event = Database::usage_event(&fixture.library, "snippet-one", false, "copy", "mobile", 5);
    let valid = json!({"identity":identity,"event":event});
    fs::write(usage.join("good"), valid.to_string()).unwrap();
    fs::write(usage.join("broken"), "{").unwrap();
    fs::write(usage.join("missing"), json!({"identity":identity,"event":{}}).to_string()).unwrap();
    fs::write(usage.join("partial.tmp"), "{").unwrap();
    for _ in 0..2 {
        assert_eq!(fixture.call(json!({"action":"sync"})).unwrap_err().to_string(), "Missing server");
        assert_eq!(db.pending_usage(&identity).unwrap(), [event.clone()]);
    }
    assert!(usage.join("broken.invalid").exists() && usage.join("missing.invalid").exists());
    assert!(!usage.join("good").exists() && usage.join("partial.tmp").exists());
}

#[test]
fn purge_clears_only_linked_drafts_and_rejects_late_writes_and_copies() {
    for whole in [false, true] {
        let fixture = Fixture::new();
        let db = Database::open(fixture.private.path()).unwrap();
        let local = db.create("Personal").unwrap();
        let editing = json!({"operation_id":"unsaved-draft-operation","id":"snippet-one","library":fixture.library});
        let copy = json!({"operation_id":"copy-draft-operation","source_id":"snippet-one","source_library":fixture.library,"library":local.id,"destination_audience":"personal"});
        let write = |editing:&Value| fixture.call(json!({"action":"draft","draft":{"editing":editing,"fields":{"replace":"Unsent"}}}));
        write(if whole { &copy } else { &editing }).unwrap();
        let target = json!({"id":"snippet-one","type":"snippet","library":fixture.library,"revision":1});
        db.trash_action(&target, "trash").unwrap();
        let state = fixture.call(json!({"action":"state","editing":editing})).unwrap();
        assert_eq!(state["draft"]["fields"]["replace"], "Unsent");
        assert!(state["purged_operation"].is_null());
        let purge = if whole { json!({"purged":[fixture.library]}) } else { json!({"tombstones":[{"library":fixture.library,"id":"snippet-one","revision":3}]}) };
        db.apply(&purge, None).unwrap();
        assert!(db.meta("mobile_draft").unwrap().is_none());
        for item in [&editing, &copy] {
            let state = fixture.call(json!({"action":"state","editing":item})).unwrap();
            assert_eq!(state["purged_operation"], item["operation_id"]);
            assert!(state["draft"].is_null());
            assert!(write(item).is_err());
        }
        let mut save = copy;
        save["action"] = json!("save");
        save["entry"] = json!(Match { replace:"Copy".into(), ..Default::default() });
        assert!(fixture.call(save).unwrap_err().to_string().contains("permanently deleted"));
        let other = json!({"library":if whole { &local.id } else { &fixture.library },"operation_id":"other-draft-operation"});
        write(&other).unwrap();
        db.apply(&purge, None).unwrap();
        assert_eq!(db.meta("mobile_draft").unwrap().unwrap()["editing"], other);
    }
}

#[test]
fn revocation_is_not_a_purge_and_does_not_allow_a_draft_copy() {
    let fixture = Fixture::new();
    let db = Database::open(fixture.private.path()).unwrap();
    let destination = db.create("Local").unwrap();
    let editing = json!({"operation_id":"draft-operation-revoked","library":fixture.library,"id":"snippet-one"});
    fixture.call(json!({"action":"draft","draft":{"editing":editing}})).unwrap();
    db.apply(&json!({"accessible":[],"libraries":[],"cursor":2}),None).unwrap();
    let state = fixture.call(json!({"action":"state","editing":editing})).unwrap();
    assert!(state["purged_operation"].is_null());
    assert_eq!(state["draft"]["editing"], editing);
    let copy = json!({"action":"save","library":destination.id,"source_library":fixture.library,"source_id":"snippet-one","operation_id":"copy-revoked-draft","destination_audience":"personal","entry":Match{replace:"Copy".into(),..Default::default()}});
    assert!(fixture.call(copy).unwrap_err().to_string().contains("no longer readable"));
}

#[test]
fn edited_retry_after_publication_failure_targets_the_committed_record_and_checks_its_contents() {
    for create in [false, true] {
        let fixture = Fixture::new();
        let db = Database::open(fixture.private.path()).unwrap();
        let mut editing = json!({"library":fixture.library,"destination_audience":"personal","operation_id":"save-operation-before-failure"});
        if !create {
            editing["id"] = json!("snippet-one");
            editing["record_revision"] = json!(1);
            editing["record_key"] = fixture.key(&fixture.library);
        }
        fixture.call(json!({"action":"draft","draft":{"editing":editing}})).unwrap();
        let mut request = editing.clone();
        request["action"] = json!("save");
        request["resume"] = json!(true);
        request["entry"] = json!(Match{replace:"Committed".into(),..Default::default()});
        let assets = fixture.shared.path().join("assets");
        if assets.exists() { fs::remove_dir(&assets).unwrap(); }
        fs::write(&assets, "blocked").unwrap();
        assert!(fixture.call(request.clone()).is_err());
        assert_eq!(db.pending_count().unwrap(), 1);
        fs::remove_file(&assets).unwrap();
        let draft = fixture.call(json!({"action":"state"})).unwrap()["draft"].clone();
        assert_eq!(draft["destinationLocked"], true);
        let mut retargeted = request.clone();
        retargeted["library"] = json!(db.create("Other").unwrap().id);
        assert!(fixture.call(retargeted).unwrap_err().to_string().contains("already completed"));
        let saved = fixture.call(request.clone()).unwrap();
        assert_eq!(db.pending_count().unwrap(), 1);
        request["entry"]["replace"] = json!("Edited again");
        let response = fixture.call(request.clone()).unwrap();
        let mut retry = response["rebase"].clone();
        assert_eq!(retry["id"], saved["id"]);
        assert_eq!(retry["library"], fixture.library);
        assert_eq!(db.pending_count().unwrap(), 1);
        retry["action"] = json!("save");
        retry["entry"] = request["entry"].clone();
        retry["destination_audience"] = json!("personal");
        retry["operation_id"] = json!("save-operation-after-failure");
        assert_eq!(fixture.call(retry.clone()).unwrap(), saved);
        assert_eq!(fixture.call(retry.clone()).unwrap(), saved);
        assert_eq!(db.pending_count().unwrap(), 2);
        assert_eq!(db.records(&fixture.library).unwrap().len(), if create { 2 } else { 1 });
        retry["operation_id"] = json!("another-stale-retry");
        retry["entry"]["replace"] = json!("Stale edit");
        assert!(fixture.call(retry).unwrap_err().to_string().contains("changed"));
        assert_eq!(db.record(&fixture.library,saved["id"].as_str().unwrap()).unwrap().unwrap()["content"]["text"], "Edited again");
        db.apply(&json!({"tombstones":[{"library":fixture.library,"id":saved["id"],"revision":4}]}), None).unwrap();
        assert!(db.meta("mobile_draft").unwrap().is_none());
        assert_eq!(fixture.call(json!({"action":"state","editing":editing})).unwrap()["purged_operation"], editing["operation_id"]);
    }
}


#[test]
fn copied_draft_rebase_keeps_source_until_save() {
    for purge in [false, true] {
        let fixture = Fixture::new();
        let db = Database::open(fixture.private.path()).unwrap();
        let destination = db.create("Local").unwrap();
        let mut request = json!({"action":"save","destination_audience":"personal","operation_id":"original-copy-request","library":destination.id,"source_library":fixture.library,"source_id":"snippet-one","entry":Match{replace:"Initial copy".into(),..Default::default()}});
        let saved = fixture.call(request.clone()).unwrap();
        request["entry"]["replace"] = json!("Edited copy");
        request["resume"] = json!(true);
        let mut retry = fixture.call(request.clone()).unwrap()["rebase"].clone();
        assert_eq!(retry["source_id"], "snippet-one");
        retry["action"] = json!("save");
        retry["entry"] = request["entry"].clone();
        retry["destination_audience"] = json!("personal");
        retry["operation_id"] = json!("edited-copy-request");
        if purge {
            db.apply(&json!({"tombstones":[{"library":fixture.library,"id":"snippet-one","revision":4}]}), None).unwrap();
            assert!(fixture.call(json!({"action":"draft","draft":{"editing":retry}})).unwrap_err().to_string().contains("permanently deleted"));
            assert!(fixture.call(retry).unwrap_err().to_string().contains("permanently deleted"));
        } else {
            fixture.call(json!({"action":"draft","draft":{"editing":retry}})).unwrap();
            let key = "mobile-save-original-copy-request";
            let mut receipt = db.meta(key).unwrap().unwrap();
            receipt["at"] = json!(1);
            db.set_meta(key, &receipt).unwrap();
            Mobile::prune_receipts(&db).unwrap();
            assert_eq!(fixture.call(retry).unwrap(), saved);
            fixture.call(json!({"action":"draft","draft":null})).unwrap();
            Mobile::prune_receipts(&db).unwrap();
            assert!(db.meta(key).unwrap().is_none());
        }
    }
}

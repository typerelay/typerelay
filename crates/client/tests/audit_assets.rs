use std::{fs, io::{Read, Write}, net::TcpListener};
use serde_json::json;
use sha2::{Digest, Sha256};
use typerelay_client::{database::Database, sync::{Credentials, Sync}};

fn image(db: &Database, color: u32) -> String {
    let image = image::RgbaImage::from_pixel(1, 1, image::Rgba([color as u8, (color >> 8) as u8, 0, 128]));
    let mut output = std::io::Cursor::new(Vec::new()); image.write_to(&mut output, image::ImageFormat::Png).unwrap();
    let bytes = output.into_inner(); let id = format!("{:x}", Sha256::digest(&bytes));
    db.put_asset(&json!({"id":id,"mime_type":"image/png","size":bytes.len(),"width":1,"height":1,"animated":false,"source_urls":["https://example.test/one.png","https://example.test/two.png"]}), &bytes, true).unwrap();
    id
}

#[test]
fn bundles_roundtrip_500_images_and_preserve_existing_destinations() {
    let root = tempfile::tempdir().unwrap(); let db = Database::open(&root.path().join("source")).unwrap();
    let entries: Vec<_> = (0..500).map(|i| json!({"trigger":format!("i{i}"),"type":"rich_text","replace":format!("![](typerelay-asset:{})",image(&db,i))})).collect();
    db.import("Images", &json!({"matches":entries}).to_string()).unwrap();
    let path = root.path().join("images.typerelay.zip"); db.export("Images", &path).unwrap();
    let original = fs::read(&path).unwrap(); assert!(db.export("Images", &path).is_err()); assert_eq!(fs::read(&path).unwrap(), original);
    let archive = zip::ZipArchive::new(fs::File::open(&path).unwrap()).unwrap(); assert_eq!(archive.len(), 502);
    let target = Database::open(&root.path().join("target")).unwrap(); assert_eq!(target.import_bundle("Restored", &path).unwrap().entries.len(), 500);
    let id = entries[0]["replace"].as_str().unwrap().trim_start_matches("![](typerelay-asset:").trim_end_matches(')');
    let (restored, bytes) = target.asset(id).unwrap().unwrap();
    assert_eq!(restored["source_urls"], json!([]));
    assert_eq!(format!("{:x}", Sha256::digest(bytes)), id);
    let more: Vec<_> = (0..999).map(|i| json!({"trigger":format!("many{i}"),"type":"rich_text","replace":format!("![](typerelay-asset:{})",image(&db,i))})).collect();
    db.import("Too many", &json!({"matches":more}).to_string()).unwrap();
    let refused = root.path().join("refused.typerelay.zip"); assert!(db.export("Too many", &refused).is_err()); assert!(!refused.exists());
}

#[test]
fn imports_a_bundle_exported_with_zip_6() {
    let root = tempfile::tempdir().unwrap();
    let bundle = root.path().join("zip6.typerelay.zip");
    // Exported by TypeRelay at f720b8d using zip 6.0.0.
    fs::write(&bundle, include_bytes!("fixtures/zip6.typerelay.zip")).unwrap();
    let db = Database::open(&root.path().join("restored")).unwrap();
    let restored = db.import_bundle("Restored", &bundle).unwrap();
    let id = "f6e290ada1b86a1d84ff1fcaf5c002a16b938ed69cea94ed176227461d09bb6c";
    assert_eq!(restored.entries.len(), 1);
    assert_eq!(restored.entries[0].trigger, "legacy-pixel");
    assert_eq!(restored.entries[0].replace, format!("![](typerelay-asset:{id})"));
    let (metadata, bytes) = db.asset(id).unwrap().unwrap();
    assert_eq!(format!("{:x}", Sha256::digest(bytes)), id);
    assert_eq!(metadata["source_urls"], json!(["https://example.test/pixel.png"]));
}

#[test]
fn legacy_native_bundle_sources_are_still_read() {
    let root = tempfile::tempdir().unwrap(); let db = Database::open(&root.path().join("source")).unwrap(); let id = image(&db, 1);
    let (metadata, bytes) = db.asset(&id).unwrap().unwrap(); let path = root.path().join("legacy.typerelay.zip");
    let mut zip = zip::ZipWriter::new(fs::File::create(&path).unwrap()); let options = zip::write::SimpleFileOptions::default();
    for (name, bytes) in [("bundle.json".into(), json!({"version":1,"name":"Old","assets":[id]}).to_string().into_bytes()), ("snippets.yml".into(), json!({"matches":[{"trigger":"old","type":"rich_text","replace":format!("![](typerelay-asset:{id})")}]}).to_string().into_bytes()), (format!("metadata/{id}.json"), metadata.to_string().into_bytes()), (format!("assets/{id}"), bytes)] { zip.start_file(name, options).unwrap(); zip.write_all(&bytes).unwrap(); }
    zip.finish().unwrap();
    let target = Database::open(&root.path().join("target")).unwrap(); target.import_bundle("Old", &path).unwrap();
    assert_eq!(target.asset(&id).unwrap().unwrap().0["source_urls"], metadata["source_urls"]);
}

#[test]
fn sync_only_transfers_pending_references_and_checks_each_account() {
    let root = tempfile::tempdir().unwrap(); let directory = root.path().join("data"); let db = Database::open(&directory).unwrap(); let id = image(&db, 1); let private_id = image(&db, 2);
    db.import("Private", &json!({"matches":[{"trigger":"private","type":"rich_text","replace":format!("![](typerelay-asset:{private_id})")}]}).to_string()).unwrap();
    db.import("Selected", &json!({"matches":[{"trigger":"selected","type":"rich_text","replace":format!("![](typerelay-asset:{id})")}]}).to_string()).unwrap();
    assert!(db.pending_asset_ids(db.latest_pending_seq().unwrap()).unwrap().is_empty()); db.enroll("Selected").unwrap(); assert_eq!(db.pending_asset_ids(db.latest_pending_seq().unwrap()).unwrap(), vec![id.clone()]);
    // An earlier account's uploaded flag must never suppress the current account's presence check.
    for account in ["first", "second", "present", "complete"] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap(); let server = format!("http://{}", listener.local_addr().unwrap()); let expected = id.clone();
        let worker = std::thread::spawn(move || {
            let mut paths = Vec::new();
            for _ in 0..if account == "complete" { 3 } else if account == "present" { 4 } else { 5 } {
                let (mut stream, _) = listener.accept().unwrap(); let mut headers = Vec::new(); let mut byte = [0];
                while !headers.ends_with(b"\r\n\r\n") { stream.read_exact(&mut byte).unwrap(); headers.push(byte[0]); }
                let headers = String::from_utf8(headers).unwrap(); let path = headers.lines().next().unwrap().to_owned();
                let length = headers.lines().find_map(|line| line.to_lowercase().strip_prefix("content-length: ").and_then(|value| value.parse::<usize>().ok())).unwrap_or(0);
                let mut bytes = vec![0; length]; stream.read_exact(&mut bytes).unwrap();
                let (status, body) = if path.starts_with("GET ") { ("200 OK", json!({"protocol":6,"cursor":0,"libraries":[],"assets":[],"conflicts":[]})) }
                else if path.starts_with("POST /api/v2/assets/presence ") { assert_eq!(serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["ids"], json!([expected])); ("200 OK", if account == "present" || account == "complete" { json!({"missing":[],"assets":[{"id":expected,"source_urls":if account == "complete" { vec!["https://example.test/one.png","https://example.test/two.png"] } else { vec!["https://example.test/one.png"] }}]}) } else { json!({"missing":[expected],"assets":[]}) }) }
                else if path.starts_with("PUT ") { assert!(path.contains(&expected)); assert_eq!(format!("{:x}",Sha256::digest(&bytes)), expected); ("200 OK",json!({})) }
                else if path.starts_with("PATCH ") { assert_eq!(path,format!("PATCH /api/v2/assets/{expected}/sources HTTP/1.1")); assert_eq!(serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["source_urls"],if account == "present" {json!(["https://example.test/two.png"])} else {json!(["https://example.test/one.png","https://example.test/two.png"])}); ("200 OK",json!({"saved":true})) }
                else { assert!(path.starts_with("POST /api/v2/libraries ")); ("503 Service Unavailable",json!({"error":"retry"})) };
                paths.push(path); let body = body.to_string(); write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
            paths
        });
        let sync = Sync::new(root.path().join("sync-root"), directory.clone()).unwrap();
        assert!(sync.cycle_authenticated(&mut Credentials { user:None, server, access_token:"test".into(), refresh_token:String::new(), account:Some(account.into()), device:None }).is_err());
        let paths = worker.join().unwrap(); assert!(paths[1].contains("assets/presence")); assert_eq!(paths.iter().any(|path| path.starts_with("PUT ")), account == "first" || account == "second"); assert_eq!(paths.iter().any(|path| path.starts_with("PATCH ")), account != "complete"); assert!(!paths.iter().any(|path| path.contains(&private_id)));
    }
}

#[test]
fn oversized_bundles_are_rejected_before_import() {
    let root = tempfile::tempdir().unwrap(); let db = Database::open(&root.path().join("data")).unwrap(); let path = root.path().join("large.typerelay.zip");
    let mut zip = zip::ZipWriter::new(fs::File::create(&path).unwrap()); let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    zip.start_file("bundle.json", options).unwrap(); zip.write_all(br#"{"version":1,"assets":[]}"#).unwrap();
    zip.start_file("snippets.yml", options).unwrap(); zip.write_all(&vec![b' '; 25 * 1048576]).unwrap(); zip.finish().unwrap();
    assert!(db.import_bundle("Large", &path).unwrap_err().to_string().contains("Expanded bundle exceeds"));
    fs::File::create(&path).unwrap().set_len(16 * 1048576 + 1).unwrap();
    assert!(db.import_bundle("Large", &path).unwrap_err().to_string().contains("Bundle exceeds 16 MiB"));
    assert!(db.libraries().unwrap().is_empty());
}


#[test]
fn bundle_import_merges_existing_sources_and_rolls_back_all_writes_on_failure() {
    let root=tempfile::tempdir().unwrap(); let source=Database::open(&root.path().join("source")).unwrap(); let id=image(&source,1); let other=image(&source,2);
    let library = source.import("Images",&json!({"matches":[{"trigger":"images","type":"rich_text","replace":format!("![](typerelay-asset:{id}) ![](typerelay-asset:{other})")}]}).to_string()).unwrap();
    let proven = json!(["https://example.test/one.png","https://example.test/two.png"]);
    source.connection.execute("INSERT INTO library_asset_sources(library,asset,urls) VALUES(?1,?2,?3)", rusqlite::params![library.id, id, proven.to_string()]).unwrap();
    let bundle=root.path().join("sources.typerelay.zip"); source.export("Images",&bundle).unwrap();
    for mode in ["failure","merged","null","empty"] {
        let target=Database::open(&root.path().join(mode)).unwrap(); let(mut metadata,bytes)=source.asset(&id).unwrap().unwrap(); metadata["source_urls"]=json!(["https://existing.test/original.png","https://example.test/one.png"]); if mode=="null" { metadata["source_urls"]=serde_json::Value::Null; } target.put_asset(&metadata,&bytes,false).unwrap();
        if mode=="empty" { source.connection.execute("DELETE FROM library_asset_sources WHERE library=?1",[&library.id]).unwrap(); fs::remove_file(&bundle).unwrap(); source.export("Images",&bundle).unwrap(); }
        if mode=="failure" {
            assert!(target.import_bundle("invalid/name",&bundle).is_err());
            assert_eq!(target.asset(&id).unwrap().unwrap().0["source_urls"],metadata["source_urls"]);
            assert!(target.asset(&other).unwrap().is_none()); assert!(target.libraries().unwrap().is_empty());
        } else {
            target.import_bundle("Imported",&bundle).unwrap();
            let expected=if mode=="empty" { metadata["source_urls"].clone() } else if mode=="null" { json!(["https://example.test/one.png","https://example.test/two.png"]) } else { json!(["https://existing.test/original.png","https://example.test/one.png","https://example.test/two.png"]) };
            assert_eq!(target.asset(&id).unwrap().unwrap().0["source_urls"],expected);
            let exported=root.path().join(format!("{mode}.typerelay.zip")); target.export("Imported",&exported).unwrap();
            let mut zip=zip::ZipArchive::new(fs::File::open(exported).unwrap()).unwrap(); let mut text=String::new(); zip.by_name("bundle.json").unwrap().read_to_string(&mut text).unwrap();
            assert_eq!(serde_json::from_str::<serde_json::Value>(&text).unwrap()["asset_metadata"][&id]["source_urls"], if mode == "empty" { json!([]) } else { proven.clone() });
        }
    }
}


#[test]
fn multiline_exports_round_trip_without_relaxing_library_limits() {
    let root = tempfile::tempdir().unwrap(); let source = Database::open(&root.path().join("source")).unwrap();
    let text = format!("{}\n", "x".repeat(49)).repeat(1280);
    let entries: Vec<_> = (0..16).map(|index| json!({"trigger":format!("item{index}"),"replace":text})).collect();
    let file = source.import("Multiline", &json!({"matches":entries}).to_string()).unwrap();
    let yaml = typerelay_client::bridge::Bridge::export(&file.entries).unwrap(); assert!(yaml.len() > 1048576);
    let bundle = root.path().join("multiline.typerelay.zip"); source.export("Multiline", &bundle).unwrap();
    for bundled in [false, true] {
        let target = Database::open(&root.path().join(bundled.to_string())).unwrap();
        let imported = if bundled { target.import_bundle("Restored", &bundle).unwrap() } else { target.import("Restored", &yaml).unwrap() };
        assert_eq!(imported.entries.len(), 16); assert!(imported.entries.iter().all(|entry| entry.replace == text));
        let extra = typerelay_client::config::Match { trigger:"extra".into(), replace:text.clone(), ..Default::default() };
        assert!(target.edit(&imported, None, Some(extra)).unwrap_err().to_string().contains("Library exceeds 1 MiB"));
        assert_eq!(target.editor("Restored").unwrap().entries.len(), 16);
        assert!(target.import("Oversized", &" ".repeat(16 * 1048576 + 1)).unwrap_err().to_string().contains("exceeds 16 MiB"));
    }
}

#[test]
fn cached_image_sync_merges_sources_without_fetching_or_rewriting_unchanged_bytes() {
    let root = tempfile::tempdir().unwrap(); let db = Database::open(&root.path().join("data")).unwrap(); let id = image(&db, 1);
    let (mut metadata, original) = db.asset(&id).unwrap().unwrap(); metadata["source_urls"] = json!(["https://example.test/two.png", "https://example.test/new.png"]);
    let sync = Sync::new(root.path().join("sync-root"), root.path().join("data")).unwrap();
    let credentials = Credentials { user:None, server:"http://127.0.0.1:1".into(), access_token:"test".into(), refresh_token:String::new(), account:None, device:None };
    sync.download_asset(&credentials, &db, &metadata).unwrap();
    let (merged, bytes) = db.asset(&id).unwrap().unwrap(); assert_eq!(bytes, original);
    assert_eq!(merged["source_urls"], json!(["https://example.test/one.png","https://example.test/two.png","https://example.test/new.png"]));
    let changes = db.connection.total_changes();
    for sources in [metadata["source_urls"].clone(), json!([]), serde_json::Value::Null] { metadata["source_urls"] = sources; sync.download_asset(&credentials, &db, &metadata).unwrap(); }
    assert_eq!(db.connection.total_changes(), changes);
    metadata["source_urls"] = json!([17]); assert!(sync.download_asset(&credentials, &db, &metadata).is_err());
    metadata["source_urls"] = json!([]); metadata["size"] = json!(original.len() + 1); assert!(sync.download_asset(&credentials, &db, &metadata).is_err());
    let (preserved_metadata, preserved_bytes) = db.asset(&id).unwrap().unwrap();
    assert_eq!(preserved_bytes, original); assert_eq!(preserved_metadata, merged); assert_eq!(db.connection.total_changes(), changes);
    db.import("Images", &json!({"matches":[{"trigger":"image","type":"rich_text","replace":format!("![](typerelay-asset:{id})")}]}).to_string()).unwrap();
    let bundle = root.path().join("merged.typerelay.zip"); db.export("Images", &bundle).unwrap();
    let mut archive = zip::ZipArchive::new(fs::File::open(bundle).unwrap()).unwrap(); let mut text = String::new(); archive.by_name("bundle.json").unwrap().read_to_string(&mut text).unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&text).unwrap()["asset_metadata"][&id]["source_urls"], json!([]));
}

#[test]
fn native_library_size_matches_canonical_validation_at_the_exact_limit() {
    use typerelay_client::config::Match;
    let root = tempfile::tempdir().unwrap(); let db = Database::open(root.path()).unwrap();
    let mut matches: Vec<_> = (0..16).map(|i| Match { trigger: format!("s{i}"), replace: "x".repeat(64000), ..Default::default() }).collect();
    matches.push(Match { trigger: "last".into(), replace: "x".into(), ..Default::default() });
    let remaining = 1048576 - serde_json::to_vec(&matches).unwrap().len(); matches.last_mut().unwrap().replace.push_str(&"x".repeat(remaining));
    assert_eq!(serde_json::to_vec(&matches).unwrap().len(), 1048576);
    assert_eq!(db.import("Limit", &json!({"matches":matches}).to_string()).unwrap().entries.len(), 17);
    matches.last_mut().unwrap().replace.push('x');
    let rejected = Database::open(&root.path().join("rejected")).unwrap();
    let error = rejected.import("Over limit", &json!({"matches":matches}).to_string()).unwrap_err();
    assert!(error.to_string().contains("Library exceeds 1 MiB"), "{error}");
    assert!(rejected.libraries().unwrap().is_empty());
    assert_eq!(db.libraries().unwrap().len(), 1);
}

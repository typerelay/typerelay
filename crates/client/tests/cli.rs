use std::{fs, process::Command};

#[test]
fn help_explains_commands_and_import_formats() {
    for (args, expected) in [
        (vec!["--help"], vec!["Synchronize now", "Upgrade legacy", "Import snippets"]),
        (vec!["import", "--help"], vec!["yaml", "bundle", "espanso"]),
        (vec!["migrate", "--help"], vec!["backed up", "--check", "does not import"]),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_typerelay")).args(args).output().unwrap();
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        assert!(!text.contains("proof of concept"));
        for expected in expected { assert!(text.contains(expected), "{text}"); }
    }
    let output = Command::new(env!("CARGO_BIN_EXE_typerelay")).arg("import").output().unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("espanso"));
}

#[test]
fn mutations_report_results_and_sync_errors_do_not_claim_success() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source.yml");
    let yaml = temp.path().join("converted.yml");
    let bundle = temp.path().join("library.typerelay.zip");
    let other_device = temp.path().join("other-device");
    fs::write(&source, "matches:\n- trigger: ':hello'\n  replace: Hello\n".replace("\n", "\r\n")).unwrap();
    for (args, expected) in [
        (vec!["import", "espanso", source.to_str().unwrap(), yaml.to_str().unwrap()], "Imported"),
        (vec!["import", "yaml", yaml.to_str().unwrap(), "--name", "Example"], "Imported"),
        (vec!["export", "Example", "library.typerelay.zip"], "Exported"),
        (vec!["import", "bundle", bundle.to_str().unwrap(), "--name", "Copy"], "Imported"),
        (vec!["validate"], "Valid: 1 snippets"),
        (vec!["trash", "--empty", "--yes"], "Emptied"),
        (vec!["disconnect"], "Disconnected"),
    ] {
        let config = if args.starts_with(&["import", "bundle"]) { other_device.as_path() } else { temp.path() };
        let output = Command::new(env!("CARGO_BIN_EXE_typerelay")).current_dir(temp.path()).env("XDG_CONFIG_HOME", config).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(String::from_utf8_lossy(&output.stdout).contains(expected), "{}", String::from_utf8_lossy(&output.stdout));
    }
    let output = Command::new(env!("CARGO_BIN_EXE_typerelay")).env("XDG_CONFIG_HOME", temp.path()).arg("sync").output().unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("Connect first"));
    assert!(!String::from_utf8_lossy(&output.stdout).contains("Synced"));
}

#[test]
fn recovery_command_lists_and_dismisses_preserved_content() {
    let temp=tempfile::tempdir().unwrap();let db=typerelay_client::database::Database::open(&temp.path().join("typerelay/snippets")).unwrap();
    db.recover("library",Some("snippet"),&serde_json::json!({"content":{"text":"Keep this edit"}}),"Server 410").unwrap();let id=db.recovery().unwrap()[0]["id"].as_str().unwrap().to_owned();
    let run=|args:&[&str]|Command::new(env!("CARGO_BIN_EXE_typerelay")).env("XDG_CONFIG_HOME",temp.path()).args(args).output().unwrap();
    let output=run(&["recovery"]);assert!(output.status.success());let rows:serde_json::Value=serde_json::from_slice(&output.stdout).unwrap();assert_eq!(rows[0]["reason"],"Server 410");assert_eq!(rows[0]["data"]["content"]["text"],"Keep this edit");
    assert!(run(&["recovery","--dismiss",&id]).status.success());assert!(db.recovery().unwrap().is_empty());assert!(!run(&["recovery","--dismiss",&id]).status.success());
}

#[test]
fn recovery_command_protects_unpreserved_images() {
    let temp = tempfile::tempdir().unwrap();
    let db = typerelay_client::database::Database::open(&temp.path().join("typerelay/snippets")).unwrap();
    let id = db.recover("library", Some("snippet"), &serde_json::json!({"content":{"version":2,"type":"rich_text","markdown":"Edit","assets":["missing"]}}), "Rejected").unwrap();
    let run = |args: &[&str]| Command::new(env!("CARGO_BIN_EXE_typerelay")).env("XDG_CONFIG_HOME", temp.path()).args(args).output().unwrap();
    let rows: serde_json::Value = serde_json::from_slice(&run(&["recovery"]).stdout).unwrap();
    assert_eq!(rows[0]["has_images"], true);
    assert_eq!(rows[0]["preserved"], false);
    let output = run(&["recovery", "--dismiss", &id]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains(".typerelay.zip"));
    assert_eq!(db.recovery().unwrap()[0]["id"], id);
    db.set_meta(&format!("tui_recovery_preserved:{id}"), &serde_json::json!(true)).unwrap();
    assert!(run(&["recovery", "--dismiss", &id]).status.success());
    assert!(db.recovery().unwrap().is_empty());
}

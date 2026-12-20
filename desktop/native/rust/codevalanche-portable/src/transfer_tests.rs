use super::*;
use codevalanche_settings_domain::{
    default_settings, parse_settings, SettingsEnvironment, SettingsSource, SettingsStore,
};
use serde_json::{json, Value};

#[test]
fn offline_settings_preserve_absence_and_legacy_fields_without_overwriting() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("harness-choices.json"), b"{}").unwrap();
    let archive = dir.path().join("archive");
    let dest = dir.path().join("dest");
    transfer(true, &source, &archive).unwrap();
    transfer(false, &archive, &dest).unwrap();
    assert!(!dest.join("settings.json").exists());
    let local = SettingsStore::new(SettingsEnvironment::user_data(&dest));
    assert_eq!(
        local.read_strict().unwrap().source,
        SettingsSource::FirstRunDefaults
    );
    assert!(!dest.join("settings.json").exists());

    let settings = source.join("settings.json");
    let other = dir.path().join("other");
    fs::write(&settings, b"{").unwrap();
    assert!(transfer(true, &source, &other).is_err());
    assert!(!other.exists());
    fs::write(&settings, br#"{"theme":"blue","token":"SYNTHETIC"}"#).unwrap();
    transfer(true, &source, &other).unwrap();
    assert!(!String::from_utf8_lossy(&fs::read(&other).unwrap()).contains("SYNTHETIC"));
    assert!(transfer(false, &other, &dest).is_err());
    assert!(!dest.join("settings.json").exists());
    let empty = dir.path().join("empty");
    fs::create_dir(&empty).unwrap();
    transfer(false, &other, &empty).unwrap();
    let restored = fs::read(empty.join("settings.json")).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&restored).unwrap(),
        json!({"theme":"blue"})
    );
    assert!(transfer(false, &other, &empty).is_err());
    assert_eq!(fs::read(empty.join("settings.json")).unwrap(), restored);
}

#[test]
fn versioned_settings_are_redacted_and_validated_before_publication() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    fs::create_dir(&source).unwrap();
    let settings = source.join("settings.json");
    let archive = dir.path().join("archive");
    let dest = dir.path().join("dest");
    let mut doc = default_settings();
    let row = doc["providers"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["providerId"] == "openai")
        .unwrap();
    row["enabled"] = json!(true);
    row["activation"] = json!("enabled");
    row["secretRef"] = json!({"secretName":"SYNTHETIC","version":"one"});
    let original = doc.to_string();
    fs::write(&settings, &original).unwrap();
    transfer(true, &source, &archive).unwrap();
    assert_eq!(fs::read_to_string(&settings).unwrap(), original);
    assert!(!String::from_utf8_lossy(&fs::read(&archive).unwrap()).contains("SYNTHETIC"));
    transfer(false, &archive, &dest).unwrap();
    let text = fs::read_to_string(dest.join("settings.json")).unwrap();
    let local = SettingsStore::new(SettingsEnvironment::user_data(&dest));
    assert_eq!(local.read_strict().unwrap().source, SettingsSource::File);
    let parsed = parse_settings(&text).unwrap();
    let row = parsed.settings["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["providerId"] == "openai")
        .unwrap();
    assert_eq!(row["enabled"], false);
    assert!(row.get("secretRef").is_none());
    assert!(profile::record(
        paths::SETTINGS,
        br#"{"schemaVersion":"bad"}"#.to_vec(),
        None
    )
    .is_err());
}

#[test]
fn publication_cannot_replace_a_competing_profile_or_settings_file() {
    let dir = tempfile::tempdir().unwrap();
    for existing in [false, true] {
        let stage = tempfile::tempdir_in(dir.path()).unwrap();
        let dest = dir.path().join(existing.to_string());
        fs::create_dir(&dest).unwrap();
        let occupied = dest.join("settings.json");
        fs::write(&occupied, b"concurrent").unwrap();
        fs::write(stage.path().join(paths::SETTINGS), b"{}").unwrap();
        fs::write(stage.path().join("harness-choices.json"), b"{}").unwrap();
        assert!(publish(stage, &dest, existing).is_err());
        assert_eq!(fs::read(&occupied).unwrap(), b"concurrent");
        assert!(!dest.join("harness-choices.json").exists());
    }
}

#[test]
fn duplicate_names_and_occupied_staging_files_fail_without_replacing_links() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut writer = archive::Writer::new(root).unwrap();
    writer.add(paths::SETTINGS, b"{}").unwrap();
    assert!(writer.add(paths::SETTINGS, b"{}").is_err());
    let archive = root.join("archive");
    writer.finish(root, &archive).unwrap();
    let other = root.join("occupied");
    fs::write(&other, b"unchanged").unwrap();
    let stage = tempfile::tempdir_in(root).unwrap();
    fs::hard_link(&other, stage.path().join(paths::SETTINGS)).unwrap();
    let mut input = File::open(&archive).unwrap();
    assert!(unpack(&mut input, stage.path(), stage.path(), stage.path()).is_err());
    assert_eq!(fs::read(&other).unwrap(), b"unchanged");
    assert!(transfer(true, stage.path(), &root.join("linked")).is_err());
}

#[test]
fn imported_workspace_points_to_the_destination_and_leaves_the_source_intact() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    let dest = dir.path().join("dest");
    let archive = dir.path().join("archive");
    let (projects, _) = profile::project(&source, ".creator-workspaces/local-dev/unused").unwrap();
    let project = codevalanche_projects::registry::handle(
        &projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Synthetic transfer"}),
    )
    .unwrap();
    let wid = project["workspace"]["id"].as_str().unwrap();
    let relative = Path::new(paths::WORK).join("local-dev").join(wid);
    let name = relative.join(".creator/workspace.json");
    let before = fs::read(source.join(&name)).unwrap();
    #[cfg(windows)]
    {
        // A reader allows writes but denies replacement. The staging manifest
        // must never be truncated in place if publication cannot complete.
        let _held = codevalanche_platform_core::read_without_delete(&source.join(&name)).unwrap();
        let mut files = outputs::Files::default();
        let result = profile::verify(&source, &dest, &source, &mut files);
        assert_eq!(fs::read(source.join(&name)).unwrap(), before);
        assert!(result.is_err());
        assert!(!dest.exists());
    }
    transfer(true, &source, &archive).unwrap();
    transfer(false, &archive, &dest).unwrap();
    let doc: Value = serde_json::from_slice(&fs::read(dest.join(&name)).unwrap()).unwrap();
    assert_eq!(
        Path::new(doc["rootDir"].as_str().unwrap()),
        dest.join(relative)
    );
    assert_eq!(fs::read(source.join(name)).unwrap(), before);
}

//! A file from before 17 Oct 2026 can hold run limits that no screen shows any more.
use codevalanche_settings_domain::{NoRuntimeEvidence, SettingsEnvironment, SettingsStore, default_settings};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

#[test]
fn a_save_from_a_screen_that_does_not_know_the_old_run_limits_keeps_them_in_the_file() {
    let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/.tmp").join(uuid::Uuid::new_v4().to_string());
    fs::create_dir_all(&folder).unwrap();
    let file = folder.join("settings.json");
    let mut old = default_settings();
    old["composer"]["runMaxSteps"] = json!(500);
    old["composer"]["runMaxTokens"] = json!(9_000_000);
    fs::write(&file, old.to_string()).unwrap();
    let store = SettingsStore::new(SettingsEnvironment::user_data(&folder));

    let read = store.get_api(&NoRuntimeEvidence).unwrap();
    let mut next = read["settings"].clone();
    let composer = next["composer"].as_object_mut().unwrap();
    composer.remove("runMaxSteps");
    composer.remove("runMaxTokens");
    composer.insert("autoContinueWaitMinutes".into(), json!(7));
    let saved = store.put(&next, read["revision"].as_str(), &NoRuntimeEvidence).unwrap();
    let written: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    fs::remove_dir_all(&folder).unwrap();

    assert_eq!((&read["loadState"], &saved["ok"]), (&json!("file"), &json!(true)));
    assert_eq!(written["composer"]["autoContinueWaitMinutes"], 7);
    assert_eq!(written["composer"]["runMaxSteps"], 500);
    assert_eq!(written["composer"]["runMaxTokens"], 9_000_000);
}

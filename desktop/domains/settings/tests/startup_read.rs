//! Capture only synthetic Settings responses for the mounted startup test.
#![cfg(windows)]

use codevalanche_settings_domain::{NoRuntimeEvidence, SettingsEnvironment, SettingsStore};
use std::{fs, os::windows::fs::OpenOptionsExt, path::PathBuf};

#[test]
fn guest_settings_startup_reads_preserve_the_file() {
    let root = std::env::temp_dir().join(format!("startup-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let capture = std::env::var_os("CODEVALANCHE_SETTINGS_STARTUP_FIXTURES").map(PathBuf::from);
    let healthy = r#"{"schemaVersion":"1.0.0","providers":[],"localization":{"uiLocale":"en"}}"#;
    for (name, bytes, state) in [
        ("blocked", healthy, "read_failed"),
        ("future", r#"{"schemaVersion":"2.0.0","providers":[]}"#, "read_failed"),
        ("incomplete", r#"{"schemaVersion":"1.0.0","providers":["#, "invalid_file"),
        ("healthy", healthy, "file"),
    ] {
        let profile = root.join(name);
        fs::create_dir(&profile).unwrap();
        let path = profile.join("settings.json");
        fs::write(&path, bytes).unwrap();
        let store = SettingsStore::new(SettingsEnvironment::user_data(&profile));
        let lock = (name == "blocked").then(|| {
            fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap()
        });
        let raw = store.get_raw(&NoRuntimeEvidence).unwrap();
        let result: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(result["loadState"], state);
        assert_eq!(result["writable"], state == "file");
        assert_eq!(result["loadError"].as_str(), (name == "incomplete").then_some("settings_json_invalid"));
        drop(lock);
        if name == "blocked" {
            assert_eq!(store.get_api(&NoRuntimeEvidence).unwrap()["loadState"], "file");
        }
        assert_eq!(fs::read_to_string(path).unwrap(), bytes);
        assert_eq!(fs::read_dir(profile).unwrap().count(), 1);
        if let Some(dir) = &capture {
            use std::io::Write;
            fs::File::create_new(dir.join(format!("{name}.json"))).unwrap()
                .write_all(raw.as_bytes()).unwrap();
        }
    }
}

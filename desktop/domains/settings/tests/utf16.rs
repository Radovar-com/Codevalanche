use codevalanche_settings_domain::{
    NoRuntimeEvidence, SettingsEnvironment, SettingsStore, export_settings, parse_settings,
};
use serde_json::Value;
use std::{fs, path::PathBuf};
fn fixtures() -> Value {
    serde_json::from_str(include_str!("fixtures/utf16.json")).unwrap()
}

#[test]
fn utf16_profile_and_git_export_match_node_bytes() {
    for case in fixtures().as_array().unwrap().iter().filter(|c| {
        !["persisted-lone", "opaque-settings-units"].contains(&c["name"].as_str().unwrap())
    }) {
        let parsed = parse_settings(case["inputJson"].as_str().unwrap()).unwrap();
        let exported = export_settings(&parsed.settings);
        assert_eq!(
            exported,
            case["export"].as_str().unwrap(),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn already_persisted_lone_units_are_a_valid_settings_document() {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(uuid::Uuid::new_v4().to_string());
    fs::create_dir_all(&p).unwrap();
    let case = fixtures()
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "persisted-lone")
        .unwrap()
        .clone();
    fs::write(p.join("settings.json"), case["inputJson"].as_str().unwrap()).unwrap();
    let result = SettingsStore::new(SettingsEnvironment::user_data(&p))
        .get_api(&NoRuntimeEvidence)
        .unwrap();
    fs::remove_dir_all(&p).unwrap();
    assert_eq!(result["loadState"], "file");
    assert_eq!(result["revision"], case["getRevision"]);
}

struct Profile(PathBuf);
impl Profile {
    fn new() -> Self {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/.tmp")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn store(&self) -> SettingsStore {
        SettingsStore::new(SettingsEnvironment::user_data(&self.0))
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap()
    }
}

fn same_bytes(actual: &str, expected: &str, name: &str) {
    if actual != expected {
        let at = actual
            .bytes()
            .zip(expected.bytes())
            .position(|(a, b)| a != b)
            .unwrap_or(actual.len().min(expected.len()));
        panic!(
            "{name}: JSON byte mismatch at {at}; actual length {}, expected length {}; actual {:?}; expected {:?}",
            actual.len(),
            expected.len(),
            String::from_utf8_lossy(
                &actual.as_bytes()[at.saturating_sub(80)..(at + 100).min(actual.len())]
            ),
            String::from_utf8_lossy(
                &expected.as_bytes()[at.saturating_sub(80)..(at + 100).min(expected.len())]
            )
        );
    }
}

#[test]
fn lossless_exports_revisions_and_real_file_writes_match_the_node_oracle() {
    use codevalanche_settings_domain::{
        LosslessValue, export_lossless_settings, lossless_revision, parse_lossless_settings,
    };
    for case in fixtures().as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let parsed = parse_lossless_settings(case["inputJson"].as_str().unwrap()).unwrap();
        same_bytes(
            &export_lossless_settings(&parsed.settings),
            case["export"].as_str().unwrap(),
            name,
        );
        assert_eq!(
            lossless_revision(&parsed.settings),
            case["revision"].as_str().unwrap(),
            "{name}"
        );
        // Verify legacy documents against the original fixture byte for byte.
        // On first write only, derive the expected delta outside the product.
        for existing in [true, false] {
            let mut case = case.clone();
            if !existing && LosslessValue::parse(case["inputJson"].as_str().unwrap()).unwrap().get("git").is_none() {
                use sha2::{Digest, Sha256};
                let before = case["putExport"].as_str().unwrap();
                let after = before.replace("\"createDraftPullRequests\": false", "\"createDraftPullRequests\": true");
                assert_eq!(before.len(), after.len() + 1);
                let revision = format!("{:x}", Sha256::digest(after.as_bytes()))[..32].to_owned();
                let reply = case["putResultJson"].as_str().unwrap()
                    .replace("\"createDraftPullRequests\":false", "\"createDraftPullRequests\":true")
                    .replace(case["putRevision"].as_str().unwrap(), &revision);
                case["putResultJson"] = Value::String(reply);
                case["putRevision"] = Value::String(revision);
                case["putExport"] = Value::String(after);
            }
            let p = Profile::new();
            let store = p.store();
            if existing {
                fs::write(p.0.join("settings.json"), export_settings(&codevalanche_settings_domain::default_settings())).unwrap();
            }
            let response = store
                .put_raw(
                    case["inputJson"].as_str().unwrap(),
                    None,
                    &NoRuntimeEvidence,
                )
                .unwrap();
            let mut response = LosslessValue::parse(&response).unwrap();
            response
                .as_object_mut()
                .unwrap()
                .shift_remove("settingsPath");
            same_bytes(
                &response.to_string(),
                case["putResultJson"].as_str().unwrap(),
                name,
            );
            assert_eq!(response["ok"], true, "{name}");
            assert_eq!(
                response["revision"],
                case["putRevision"].as_str().unwrap(),
                "{name}"
            );
            let expected = format!("{}\n", case["putExport"].as_str().unwrap());
            same_bytes(
                &fs::read_to_string(p.0.join("settings.json")).unwrap(),
                &expected,
                name,
            );
            let reloaded = LosslessValue::parse(&store.get_raw(&NoRuntimeEvidence).unwrap()).unwrap();
            assert_eq!(reloaded["loadState"], "file");
            assert_eq!(reloaded["revision"], response["revision"], "{name}");
            same_bytes(
                &reloaded["settings"].to_string(),
                &LosslessValue::parse(case["putExport"].as_str().unwrap())
                    .unwrap()
                    .to_string(),
                name,
            );
        }
    }
}

#[test]
fn raw_get_then_put_preserves_preexisting_lone_keys_values_and_units() {
    use codevalanche_settings_domain::LosslessValue;
    for case in fixtures().as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let p = Profile::new();
        fs::write(
            p.0.join("settings.json"),
            case["inputJson"].as_str().unwrap(),
        )
        .unwrap();
        let store = p.store();
        let mut response =
            LosslessValue::parse(&store.get_api_raw(&NoRuntimeEvidence).unwrap()).unwrap();
        response
            .as_object_mut()
            .unwrap()
            .shift_remove("settingsPath");
        same_bytes(
            &response.to_string(),
            case["getResultJson"].as_str().unwrap(),
            name,
        );
        assert_eq!(response["loadState"], "file", "{name}");
        same_bytes(
            &response["settings"].to_string(),
            case["getSettingsJson"].as_str().unwrap(),
            name,
        );
        assert_eq!(
            response["revision"],
            case["getRevision"].as_str().unwrap(),
            "{name}"
        );
        let saved = LosslessValue::parse(
            &store
                .put_raw(
                    &response["settings"].to_string(),
                    response["revision"].as_str(),
                    &NoRuntimeEvidence,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(saved["ok"], true);
        let bytes = fs::read_to_string(p.0.join("settings.json")).unwrap();
        let read = LosslessValue::parse(&store.get_api_raw(&NoRuntimeEvidence).unwrap()).unwrap();
        same_bytes(
            &read["settings"].to_string(),
            &saved["settings"].to_string(),
            name,
        );
        assert_eq!(read["revision"], saved["revision"]);
        let refused = LosslessValue::parse(
            &store
                .post_raw("{\"action\":\"restore_damaged_file\"}", &NoRuntimeEvidence)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(refused["error"], "settings_not_damaged");
        assert_eq!(
            fs::read_to_string(p.0.join("settings.json")).unwrap(),
            bytes
        );
        if name == "persisted-lone" {
            assert_eq!(read["settings"]["extension"].as_object().unwrap().len(), 3);
            assert!(bytes.contains("\\ud800"));
            assert!(bytes.contains("\\udc00"));
            assert!(!bytes.contains("A�B"));
        }
    }
}

use codevalanche_settings_domain::{
    LosslessValue, NoRuntimeEvidence, SettingsEnvironment, SettingsReadError, SettingsSource,
    SettingsStore, default_settings, export_settings,
};
use serde_json::json;
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Barrier},
};

struct Profile(PathBuf);
impl Profile {
    fn new() -> Self {
        let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/.tmp")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
    fn store(&self) -> SettingsStore {
        SettingsStore::new(SettingsEnvironment::user_data(&self.0))
    }
}

#[test]
fn utf8_replacement_in_a_profile_name_does_not_discard_the_settings_document() {
    let p = Profile::new();
    let bytes =
        b"{\"schemaVersion\":\"1.0.0\",\"providers\":[],\"profile\":{\"fullName\":\"A\xffB\"}}";
    fs::write(p.0.join("settings.json"), bytes).unwrap();
    let read = p.store().get(&NoRuntimeEvidence).unwrap();
    assert_eq!(read["loadState"], "file");
    assert_eq!(read["settings"]["profile"]["fullName"], "A\u{fffd}B");
}

#[test]
fn unchanged_field_mutation_preserves_the_existing_file_bytes() {
    let p = Profile::new();
    let original = default_settings().to_string();
    fs::write(p.0.join("settings.json"), original.as_bytes()).unwrap();
    let result = p
        .store()
        .mutate(None, &NoRuntimeEvidence, |s| s.clone())
        .unwrap();
    assert_eq!(result["ok"], true);
    assert_eq!(
        fs::read_to_string(p.0.join("settings.json")).unwrap(),
        original
    );
}

#[test]
fn lossless_writers_use_the_explicit_file_and_preserve_unmodified_values() {
    let profile = Profile::new();
    let fallback = profile.0.join("settings.json");
    let selected = profile.0.join("explicit");
    fs::create_dir(&selected).unwrap();
    let selected = selected.join("settings.json");
    let original = r#"{"schemaVersion":"1.0.0","providers":[],"projects":{"unrecognized":"\uD800"},"diff":{"ignoreWhitespaceByDefault":false,"future":69}}"#;
    fs::write(&fallback, original).unwrap();
    let mut environment = SettingsEnvironment::user_data(&profile.0);
    environment.values.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        selected.to_string_lossy().into_owned(),
    );
    let store = SettingsStore::new(environment);
    let directory = profile.0.to_string_lossy();
    for iteration in 0..20 {
        fs::write(&selected, original).unwrap();
        let start = Barrier::new(2);
        std::thread::scope(|scope| {
            let a = scope.spawn(|| {
                start.wait();
                store.mutate_lossless(None, &NoRuntimeEvidence, |current| {
                    let mut next = current.clone();
                    next["projects"]["lastAddProjectDirectory"] =
                        serde_json::Value::String(directory.to_string()).into();
                    next
                })
            });
            let b = scope.spawn(|| {
                start.wait();
                store.mutate_lossless(None, &NoRuntimeEvidence, |current| {
                    let mut next = current.clone();
                    next["diff"]["ignoreWhitespaceByDefault"] = serde_json::Value::Bool(true).into();
                    next
                })
            });
            assert_eq!(a.join().unwrap().unwrap()["ok"], true);
            assert_eq!(b.join().unwrap().unwrap()["ok"], true);
        });
        let stored = LosslessValue::parse(&fs::read_to_string(&selected).unwrap()).unwrap();
        let original_doc = LosslessValue::parse(original).unwrap();
        assert_eq!(stored["projects"]["lastAddProjectDirectory"].as_str(), Some(directory.as_ref()));
        assert_eq!(stored["diff"]["ignoreWhitespaceByDefault"], true);
        assert_eq!(stored["projects"]["unrecognized"], original_doc["projects"]["unrecognized"], "{iteration}");
        assert_eq!(stored["diff"]["future"], original_doc["diff"]["future"], "{iteration}");
        assert_eq!(stored["providers"], original_doc["providers"]);
        assert_eq!(fs::read_to_string(&fallback).unwrap(), original);
    }
}

#[test]
fn lossless_mutation_refuses_damaged_and_stale_settings_without_writing() {
    let profile = Profile::new();
    let path = profile.0.join("settings.json");
    let store = profile.store();
    let first = store.get_api(&NoRuntimeEvidence).unwrap();
    fs::write(&path, "{damaged").unwrap();
    let corrupt = store.mutate_lossless(first["revision"].as_str(), &NoRuntimeEvidence, |_| {
        panic!("damaged settings cannot be used to calculate a mutation")
    }).unwrap();
    assert_eq!(corrupt["error"], "settings_unavailable");
    assert_eq!(fs::read_to_string(&path).unwrap(), "{damaged");
    assert_eq!(fs::read_dir(&profile.0).unwrap().count(), 1);

    fs::write(&path, r#"{"schemaVersion":"1.0.0","providers":[],"diff":{"ignoreWhitespaceByDefault":true}}"#).unwrap();
    let before = fs::read(&path).unwrap();
    let stale = store.mutate_lossless(first["revision"].as_str(), &NoRuntimeEvidence, |_| {
        panic!("stale revision cannot be used to calculate a mutation")
    }).unwrap();
    assert_eq!(stale["error"], "settings_revision_conflict");
    assert_eq!(fs::read(&path).unwrap(), before);
}

#[test]
fn lossless_strict_read_uses_the_effective_file_and_matching_revision() {
    let profile = Profile::new();
    let fallback = profile.0.join("settings.json");
    fs::write(&fallback, r#"{"schemaVersion":"1.0.0","providers":[]}"#).unwrap();
    let parent = profile.0.join("explicit");
    fs::create_dir(&parent).unwrap();
    let explicit = parent.join("settings.json");
    let saved = "\u{feff}{\"schemaVersion\":\"1.0.0\",\"providers\":[],\"diff\":{\"ignoreWhitespaceByDefault\":true}}";
    fs::write(&explicit, saved).unwrap();
    let mut environment = SettingsEnvironment::user_data(&profile.0);
    environment.values.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        explicit.to_string_lossy().into_owned(),
    );
    let store = SettingsStore::new(environment);

    let snapshot = store.read_strict().unwrap();

    assert_eq!(snapshot.source, SettingsSource::File);
    assert_eq!(snapshot.settings["diff"]["ignoreWhitespaceByDefault"], true);
    let revision = store.get_api(&NoRuntimeEvidence).unwrap();
    assert_eq!(snapshot.revision, revision["revision"].as_str().unwrap());
    assert_eq!(fs::read_to_string(&explicit).unwrap(), saved);
    assert!(!parent.join("settings.json.write.lock").exists());
}

#[test]
fn lossless_strict_read_distinguishes_first_run_missing_corrupt_and_unavailable() {
    let profile = Profile::new();
    let snapshot = profile.store().read_strict().unwrap();
    assert_eq!(snapshot.source, SettingsSource::FirstRunDefaults);
    assert!(!profile.0.join("settings.json").exists());

    let explicit = profile.0.join("external").join("settings.json");
    let store = SettingsStore::new(SettingsEnvironment::explicit(&explicit));
    assert_eq!(store.read_strict().unwrap_err(), SettingsReadError::Missing);
    fs::create_dir(explicit.parent().unwrap()).unwrap();
    fs::write(&explicit, b"{\xff").unwrap();
    assert_eq!(store.read_strict().unwrap_err(), SettingsReadError::Corrupt);
    fs::write(&explicit, r#"{"schemaVersion":"2.0.0","providers":[]}"#).unwrap();
    assert_eq!(store.read_strict().unwrap_err(), SettingsReadError::Unavailable);
    assert_eq!(
        SettingsStore::new(SettingsEnvironment::default()).read_strict().unwrap_err(),
        SettingsReadError::Unavailable
    );
}

#[test]
fn lossless_mutation_refuses_invalid_utf8_without_writing() {
    let profile = Profile::new();
    let path = profile.0.join("settings.json");
    let original = b"{\"schemaVersion\":\"1.0.0\",\"providers\":[],\"legacy\":\"\xff\"}";
    fs::write(&path, original).unwrap();

    let refused = profile
        .store()
        .mutate_lossless(None, &NoRuntimeEvidence, |_| {
            panic!("a malformed UTF-8 document cannot be used to calculate a mutation")
        })
        .unwrap();

    assert_eq!(refused["statusCode"], 409);
    assert_eq!(refused["error"], "settings_unavailable");
    assert_eq!(fs::read(&path).unwrap(), original.as_slice());
    assert_eq!(fs::read_dir(&profile.0).unwrap().count(), 1);
}

#[test]
fn lossless_noop_reports_the_revision_of_the_unchanged_document() {
    let profile = Profile::new();
    let path = profile.0.join("settings.json");
    let original = br#"{"schemaVersion":"1.0.0","providers":[]}"#;
    fs::write(&path, original).unwrap();
    let store = profile.store();
    let before = store.get_api(&NoRuntimeEvidence).unwrap();

    let unchanged = store
        .mutate_lossless(before["revision"].as_str(), &NoRuntimeEvidence, Clone::clone)
        .unwrap();

    assert_eq!(unchanged["ok"], true);
    assert_eq!(unchanged["revision"].as_str(), before["revision"].as_str());
    assert_eq!(fs::read(&path).unwrap(), original.as_slice());
}

#[test]
fn lossless_provider_mutation_preserves_legacy_rows_and_unknown_fields() {
    let profile = Profile::new();
    let path = profile.0.join("settings.json");
    let original = r#"{"schemaVersion":"1.0.0","providers":[{"providerId":"claude-cli","enabled":true,"future":{"marker":"\uD800"}},{"providerId":"creator-local","enabled":false,"future":{"flag":true}}]}"#;
    fs::write(&path, original).unwrap();
    let store = profile.store();

    let saved = store
        .mutate_lossless(None, &NoRuntimeEvidence, |current| {
            let mut next = current.clone();
            let creator = next["providers"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|row| row["providerId"] == "creator-local")
                .unwrap();
            creator["enabled"] = serde_json::Value::Bool(true).into();
            next
        })
        .unwrap();

    assert_eq!(saved["ok"], true);
    let original = LosslessValue::parse(original).unwrap();
    let written = LosslessValue::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(written["providers"][0], original["providers"][0]);
    assert_eq!(written["providers"][1]["enabled"], true);
    assert_eq!(written["providers"][1]["future"], original["providers"][1]["future"]);
}

#[test]
fn lossless_provider_mutation_updates_the_canonical_row_when_an_alias_coexists() {
    let profile = Profile::new();
    let path = profile.0.join("settings.json");
    let original = r#"{"schemaVersion":"1.0.0","providers":[{"providerId":"claude-cli","enabled":true,"future":"alias"},{"providerId":"anthropic-cli","enabled":true,"future":"canonical"}]}"#;
    fs::write(&path, original).unwrap();

    let saved = profile
        .store()
        .mutate_lossless(None, &NoRuntimeEvidence, |current| {
            let mut next = current.clone();
            let claude = next["providers"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|row| row["providerId"] == "anthropic-cli")
                .unwrap();
            claude["enabled"] = serde_json::Value::Bool(false).into();
            claude["activation"] = serde_json::Value::String("disabled".into()).into();
            next
        })
        .unwrap();

    assert_eq!(saved["ok"], true);
    let original = LosslessValue::parse(original).unwrap();
    let written = LosslessValue::parse(&fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(written["providers"][0], original["providers"][0]);
    assert_eq!(written["providers"][1]["providerId"], "anthropic-cli");
    assert_eq!(written["providers"][1]["enabled"], false);
    assert_eq!(written["providers"][1]["future"], "canonical");
}

#[test]
fn lossless_mutation_refuses_an_aliased_or_oversized_document() {
    let linked = Profile::new();
    let target = linked.0.join("settings.json");
    let alias = linked.0.join("linked-settings.json");
    let original = default_settings().to_string();
    fs::write(&target, &original).unwrap();
    fs::hard_link(&target, &alias).unwrap();
    let refusal = linked.store().mutate_lossless(None, &NoRuntimeEvidence, |_| {
        panic!("a linked settings document has no write authority")
    }).unwrap();
    assert_eq!(refusal["error"], "settings_unavailable");
    assert_eq!(fs::read_to_string(&alias).unwrap(), original);

    let large = Profile::new();
    let target = large.0.join("settings.json");
    let length = 32 * 1024 * 1024 + 1;
    fs::File::create(&target).unwrap().set_len(length).unwrap();
    let refusal = large.store().mutate_lossless(None, &NoRuntimeEvidence, |_| {
        panic!("an oversized settings document must not be loaded or replaced")
    }).unwrap();
    assert_eq!(refusal["error"], "settings_unavailable");
    assert_eq!(fs::metadata(target).unwrap().len(), length);
}
impl Drop for Profile {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn api_readiness_and_authority_match_node_for_cold_live_conflicting_and_damaged_evidence() {
    use codevalanche_settings_domain::{
        ProviderDefinition, RuntimeProviderStatus, SettingsProjection,
    };
    struct Evidence {
        definitions: Vec<ProviderDefinition>,
        statuses: Vec<RuntimeProviderStatus>,
    }
    impl SettingsProjection for Evidence {
        fn provider_definitions(&self) -> Vec<ProviderDefinition> {
            self.definitions.clone()
        }
        fn runtime_statuses(&self) -> Vec<RuntimeProviderStatus> {
            self.statuses.clone()
        }
    }
    let oracle: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/oracle.json")).unwrap();
    for case in oracle["api"].as_array().unwrap() {
        let p = Profile::new();
        match case["state"].as_str().unwrap() {
            "file" => fs::write(p.0.join("settings.json"), oracle["defaults"].to_string()).unwrap(),
            "invalid" => fs::write(p.0.join("settings.json"), "{damaged").unwrap(),
            _ => {}
        }
        let evidence = Evidence {
            definitions: serde_json::from_value(oracle["definitions"].clone()).unwrap(),
            statuses: serde_json::from_value(case["runtime"].clone()).unwrap(),
        };
        let mut actual = p.store().get_api(&evidence).unwrap();
        for key in [
            "settingsPath",
            "runtimeInventory",
            "runtimeInventoryPending",
        ] {
            actual.as_object_mut().unwrap().shift_remove(key);
        }
        let mut reference = case["expected"].clone();
        if case["state"] == "missing" {
            // Derive the new first-run revision from the historical Node export,
            // independent of the product serializer. Existing files are unchanged.
            use sha2::{Digest, Sha256};
            let before = oracle["defaultExport"].as_str().unwrap();
            let after = before.replace("\"createDraftPullRequests\": false", "\"createDraftPullRequests\": true");
            assert_eq!(before.len(), after.len() + 1);
            reference["revision"] = json!(&format!("{:x}", Sha256::digest(after.as_bytes()))[..32]);
            reference["settings"]["git"]["createDraftPullRequests"] = json!(true);
        }
        if case["state"] == "invalid" {
            // The one departure from the Node reference: a damaged file may have
            // held Ask or Block for websites, so it asks where Node answered Allow.
            use sha2::{Digest, Sha256};
            let before = oracle["defaultExport"].as_str().unwrap();
            let after = before.replace("\"openWebsites\": \"allow\"", "\"openWebsites\": \"ask\"");
            assert_eq!(before.len(), after.len() + 2);
            reference["revision"] = json!(&format!("{:x}", Sha256::digest(after.as_bytes()))[..32]);
            reference["settings"]["browser"]["openWebsites"] = json!("ask");
        }
        for (key, expected) in reference.as_object().unwrap() {
            if key == "providerReadiness" {
                for (row, want) in actual[key]
                    .as_array()
                    .unwrap()
                    .iter()
                    .zip(expected.as_array().unwrap())
                {
                    assert_eq!(row, want, "{}", row["providerId"]);
                }
            } else {
                assert_eq!(&actual[key], expected, "{key}");
            }
        }
    }
}

#[test]
fn first_run_get_put_and_stale_revision_use_real_profile_io() {
    let p = Profile::new();
    let store = p.store();
    let first = store.get(&NoRuntimeEvidence).unwrap();
    assert_eq!(first["settingsAuthority"]["state"], "first_run_defaults");
    assert_eq!(first["writable"], true);
    assert!(!p.0.join("settings.json").exists());
    let mut body = default_settings();
    body["power"]["keepAwakeDuringActiveTasks"] = json!(true);
    let saved = store
        .put(&body, first["revision"].as_str(), &NoRuntimeEvidence)
        .unwrap();
    assert_eq!(saved["ok"], true);
    assert_eq!(
        fs::read_to_string(p.0.join("settings.json")).unwrap(),
        format!("{}\n", export_settings(&body))
    );
    let refused = store
        .put(
            &default_settings(),
            first["revision"].as_str(),
            &NoRuntimeEvidence,
        )
        .unwrap();
    assert_eq!(refused["error"], "settings_revision_conflict");
    assert_eq!(refused["statusCode"], 409);
    assert_eq!(
        store.get(&NoRuntimeEvidence).unwrap()["settings"]["power"]["keepAwakeDuringActiveTasks"],
        true
    );
}
/// Audit 23 Nov 2026: test mode names the profile AND its settings.json, and a
/// fresh test profile could not save a single setting. The profile's own file is
/// a first run however it is named; another explicit path stays refused below.
#[test]
fn a_profile_that_also_names_its_own_settings_file_saves_on_first_run() {
    let p = Profile::new();
    let mut environment = SettingsEnvironment::user_data(&p.0);
    environment.values.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        p.0.join("settings.json").to_string_lossy().into_owned(),
    );
    let store = SettingsStore::new(environment);
    let first = store.get(&NoRuntimeEvidence).unwrap();
    assert_eq!(first["settingsAuthority"]["state"], "first_run_defaults");
    assert_eq!(first["writable"], true);
    assert_eq!(
        store.put(&default_settings(), None, &NoRuntimeEvidence).unwrap()["ok"],
        true
    );
    assert!(p.0.join("settings.json").is_file());

    let other = Profile::new();
    let mut elsewhere = SettingsEnvironment::user_data(&p.0);
    elsewhere.values.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        other.0.join("settings.json").to_string_lossy().into_owned(),
    );
    assert_eq!(
        SettingsStore::new(elsewhere).get(&NoRuntimeEvidence).unwrap()["settingsAuthority"]["state"],
        "unavailable"
    );
}
#[test]
fn explicit_missing_and_damaged_authority_refuse_put_and_restore_keeps_bytes() {
    let p = Profile::new();
    let explicit = SettingsStore::new(SettingsEnvironment::explicit(p.0.join("settings.json")));
    assert_eq!(
        explicit.get(&NoRuntimeEvidence).unwrap()["settingsAuthority"]["state"],
        "unavailable"
    );
    assert_eq!(
        explicit
            .put(&default_settings(), None, &NoRuntimeEvidence)
            .unwrap()["error"],
        "settings_unavailable"
    );
    let bytes = b"\xef\xbb\xbf{damaged settings\r\n";
    fs::write(p.0.join("settings.json"), bytes).unwrap();
    let store = p.store();
    let read = store.get(&NoRuntimeEvidence).unwrap();
    assert_eq!(read["loadState"], "invalid_file");
    assert_eq!(read["writable"], false);
    assert!(
        read["providerReadiness"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["status"] == "disabled" && p["connection"]["kind"] == "disabled")
    );
    // A save over a damaged file backs it up and succeeds on its own.
    let saved = store
        .put(&default_settings(), None, &NoRuntimeEvidence)
        .unwrap();
    assert_eq!(saved["ok"], true);
    let backups: Vec<_> = fs::read_dir(&p.0)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|f| f.to_string_lossy().contains("settings.json.corrupt-"))
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(fs::read(&backups[0]).unwrap(), bytes);
    assert_eq!(
        store
            .post(
                &json!({"action":"restore_damaged_file"}),
                &NoRuntimeEvidence
            )
            .unwrap()["error"],
        "settings_not_damaged"
    );
    assert_eq!(
        store
            .post(&json!({"action":"other"}), &NoRuntimeEvidence)
            .unwrap(),
        json!({"ok":false,"error":"invalid_codevalanche_desktop_settings_action"})
    );
}
#[test]
fn newer_settings_document_survives_the_older_authority() {
    let p = Profile::new();
    let path = p.0.join("settings.json");
    let bytes = b"\xef\xbb\xbf{\"schemaVersion\":\"2.0.0\",\"providers\":[],\"futurePolicy\":{\"enabled\":true}}\r\n";
    fs::write(&path, bytes).unwrap();

    let store = p.store();
    let read = store.get(&NoRuntimeEvidence).unwrap();
    assert_eq!(read["writable"], false);
    assert_eq!(fs::read(&path).unwrap(), bytes, "the read stays read-only");

    let put = store.put(&default_settings(), None, &NoRuntimeEvidence).unwrap();
    let after_save = fs::read(&path).unwrap();
    let active = serde_json::from_str::<serde_json::Value>(
        String::from_utf8_lossy(&after_save).trim_start_matches('\u{feff}'),
    ).unwrap();
    assert!(after_save == bytes, "save changed the active schema to {} (ok={})", active["schemaVersion"], put["ok"]);
    assert_eq!(put["error"], "settings_unavailable");

    let mutate = store.mutate(None, &NoRuntimeEvidence, |_| {
        panic!("an unsupported settings document must never reach the updater");
    }).unwrap();
    assert_eq!(mutate["error"], "settings_unavailable");
    assert_eq!(fs::read(&path).unwrap(), bytes);

    let restore = store.post(&json!({"action":"restore_damaged_file"}), &NoRuntimeEvidence).unwrap();
    assert_eq!(restore["error"], "settings_not_damaged");
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(read["loadState"], "read_failed");
    assert!(!fs::read_dir(&p.0).unwrap().any(|entry| {
        entry.unwrap().file_name().to_string_lossy().contains(".corrupt-")
    }), "no corrupt backup was created");
}

#[test]
fn racing_whole_document_writers_have_exactly_one_cas_winner() {
    let p = Profile::new();
    let store = Arc::new(p.store());
    let rev = store.get(&NoRuntimeEvidence).unwrap()["revision"]
        .as_str()
        .unwrap()
        .to_string();
    let gate = Arc::new(Barrier::new(3));
    let threads = (0..2)
        .map(|i| {
            let store = store.clone();
            let gate = gate.clone();
            let rev = rev.clone();
            std::thread::spawn(move || {
                let mut body = default_settings();
                body["profile"]["fullName"] = json!(format!("Writer {i}"));
                gate.wait();
                store.put(&body, Some(&rev), &NoRuntimeEvidence).unwrap()
            })
        })
        .collect::<Vec<_>>();
    gate.wait();
    let results = threads
        .into_iter()
        .map(|t| t.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(results.iter().filter(|r| r["ok"] == true).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| r["error"] == "settings_revision_conflict")
            .count(),
        1
    );
}

#[test]
fn failed_restore_keeps_original_and_backup_and_refuses_unreadable_file() {
    let p = Profile::new();
    fs::write(p.0.join("settings.json"), b"{original damaged\r\n").unwrap();
    fs::write(p.0.join(".tmp-private"), b"occupied").unwrap();
    assert!(
        p.store()
            .post(
                &json!({"action":"restore_damaged_file"}),
                &NoRuntimeEvidence
            )
            .is_err()
    );
    assert_eq!(
        fs::read(p.0.join("settings.json")).unwrap(),
        b"{original damaged\r\n"
    );
    let backups = fs::read_dir(&p.0)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
        .collect::<Vec<_>>();
    assert_eq!(backups.len(), 1);
    assert_eq!(
        fs::read(backups[0].path()).unwrap(),
        b"{original damaged\r\n"
    );
    fs::remove_file(p.0.join("settings.json")).unwrap();
    fs::create_dir(p.0.join("settings.json")).unwrap();
    let read = p.store().get(&NoRuntimeEvidence).unwrap();
    assert_eq!(read["loadState"], "read_failed");
    assert_eq!(read["writable"], false);
    assert_eq!(
        p.store()
            .post(
                &json!({"action":"restore_damaged_file"}),
                &NoRuntimeEvidence
            )
            .unwrap()["error"],
        "settings_not_damaged"
    );
}

#[test]
fn stale_directory_and_legacy_file_writer_locks_recover() {
    use std::time::{Duration, SystemTime};
    for legacy in [false, true] {
        let p = Profile::new();
        let lock = p.0.join("settings.json.write.lock");
        if legacy {
            fs::write(&lock, b"old lock").unwrap()
        } else {
            fs::create_dir(&lock).unwrap()
        }
        let mut options = fs::OpenOptions::new();
        options.write(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x02000000);
        }
        // A directory opens only for reading on Unix; its owner may still
        // set its times through that handle.
        #[cfg(not(windows))]
        if !legacy {
            options = fs::OpenOptions::new();
            options.read(true);
        }
        let f = options.open(&lock).unwrap();
        f.set_times(fs::FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(60)))
            .unwrap();
        drop(f);
        assert_eq!(
            p.store()
                .put(&default_settings(), None, &NoRuntimeEvidence)
                .unwrap()["ok"],
            true
        );
        assert!(!lock.exists());
    }
}

#[test]
fn field_mutations_read_current_file_and_installer_language_only_supplies_missing_choice() {
    let p = Profile::new();
    let resources = p.0.join("resources");
    fs::create_dir(&resources).unwrap();
    fs::write(resources.join("installer-language.txt"), "1048\r\n").unwrap();
    let mut environment = SettingsEnvironment::user_data(&p.0);
    environment.values.insert(
        "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(),
        resources.to_string_lossy().into_owned(),
    );
    let store = SettingsStore::new(environment);
    assert_eq!(
        store.get(&NoRuntimeEvidence).unwrap()["settings"]["localization"]["uiLocale"],
        "ro"
    );
    store
        .mutate(None, &NoRuntimeEvidence, |s| {
            let mut s = s.clone();
            s["localization"]["uiLocale"] = json!("de");
            s
        })
        .unwrap();
    let after = store
        .mutate(None, &NoRuntimeEvidence, |s| {
            let mut s = s.clone();
            s["power"]["keepAwakeDuringActiveTasks"] = json!(true);
            s
        })
        .unwrap();
    assert_eq!(after["settings"]["localization"]["uiLocale"], "de");
    assert_eq!(
        store.get(&NoRuntimeEvidence).unwrap()["settings"]["power"]["keepAwakeDuringActiveTasks"],
        true
    );
}

#[test]
fn platform_fallback_paths_keep_existing_profile_names_without_reading_real_home() {
    let p = Profile::new();
    let mut env = SettingsEnvironment {
        home: p.0.clone(),
        platform: "win32".into(),
        ..Default::default()
    };
    assert_eq!(
        env.settings_path().unwrap(),
        p.0.join(".creator-desktop/settings.json")
    );
    env.platform = "darwin".into();
    assert_eq!(
        env.settings_path().unwrap(),
        p.0.join("Library/Application Support/Codevalanche Desktop/settings.json")
    );
    env.values.insert(
        "LOCALAPPDATA".into(),
        p.0.join("local").to_string_lossy().into_owned(),
    );
    assert_eq!(
        env.settings_path().unwrap(),
        p.0.join("local/CodevalancheDesktop/settings.json")
    );
}

#[test]
fn cold_get_does_not_publish_unheld_runtime_and_warm_get_reprojects_held_inventory() {
    use codevalanche_settings_domain::{RuntimeProviderStatus, SettingsProjection};
    struct Evidence(bool);
    impl SettingsProjection for Evidence {
        fn runtime_statuses(&self) -> Vec<RuntimeProviderStatus> {
            vec![RuntimeProviderStatus {
                provider_id: "lmstudio".into(),
                status: "ready".into(),
                message: "ready".into(),
                auth_mode: None,
                capabilities: Some(json!({"textChat":true,"externalAgent":true})),
                connection: None,
            }]
        }
        fn peek_runtime_inventory(&self) -> Option<serde_json::Value> {
            self.0.then(||json!({"settings":{"stale":true},"providers":[{"providerId":"lmstudio","settings":{"effectiveEnabled":false},"runtime":{"providerId":"lmstudio","status":"ready","message":"ready"}}]}))
        }
    }
    let p = Profile::new();
    let cold = p.store().get(&Evidence(false)).unwrap();
    assert_eq!(cold["runtimeInventoryPending"], true);
    let lmstudio = cold["providerReadiness"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["providerId"] == "lmstudio")
        .unwrap();
    assert_eq!(lmstudio["status"], "unavailable");
    let warm = p.store().get(&Evidence(true)).unwrap();
    assert_eq!(warm["runtimeInventoryPending"], false);
    assert_eq!(
        warm["runtimeInventory"]["settings"]["state"],
        "missing_file"
    );
    assert_eq!(
        warm["runtimeInventory"]["providers"][0]["settings"]["effectiveEnabled"],
        true
    );
    assert_eq!(
        warm["runtimeInventory"]["providers"][0]["effectiveReadiness"]["status"],
        "ready"
    );
}

#[test]
fn model_authority_cache_is_retired_only_when_model_inputs_change() {
    use codevalanche_settings_domain::SettingsProjection;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Evidence(Mutex<Vec<String>>);
    impl SettingsProjection for Evidence {
        fn model_authority_changed(&self, _: &serde_json::Value, _: &serde_json::Value) {
            self.0.lock().unwrap().push("models".into())
        }
        fn runtime_provider_settings_changed(&self, _: &serde_json::Value, _: &serde_json::Value) {
            self.0.lock().unwrap().push("runtime".into())
        }
        fn computer_use_enabled_changed(&self, _: bool) {
            self.0.lock().unwrap().push("computer-use".into())
        }
    }
    let p = Profile::new();
    let evidence = Evidence::default();
    p.store().put(&default_settings(), None, &evidence).unwrap();
    assert!(evidence.0.lock().unwrap().is_empty());
    let mut body = default_settings();
    body["power"]["keepAwakeDuringActiveTasks"] = json!(true);
    p.store().put(&body, None, &evidence).unwrap();
    assert!(evidence.0.lock().unwrap().is_empty());
    body["defaultModelId"] = json!("lmstudio:selected");
    p.store().put(&body, None, &evidence).unwrap();
    assert_eq!(*evidence.0.lock().unwrap(), vec!["models"]);
    body["computerUse"]["enabled"] = json!(true);
    p.store().put(&body, None, &evidence).unwrap();
    assert_eq!(*evidence.0.lock().unwrap(), vec!["models", "computer-use"]);
}

#[cfg(windows)]
#[test]
fn persisted_settings_have_a_protected_private_dacl() {
    use std::process::Command;
    let p = Profile::new();
    p.store()
        .put(&default_settings(), None, &NoRuntimeEvidence)
        .unwrap();
    // Windows PowerShell 5.1 ships with every Windows; PowerShell 7 may be absent.
    let output = Command::new("powershell.exe")
        // Windows PowerShell must discover its own Security module under pwsh callers.
        .env_remove("PSModulePath")
        .env("CODEVALANCHE_TEST_SETTINGS_FILE", p.0.join("settings.json"))
        .args(["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; $a=Get-Acl -LiteralPath $env:CODEVALANCHE_TEST_SETTINGS_FILE; @{protected=$a.AreAccessRulesProtected;rules=@($a.Access|ForEach-Object{@{identity=$_.IdentityReference.Value;inherited=$_.IsInherited}})}|ConvertTo-Json -Compress"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let acl: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        acl["protected"],
        true,
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        acl["rules"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["inherited"] == false && !r["identity"].as_str().unwrap().contains("Users"))
    );
}

#[test]
fn quick_ask_shortcut_held_by_another_app_is_reported_while_saved_and_on() {
    let p = Profile::new();
    let store = p.store();
    let first = store.get(&NoRuntimeEvidence).unwrap();
    assert!(first.get("quickAskShortcutHeld").is_none());
    let shortcut = first["settings"]["quickAsk"]["shortcut"].as_str().unwrap().to_string();
    fs::write(
        p.0.join("quick-ask-shortcut-held.json"),
        json!({ "shortcut": shortcut }).to_string(),
    )
    .unwrap();
    assert_eq!(store.get(&NoRuntimeEvidence).unwrap()["quickAskShortcutHeld"], true);
    fs::write(
        p.0.join("quick-ask-shortcut-held.json"),
        json!({ "shortcut": "Ctrl+Shift+F9" }).to_string(),
    )
    .unwrap();
    assert!(store.get(&NoRuntimeEvidence).unwrap().get("quickAskShortcutHeld").is_none());
}

#[test]
fn first_run_git_defaults_match_the_native_workflow_and_preserve_explicit_choices() {
    let p = Profile::new();
    let store = p.store();
    let read = store.get(&NoRuntimeEvidence).unwrap();
    let git = &read["settings"]["git"];
    assert_eq!(git, &store.git_preferences_compat().unwrap());
    assert_eq!(git["createDraftPullRequests"], true);
    for key in ["forcePushWithLease", "watchAndFixPullRequests", "autoMergeWhenReady"] {
        assert_eq!(git[key], false);
    }
    let mut settings = read["settings"].clone();
    settings["git"]["createDraftPullRequests"] = json!(false);
    assert_eq!(store.put(&settings, None, &NoRuntimeEvidence).unwrap()["ok"], true);
    assert_eq!(p.store().git_preferences_compat().unwrap()["createDraftPullRequests"], false);
}

fn guest_settings_fixture(bytes: &[u8]) -> Profile {
    let dir = std::env::temp_dir().join(format!("guest-settings-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("settings.json"), bytes).unwrap();
    Profile(dir)
}

#[test]
fn guest_settings_oversized_file_is_unavailable_not_damaged() {
    let p = guest_settings_fixture(b"{");
    let path = p.0.join("settings.json");
    let length = 32 * 1024 * 1024 + 1;
    fs::OpenOptions::new().write(true).open(&path).unwrap().set_len(length).unwrap();
    let store = p.store();
    let read = store.get_api(&NoRuntimeEvidence).unwrap();
    assert_eq!(read["loadState"], "read_failed");
    assert_eq!(read["writable"], false);
    assert_eq!(store.put(&default_settings(), None, &NoRuntimeEvidence).unwrap()["error"], "settings_unavailable");
    let restore = store.post(&json!({"action":"restore_damaged_file"}), &NoRuntimeEvidence).unwrap();
    assert_eq!(restore["error"], "settings_not_damaged");
    assert_eq!(fs::metadata(path).unwrap().len(), length);
}

#[test]
#[cfg(windows)]
fn guest_settings_sharing_violation_never_offers_restore() {
    use std::os::windows::fs::OpenOptionsExt;
    let bytes = default_settings().to_string();
    let p = guest_settings_fixture(bytes.as_bytes());
    let path = p.0.join("settings.json");
    let locked = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
    let store = p.store();
    let read = store.get_api(&NoRuntimeEvidence).unwrap();
    assert_eq!(read["loadState"], "read_failed");
    assert_eq!(read["error"], "settings_file_read_failed");
    assert_eq!(read["writable"], false);
    assert_eq!(store.put(&default_settings(), None, &NoRuntimeEvidence).unwrap()["error"], "settings_unavailable");
    let restore = store.post(&json!({"action":"restore_damaged_file"}), &NoRuntimeEvidence).unwrap();
    assert_eq!(restore["error"], "settings_not_damaged");
    drop(locked);
    assert_eq!(store.get_api(&NoRuntimeEvidence).unwrap()["loadState"], "file");
    assert_eq!(fs::read_to_string(path).unwrap(), bytes);
}

#[test]
fn guest_settings_refused_save_does_not_restore_or_back_up() {
    let damaged = b"{broken";
    for stale in [true, false] {
        let p = guest_settings_fixture(damaged);
        let store = p.store();
        let body = if stale { default_settings() } else { json!({}) };
        let response = store.put(&body, stale.then_some("stale"), &NoRuntimeEvidence).unwrap();
        assert_eq!(response["ok"], false);
        assert_eq!(fs::read(p.0.join("settings.json")).unwrap(), damaged, "refused save changed the file");
        assert_eq!(response["loadState"], "invalid_file");
        assert_eq!(response["writable"], false);
        assert!(!fs::read_dir(&p.0).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().contains(".corrupt-")));
    }
}

#[test]
fn guest_settings_failed_commit_keeps_original_and_recovery_copy() {
    let damaged = b"{broken";
    let p = guest_settings_fixture(damaged);
    fs::write(p.0.join(".tmp-private"), b"occupied").unwrap();
    assert!(p.store().put(&default_settings(), None, &NoRuntimeEvidence).is_err());
    assert_eq!(fs::read(p.0.join("settings.json")).unwrap(), damaged);
    let backups: Vec<_> = fs::read_dir(&p.0).unwrap().map(|e| e.unwrap().path())
        .filter(|f| f.to_string_lossy().contains(".corrupt-")).collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(fs::read(&backups[0]).unwrap(), damaged);
}

#[test]
fn guest_settings_file_that_is_not_whole_json_names_itself_by_code() {
    let p = guest_settings_fixture(br#"{"schemaVersion":"1.0.0","providers":["#);
    let store = p.store();
    let read = store.get_api(&NoRuntimeEvidence).unwrap();
    assert_eq!(read["loadState"], "invalid_file");
    assert_eq!(read["loadError"], "settings_json_invalid");
    // A readable document whose content is refused is not a half-written one.
    let other = guest_settings_fixture(br#"{"schemaVersion":"1.0.0","providers":42}"#);
    assert_ne!(other.store().get_api(&NoRuntimeEvidence).unwrap()["loadError"], "settings_json_invalid");
}

#[test]
fn guest_settings_future_schema_is_read_only_even_with_unknown_fields() {
    for version in [json!("2.0.0"), json!(2)] {
        let bytes = json!({"schemaVersion":version,"providers":[],"defaultModelPreference":{"future":true}}).to_string();
        let p = guest_settings_fixture(bytes.as_bytes());
        let store = p.store();
        let read = store.get_api(&NoRuntimeEvidence).unwrap();
        let restore = store.post(&json!({"action":"restore_damaged_file"}), &NoRuntimeEvidence).unwrap();
        let put = store.put(&default_settings(), None, &NoRuntimeEvidence).unwrap();
        assert_eq!(read["loadState"], "read_failed");
        assert_eq!(read["error"], "settings_schema_unsupported");
        assert_eq!(read["writable"], false);
        assert_eq!(restore["error"], "settings_not_damaged");
        assert_eq!(put["error"], "settings_unavailable");
        assert_eq!(put["loadError"], "settings_schema_unsupported");
        assert_eq!(fs::read_to_string(p.0.join("settings.json")).unwrap(), bytes);
    }
}

#[test]
fn guest_settings_recovery_requires_a_whole_valid_save_or_explicit_restore() {
    for restore in [true, false] {
        let p = guest_settings_fixture(b"{broken");
        let store = p.store();
        let before = store.get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(before["loadState"], "invalid_file");
        let scoped = store.mutate(None, &NoRuntimeEvidence, |s| s.clone()).unwrap();
        assert_eq!(scoped["ok"], false);
        assert_eq!(fs::read(p.0.join("settings.json")).unwrap(), b"{broken");
        let result = if restore {
            store.post(&json!({"action":"restore_damaged_file"}), &NoRuntimeEvidence).unwrap()
        } else {
            let mut next = before["settings"].clone();
            next["power"]["keepAwakeDuringActiveTasks"] = json!(true);
            store.put(&next, before["revision"].as_str(), &NoRuntimeEvidence).unwrap()
        };
        assert_eq!(result["ok"], true);
        let after = store.get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(after["loadState"], "file");
        if !restore { assert_eq!(after["settings"]["power"]["keepAwakeDuringActiveTasks"], true); }
        let backups: Vec<_> = fs::read_dir(&p.0).unwrap().map(|e| e.unwrap().path())
            .filter(|f| f.to_string_lossy().contains(".corrupt-")).collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(fs::read(&backups[0]).unwrap(), b"{broken");
    }
}

/// Saving one unrelated setting over a damaged file writes the whole document.
/// The websites choice in it was never the person's, so it must not be Allow.
#[test]
fn saving_another_setting_over_a_damaged_file_never_writes_allow_for_websites() {
    let save_other = |p: &Profile| {
        let store = p.store();
        let before = store.get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(before["loadState"], "invalid_file");
        let mut next = before["settings"].clone();
        next["power"]["keepAwakeDuringActiveTasks"] = json!(true);
        let saved = store.put(&next, before["revision"].as_str(), &NoRuntimeEvidence).unwrap();
        assert_eq!(saved["ok"], true);
        let disk = fs::read_to_string(p.0.join("settings.json")).unwrap();
        serde_json::from_str::<serde_json::Value>(&disk).unwrap()["browser"].clone()
    };
    for damaged in [&b"{broken"[..], b"", b"[]"] {
        let p = guest_settings_fixture(damaged);
        assert_eq!(save_other(&p)["openWebsites"], "ask");
    }
    let p = guest_settings_fixture(b"{}");
    let mut chosen = default_settings();
    chosen["browser"]["openWebsites"] = json!("block");
    chosen["browser"]["siteOverrides"] =
        json!([{"origin":"https://a.example","openWebsites":"block","downloads":"inherit"}]);
    fs::write(p.0.join("settings.json"), chosen.to_string()).unwrap();
    assert_eq!(p.store().get_api(&NoRuntimeEvidence).unwrap()["loadState"], "file");
    fs::write(p.0.join("settings.json"), b"{broken").unwrap();
    let kept = save_other(&p);
    assert_eq!(kept["openWebsites"], "block");
    assert_eq!(kept["siteOverrides"], chosen["browser"]["siteOverrides"]);
}

/// A saved value that is none of the three is read, and saved again, as Ask.
#[test]
fn an_unknown_websites_choice_is_read_and_saved_as_ask() {
    for (choice, expected) in [
        (None, "allow"),
        (Some(json!("allow")), "allow"),
        (Some(json!("block")), "block"),
        (Some(json!("BLOCK")), "ask"),
        (Some(json!(null)), "ask"),
        (Some(json!(true)), "ask"),
    ] {
        let mut document = default_settings();
        match choice {
            Some(value) => document["browser"]["openWebsites"] = value,
            None => _ = document["browser"].as_object_mut().unwrap().remove("openWebsites"),
        }
        let p = guest_settings_fixture(document.to_string().as_bytes());
        let read = p.store().get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(read["loadState"], "file");
        assert_eq!(read["settings"]["browser"]["openWebsites"], expected);
    }
}

/// The file is damaged right after a save, before anything reads it again: the
/// choice just saved is kept, not the one read before the save.
#[test]
fn a_websites_choice_just_saved_is_kept_when_the_file_is_damaged_before_the_next_read() {
    let block = |settings: &serde_json::Value| {
        let mut next = settings.clone();
        next["browser"]["openWebsites"] = json!("block");
        next
    };
    let saves: [(&str, &dyn Fn(&SettingsStore)); 3] = [
        ("whole save", &|store| {
            let current = store.get_api(&NoRuntimeEvidence).unwrap();
            let saved = store.put(&block(&current["settings"]), None, &NoRuntimeEvidence).unwrap();
            assert_eq!(saved["ok"], true);
        }),
        ("one-field save", &|store| {
            let saved = store.mutate(None, &NoRuntimeEvidence, |current| block(current)).unwrap();
            assert_eq!(saved["ok"], true);
        }),
        ("browser-only save", &|store| {
            store
                .update_browser_preferences(None, |browser| {
                    let mut next = browser.clone();
                    next["openWebsites"] = LosslessValue::from(json!("block"));
                    next
                })
                .unwrap();
        }),
    ];
    for (name, save) in saves {
        let mut asking = default_settings();
        asking["browser"]["openWebsites"] = json!("ask");
        let p = guest_settings_fixture(asking.to_string().as_bytes());
        let store = p.store();
        let read = store.get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(read["settings"]["browser"]["openWebsites"], "ask", "{name}");
        save(&store);
        fs::write(p.0.join("settings.json"), b"{broken").unwrap();
        let damaged = store.get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(damaged["loadState"], "invalid_file", "{name}");
        assert_eq!(damaged["settings"]["browser"]["openWebsites"], "block", "{name}");
    }
}

//! What the process remembers of the person's websites choice, seen from
//! outside: each test has its own folder, so none depends on another's memory.
use codevalanche_settings_domain::{
    LosslessValue, NoRuntimeEvidence, SettingsEnvironment, SettingsReadError, SettingsStore,
    default_settings, parse_settings,
};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

const SITE: &str = "https://a.example";

struct Profile(PathBuf);
impl Profile {
    fn new() -> Self {
        let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/.tmp")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&folder).unwrap();
        Self(folder)
    }
    fn file(&self) -> PathBuf {
        self.0.join("settings.json")
    }
    /// A new object each time, as the app makes one per request.
    fn store(&self) -> SettingsStore {
        SettingsStore::new(SettingsEnvironment::user_data(&self.0))
    }
    /// The same file named by its path, as the consent card's save names it.
    fn store_by_path(&self) -> SettingsStore {
        SettingsStore::new(SettingsEnvironment::explicit(self.file()))
    }
    fn write(&self, mode: &str) {
        let mut document = default_settings();
        document["browser"]["openWebsites"] = json!(mode);
        fs::write(self.file(), document.to_string()).unwrap();
    }
    fn damage(&self) {
        fs::write(self.file(), b"{broken").unwrap();
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// The browser preferences an agent's website check gets: the file is read
/// now, and the store answers for it when that fails.
fn preferences(store: &SettingsStore) -> Value {
    let read = store.browser_policy_document().and_then(|text| {
        serde_json::from_str::<Value>(&text)
            .map(|document| document["browser"].clone())
            .map_err(|_| SettingsReadError::Corrupt)
    });
    let browser = store.website_choice(read);
    if browser.is_null() {
        // No answer reads as a profile that never chose.
        return default_settings()["browser"].clone();
    }
    let document = json!({"schemaVersion":"1.0.0","providers":[],"browser":browser});
    parse_settings(&document.to_string()).unwrap().settings["browser"].clone()
}
/// Settings leave the list out when no site has a choice of its own.
fn site_list(browser: &Value) -> Value {
    browser.get("siteOverrides").cloned().unwrap_or(json!([]))
}
fn mode(store: &SettingsStore) -> String {
    preferences(store)["openWebsites"]
        .as_str()
        .unwrap()
        .to_owned()
}
fn choose(store: &SettingsStore, mode: &str) {
    let saved = store
        .mutate(None, &NoRuntimeEvidence, |current| {
            let mut next = current.clone();
            next["browser"]["openWebsites"] = json!(mode);
            next
        })
        .unwrap();
    assert_eq!(saved["ok"], true, "{saved}");
}

#[test]
fn two_profiles_in_one_process_never_see_each_others_websites_choice() {
    let (blocking, asking, unread) = (Profile::new(), Profile::new(), Profile::new());
    let mut document = default_settings();
    document["browser"]["openWebsites"] = json!("block");
    document["browser"]["siteOverrides"] =
        json!([{"origin":SITE,"openWebsites":"block","downloads":"inherit"}]);
    fs::write(blocking.file(), document.to_string()).unwrap();
    asking.write("ask");
    let (first, second) = (blocking.store(), asking.store());
    // Read in turns, so the last file read is never the only one remembered.
    for _ in 0..2 {
        assert_eq!(mode(&first), "block");
        assert_eq!(mode(&second), "ask");
    }
    for profile in [&blocking, &asking, &unread] {
        profile.damage();
    }

    for store in [first, blocking.store()] {
        let kept = preferences(&store);
        assert_eq!(kept["openWebsites"], "block");
        assert_eq!(site_list(&kept), document["browser"]["siteOverrides"]);
    }
    for store in [second, asking.store(), unread.store()] {
        let kept = preferences(&store);
        assert_eq!(kept["openWebsites"], "ask");
        assert_eq!(site_list(&kept), json!([]));
    }

    // A later choice in one of them stays there too.
    asking.write("ask");
    choose(&asking.store(), "block");
    blocking.write("block");
    choose(&blocking.store(), "ask");
    asking.damage();
    blocking.damage();
    assert_eq!(mode(&asking.store()), "block");
    assert_eq!(mode(&blocking.store()), "ask");
}

#[test]
fn a_reader_made_before_the_websites_choice_changed_answers_with_the_new_one() {
    for (before, after) in [("ask", "block"), ("block", "ask"), ("allow", "block")] {
        let profile = Profile::new();
        profile.write(before);
        let (used, unused) = (profile.store(), profile.store());
        assert_eq!(mode(&used), before);

        choose(&profile.store(), after);
        profile.damage();
        assert_eq!(
            mode(&used),
            after,
            "{before} then {after}, reader used before"
        );
        assert_eq!(
            mode(&unused),
            after,
            "{before} then {after}, reader not used before"
        );
    }
}

#[test]
fn a_websites_choice_one_store_saved_or_read_is_the_one_another_store_answers_with() {
    let ways: [(&str, &dyn Fn(&Profile)); 4] = [
        ("whole save", &|profile| {
            let store = profile.store();
            let current = store.get_api(&NoRuntimeEvidence).unwrap();
            let mut next = current["settings"].clone();
            next["browser"]["openWebsites"] = json!("block");
            let saved = store.put(&next, None, &NoRuntimeEvidence).unwrap();
            assert_eq!(saved["ok"], true, "{saved}");
        }),
        ("one-field save", &|profile| {
            choose(&profile.store(), "block")
        }),
        ("browser-only save by path", &|profile| {
            profile
                .store_by_path()
                .update_browser_preferences(None, |browser| {
                    let mut next = browser.clone();
                    next["openWebsites"] = LosslessValue::from(json!("block"));
                    next
                })
                .unwrap();
        }),
        ("read only", &|profile| {
            profile.write("block");
            assert!(profile.store().read_strict().is_ok());
        }),
    ];
    for (name, learn) in ways {
        let profile = Profile::new();
        profile.write("ask");
        learn(&profile);
        profile.damage();

        // None of these stores ever saw the file while it could be read.
        assert_eq!(mode(&profile.store()), "block", "{name}: website check");
        assert_eq!(
            mode(&profile.store_by_path()),
            "block",
            "{name}: website check by path"
        );
        let shown = profile.store().get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(shown["loadState"], "invalid_file", "{name}");
        assert_eq!(
            shown["settings"]["browser"]["openWebsites"], "block",
            "{name}: Settings"
        );

        // Saving something else over the damage writes the same choice back.
        let mut next = shown["settings"].clone();
        next["power"]["keepAwakeDuringActiveTasks"] = json!(true);
        let saved = profile
            .store()
            .put(&next, None, &NoRuntimeEvidence)
            .unwrap();
        assert_eq!(saved["ok"], true, "{name}: {saved}");
        let disk: Value = serde_json::from_slice(&fs::read(profile.file()).unwrap()).unwrap();
        assert_eq!(disk["browser"]["openWebsites"], "block", "{name}: on disk");
    }
}

fn site(mode: &str) -> Value {
    json!([{"origin":SITE,"openWebsites":mode,"downloads":"inherit"}])
}
fn lose(profile: &Profile) {
    fs::remove_file(profile.file()).unwrap();
}
fn on_disk(profile: &Profile) -> Value {
    serde_json::from_slice(&fs::read(profile.file()).unwrap()).unwrap()
}

#[test]
fn a_block_or_ask_read_earlier_still_holds_when_the_settings_file_is_missing() {
    let none = json!([]);
    for (chosen, sites, expected) in [
        ("block", none.clone(), "block"),
        ("ask", none.clone(), "ask"),
        ("allow", none.clone(), "allow"),
        ("allow", site("block"), "allow"),
        ("block", site("block"), "block"),
    ] {
        let name = format!("{chosen} {sites}");
        let profile = Profile::new();
        let mut document = default_settings();
        document["browser"]["openWebsites"] = json!(chosen);
        document["browser"]["siteOverrides"] = sites.clone();
        fs::write(profile.file(), document.to_string()).unwrap();
        let reader = profile.store();
        assert_eq!(mode(&reader), chosen, "{name}");
        lose(&profile);

        for store in [&reader, &profile.store(), &profile.store_by_path()] {
            let kept = preferences(store);
            assert_eq!(kept["openWebsites"], expected, "{name}");
            assert_eq!(site_list(&kept), sites, "{name}");
        }
        let shown = profile.store().get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(shown["loadState"], "missing_file", "{name}");
        assert_eq!(
            shown["settings"]["browser"]["openWebsites"], expected,
            "{name}"
        );
        assert_eq!(
            site_list(&shown["settings"]["browser"]), sites,
            "{name}"
        );

        // A damaged file afterwards still never answers Allow.
        profile.damage();
        let damaged = preferences(&profile.store());
        let expected = if chosen == "allow" { "ask" } else { chosen };
        assert_eq!(damaged["openWebsites"], expected, "{name}: damaged");
        assert_eq!(site_list(&damaged), sites, "{name}: damaged");
    }
}

#[test]
fn a_profile_that_never_chose_gets_the_defaults_when_the_file_is_missing() {
    let (profile, blocking) = (Profile::new(), Profile::new());
    blocking.write("block");
    assert_eq!(mode(&blocking.store()), "block");
    lose(&blocking);

    assert_eq!(mode(&profile.store()), "allow");
    let shown = profile.store().get_api(&NoRuntimeEvidence).unwrap();
    assert_eq!(shown["loadState"], "missing_file");
    assert_eq!(shown["settings"]["browser"], default_settings()["browser"]);
    assert_eq!(mode(&blocking.store()), "block");

    // Without a settings path there is nothing to remember.
    let nowhere = SettingsStore::new(SettingsEnvironment::default());
    for error in [SettingsReadError::Missing, SettingsReadError::Unavailable] {
        assert_eq!(nowhere.website_choice(Err(error)), Value::Null);
    }
}

#[test]
fn the_first_save_after_the_file_is_lost_writes_the_kept_websites_choice() {
    for whole in [true, false] {
        for (chosen, sites) in [
            ("block", json!([])),
            ("ask", json!([])),
            ("allow", site("block")),
        ] {
            let name = format!("whole {whole}, {chosen} {sites}");
            let profile = Profile::new();
            let mut document = default_settings();
            document["browser"]["openWebsites"] = json!(chosen);
            document["browser"]["siteOverrides"] = sites.clone();
            fs::write(profile.file(), document.to_string()).unwrap();
            assert_eq!(mode(&profile.store()), chosen);
            lose(&profile);

            let store = profile.store();
            let saved = if whole {
                let shown = store.get_api(&NoRuntimeEvidence).unwrap();
                let mut next = shown["settings"].clone();
                next["power"]["keepAwakeDuringActiveTasks"] = json!(true);
                store.put(&next, None, &NoRuntimeEvidence).unwrap()
            } else {
                store
                    .mutate(None, &NoRuntimeEvidence, |current| {
                        let mut next = current.clone();
                        next["power"]["keepAwakeDuringActiveTasks"] = json!(true);
                        next
                    })
                    .unwrap()
            };
            assert_eq!(saved["ok"], true, "{name}: {saved}");
            let disk = on_disk(&profile);
            assert_eq!(disk["power"]["keepAwakeDuringActiveTasks"], true, "{name}");
            assert_eq!(disk["browser"]["openWebsites"], chosen, "{name}");
            assert_eq!(site_list(&disk["browser"]), sites, "{name}");
        }
    }
}

#[test]
fn choosing_allow_or_restoring_a_damaged_file_ends_the_kept_websites_choice() {
    let restore = |profile: &Profile| {
        profile.damage();
        let restored = profile
            .store()
            .post(
                &json!({"action":"restore_damaged_file"}),
                &NoRuntimeEvidence,
            )
            .unwrap();
        assert!(restored["backupFileName"].is_string(), "{restored}");
    };
    let ways: [(&str, &dyn Fn(&Profile)); 3] = [
        ("Allow while the file is there", &|profile| {
            choose(&profile.store(), "allow")
        }),
        ("Allow after the file was lost", &|profile| {
            lose(profile);
            choose(&profile.store(), "allow");
        }),
        ("damaged file restored", &restore),
    ];
    for (name, end) in ways {
        let profile = Profile::new();
        profile.write("block");
        assert_eq!(mode(&profile.store()), "block");
        end(&profile);
        assert_eq!(
            on_disk(&profile)["browser"]["openWebsites"],
            "allow",
            "{name}"
        );
        lose(&profile);
        assert_eq!(mode(&profile.store()), "allow", "{name}");
        let shown = profile.store().get_api(&NoRuntimeEvidence).unwrap();
        assert_eq!(
            shown["settings"]["browser"]["openWebsites"], "allow",
            "{name}"
        );
    }
}

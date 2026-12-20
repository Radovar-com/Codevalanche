use super::*;
use crate::native_composition::fn7;
use codevalanche_desktop_domain_api::{settings, Domain};
use std::collections::{BTreeMap, HashMap};

struct Fixture {
    _temp: tempfile::TempDir,
    profile: std::path::PathBuf,
    values: BTreeMap<String, String>,
}
fn fixture(token: &str) -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let values = BTreeMap::from([
        (fn7::FLAG.to_owned(), "1".to_owned()),
        ("CODEVALANCHE_DESKTOP_CURRENT_VERSION".to_owned(), "1.2.3".to_owned()),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".to_owned(), token.to_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
        ("HOME".to_owned(), temp.path().join("home").to_string_lossy().into_owned()),
    ]);
    Fixture { _temp: temp, profile, values }
}
fn refs(values: &BTreeMap<String, String>) -> HashMap<&str, &str> {
    values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect()
}

#[test]
fn statuses_are_the_peeked_inventory_runtime_rows() {
    assert!(runtime_statuses(None).is_empty());
    let ready = serde_json::to_value(RuntimeProviderStatus {
        provider_id: "codex".into(),
        status: "ready".into(),
        message: String::new(),
        auth_mode: None,
        capabilities: None,
        connection: None,
    })
    .unwrap();
    let inventory = json!({"providers":[
        {"providerId":"codex","runtime":ready},
        {"providerId":"openai","runtime":null},
        {"providerId":"lmstudio"},
    ]});
    let statuses = runtime_statuses(Some(&inventory));
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0].provider_id, "codex");
    assert_eq!(statuses[0].status, "ready");
}

#[test]
fn settings_binds_with_fn2_alone() {
    let fixture = fixture("fn7-owners-binding");
    let mut values = fixture.values.clone();
    // FN-2 off: Node keeps both.
    assert!(fn7::runtime_owners(&refs(&values)).is_none());
    let built = crate::fn7_host::build_with_collaborators(&refs(&values), fn7::collaborators(None, None)).unwrap();
    assert!(!built.bound_domains.contains(&Domain::Settings));
    values.insert(crate::native_route_extensions::ai_connections::FLAG.into(), "1".into());
    let owners = fn7::runtime_owners(&refs(&values)).expect("FN-2 owner");
    let built =
        crate::fn7_host::build_with_collaborators(&refs(&values), fn7::collaborators(None, Some(owners.clone())))
            .unwrap();
    assert!(built.bound_domains.contains(&Domain::Settings));
    let handler = crate::native_route_fn7::NativeFn7::new(built.router, "fn7-owners-binding".into(), String::new());
    use crate::proxy::http_ingress::extensions::ExtensionHandler;
    assert!(handler.matches("/api/codevalanche-desktop/settings"));
    assert!(!handler.matches("/api/codevalanche-desktop/diagnostics/report"));
    drop(handler);
}

#[test]
fn a_cold_owner_presents_no_evidence_and_a_preference_write_lands() {
    let fixture = fixture("fn7-owners-settings");
    let mut values = fixture.values.clone();
    values.insert(crate::native_route_extensions::ai_connections::FLAG.into(), "1".into());
    let owners = fn7::runtime_owners(&refs(&values)).unwrap();
    let projection = ConnectionsSettings::new(owners.connections);
    // Nothing observed yet: no inventory, no statuses, no catalog options.
    assert!(projection.peek_runtime_inventory().is_none());
    assert!(projection.runtime_statuses().is_empty());
    assert!(projection.model_options("codex").is_none());
    let store = settings::SettingsStore::new(settings::SettingsEnvironment::user_data(&fixture.profile));
    let first = store.get_api(&projection).unwrap();
    assert_eq!(first["settingsAuthority"]["state"], "first_run_defaults");
    let mut body = first["settings"].clone();
    body["power"]["keepAwakeDuringActiveTasks"] = json!(true);
    let saved = store.put(&body, first["revision"].as_str(), &projection).unwrap();
    assert_eq!(saved["ok"], true);
    assert!(fixture.profile.join("settings.json").is_file());
    assert_eq!(store.get_api(&projection).unwrap()["settings"]["power"]["keepAwakeDuringActiveTasks"], true);
}

//! The Storage route: the disk-only answer, the minute it keeps a measurement,
//! `refresh=1`, and the switch it is built under.
use super::*;

fn body(response: &ExtensionResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

#[test]
fn the_disk_scope_answers_only_the_drive() {
    let profile = tempfile::tempdir().unwrap();
    let route = StorageRoute::new(profile.path().to_owned(), None);
    let value = body(&route.get(Some("scope=disk"), 1));
    assert_eq!(value["ok"], true);
    assert!(value["disk"]["freeBytes"].as_u64().is_some());
    assert!(value.get("categories").is_none());
}

#[test]
fn a_measurement_is_kept_for_a_minute_and_refresh_measures_again() {
    let profile = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(profile.path().join("logs")).unwrap();
    std::fs::write(profile.path().join("logs/a.log"), [1u8; 10]).unwrap();
    let route = StorageRoute::new(profile.path().to_owned(), None);
    let first = body(&route.get(None, 1));
    assert_eq!(first["totalBytes"], 10);
    std::fs::write(profile.path().join("logs/b.log"), [1u8; 5]).unwrap();
    let cached = body(&route.get(None, 2));
    assert_eq!(cached["totalBytes"], 10);
    assert_eq!(cached["checkedAtMs"], 1);
    let fresh = body(&route.get(Some("refresh=1"), 3));
    assert_eq!(fresh["totalBytes"], 15);
    assert_eq!(fresh["checkedAtMs"], 3);
}

#[test]
fn the_route_is_built_only_under_its_switch_with_an_absolute_profile() {
    let profile = tempfile::tempdir().unwrap();
    let dir = profile.path().to_string_lossy().into_owned();
    let mut environment = HashMap::new();
    environment.insert(USER_DATA_DIR, dir.as_str());
    assert!(build(&environment).is_none());
    environment.insert(FLAG, "1");
    assert!(build(&environment).is_some());
    environment.insert(USER_DATA_DIR, "relative/profile");
    assert!(build(&environment).is_none());
}

#[test]
fn only_get_on_its_own_path() {
    let route = StorageRoute::new(PathBuf::from("/"), None);
    assert!(route.matches(PATH));
    assert!(!route.matches("/api/codevalanche-desktop/storage/x"));
    assert_eq!(route.methods(), &[("GET", "desktop.settings_read")]);
}

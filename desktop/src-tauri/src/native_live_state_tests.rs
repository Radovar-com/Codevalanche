use super::*;
use crate::proxy::http_ingress::{
    domains::{self, DomainConfig},
    routes::{NativeRoute, RouteMatch},
    session::{AdmittedSession, SessionSource},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    collections::HashMap,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// Node's own answers (scripts/fn8/generate-live-state-vectors.mts).
const VECTORS: &str = include_str!("../../../tests/fixtures/fn8/live-state-vectors.json");
/// Node's route answers for given live values (scripts/astra131/generate-domain-vectors.mts).
const DOMAIN_VECTORS: &str = include_str!("../../../tests/fixtures/astra131/domain-vectors.json");

/// The generator names the host by platform (`HOST` in the script): the
/// vectors were recorded on POSIX, so Windows reads them with its `.exe`.
fn host_name(text: &str) -> String {
    if cfg!(windows) {
        text.replace("codevalanche-native-host", "codevalanche-native-host.exe")
    } else {
        text.to_owned()
    }
}

fn substitute(value: &Value, root: &str) -> Value {
    match value {
        Value::String(text) => Value::String(host_name(&text.replace("<ROOT>", root))),
        Value::Array(items) => Value::Array(items.iter().map(|item| substitute(item, root)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), substitute(item, root))).collect()),
        other => other.clone(),
    }
}

/// What the same Node code answers on Windows for a profile recorded on
/// POSIX: `process.cwd()`, `path.join` and `path.resolve` spell the path with
/// `\`, while values copied from the environment (the trimmed host override,
/// `userDataDir`) keep the spelling they were given.
fn as_node_on_windows(profile: &mut Value, host_override: Option<&str>) {
    if !cfg!(windows) {
        return;
    }
    let mut native = |pointer: &str, keep: Option<&str>| {
        if let Some(value) = profile.pointer_mut(pointer) {
            if let Some(text) = value.as_str().filter(|text| Some(*text) != keep) {
                *value = Value::String(text.replace('/', "\\"));
            }
        }
    };
    native("/releaseHistory/cwd", None);
    native("/usage/ledgerRootPath", None);
    native("/kernelHostPath", host_override);
}

/// The environment and working directory of one vector, built under `root`.
fn case(vector: &Value, locale: &Value, root: &Path) -> Sources {
    let root_text = root.to_str().unwrap();
    for file in vector["files"].as_array().unwrap() {
        let path = root.join(host_name(file.as_str().unwrap()));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"").unwrap();
    }
    // Node's working directory came from `path.join`: one segment at a time.
    let cwd = vector["cwd"].as_str().unwrap().split('/').fold(root.to_path_buf(), |path, part| path.join(part));
    std::fs::create_dir_all(&cwd).unwrap();
    let mut env: BTreeMap<String, String> = vector["env"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(key, value)| (key.clone(), host_name(&value.as_str().unwrap().replace("<ROOT>", root_text))))
        .collect();
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Some(value) = locale[key].as_str() {
            env.insert(key.into(), value.into());
        }
    }
    // The vectors were generated in a process whose system zone is UTC.
    Sources::new(env, cwd).with_zone(Some("UTC"))
}

#[test]
fn the_default_collator_follows_icu_on_posix() {
    let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<BTreeMap<_, _>>();
    if cfg!(windows) {
        // The user's locale, whatever the environment says.
        let locale = default_collation_locale(&env(&[("LANG", "de_AT.UTF-8")]));
        assert!(locale.is_none_or(|name| !name.contains('_') && !name.is_empty()));
        return;
    }
    // Node 24.18.1 answers (LANG=... node -e 'new Intl.Collator().resolvedOptions().locale').
    assert_eq!(default_collation_locale(&env(&[])).as_deref(), Some("en-US"));
    assert_eq!(default_collation_locale(&env(&[("LANG", "C")])).as_deref(), Some("en-US"));
    assert_eq!(default_collation_locale(&env(&[("LANG", "de_AT.UTF-8")])).as_deref(), Some("de-AT"));
    assert_eq!(default_collation_locale(&env(&[("LANG", "ro_RO.UTF-8")])).as_deref(), Some("ro-RO"));
    assert_eq!(default_collation_locale(&env(&[("LANG", "zh_TW.UTF-8")])).as_deref(), Some("zh-TW"));
    assert_eq!(default_collation_locale(&env(&[("LANG", "sr_RS@latin")])), None);
    assert_eq!(default_collation_locale(&env(&[("LANG", "fr_FR.UTF-8"), ("LC_ALL", "de_AT.UTF-8")])).as_deref(), Some("de-AT"));
    // A locale outside the subset publishes no collator: only a collation of
    // two or more values relays, as it would on Node's own profile.
    let sources = Sources::new(env(&[("LANG", "ro_RO.UTF-8")]), PathBuf::from("/"));
    assert_eq!(sources.collator(), Value::Null);
    let sources = Sources::new(env(&[("LANG", "de_AT.UTF-8")]), PathBuf::from("/"));
    assert!(icu_subset::collator_in_subset(&sources.collator()));
}

#[test]
fn a_profile_without_a_version_or_zone_relays_release_history_only() {
    let home = tempfile::tempdir().unwrap();
    let host = home.path().join("host");
    std::fs::write(&host, b"").unwrap();
    let env: BTreeMap<String, String> = [("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".to_owned(), host.to_str().unwrap().to_owned())].into();
    let profile = Sources::new(env, home.path().to_path_buf()).with_zone(None).icu_profile().unwrap();
    assert_eq!(profile["kernelHostPath"], host.to_str().unwrap());
    assert!(profile["releaseHistory"].get("currentVersion").is_none());
    assert!(profile["releaseHistory"].get("datePresentation").is_none());
    assert!(profile["usage"]["ledgerRootPath"].is_string());
}

fn domain_vector(name: &str) -> Value {
    let fixture: Value = serde_json::from_str(DOMAIN_VECTORS).unwrap();
    fixture["vectors"].as_array().unwrap().iter().find(|vector| vector["name"] == name).unwrap().clone()
}

fn fixture_now() -> SystemTime {
    // 2026-10-27T12:34:56.789Z, the domain vectors' clock.
    let fixture: Value = serde_json::from_str(DOMAIN_VECTORS).unwrap();
    assert_eq!(fixture["now"], "2026-10-27T12:34:56.789Z");
    UNIX_EPOCH + Duration::from_millis(1_793_104_496_789)
}

/// The published values feed the built-in table, which answers what Node's
/// route handler answered for the same values.

#[test]
fn leases_keep_values_readable_and_a_node_generation_ends_the_shell_publisher() {
    let home = tempfile::tempdir().unwrap();
    let env: BTreeMap<String, String> = [("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), home.path().to_str().unwrap().to_owned())].into();
    let sources = Sources::new(env, home.path().to_path_buf());
    let register = Arc::new(LiveStateRegister::default());
    let start = Instant::now();
    let mut publisher = Publisher::open(&register, start);
    assert!(publisher.tick(&sources, start));
    // Past the first lease, renewed by later ticks.
    for step in 1..=30 {
        assert!(publisher.tick(&sources, start + TICK * step));
    }
    let later = start + TICK * 30;
    assert_eq!(register.read(LiveKey::PhoneCompanionRemoteDisabled, later).unwrap().value, json!(false));
    assert!(LEASE < TICK * 30);
    // Node's generation (a full payload) replaces the shell's.
    register.begin_generation_at("node-generation", later);
    assert!(!publisher.tick(&sources, later + TICK));
    // And a dropped register stops it.
    drop(register);
    assert!(!publisher.tick(&sources, later + TICK * 2));
}

#[test]
fn an_expired_engine_link_is_republished_once_on_wake_without_a_restart() {
    let home = tempfile::tempdir().unwrap();
    let env = [("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), home.path().to_str().unwrap().to_owned())].into();
    let sources = Sources::new(env, home.path().to_path_buf());
    let register = Arc::new(LiveStateRegister::default());
    let start = Instant::now();
    let mut publisher = Publisher::open(&register, start);
    let key = LiveKey::PhoneCompanionRemoteDisabled;
    assert!(publisher.tick(&sources, start));
    let first = register.read(key, start).unwrap().seq;
    let wake = start + Duration::from_secs(900);
    assert!(register.read(key, wake).is_none());
    assert!(publisher.tick(&sources, wake));
    let back = register.read(key, wake).expect("unchanged source was never republished after sleep");
    assert_eq!(back.seq, first + 1);
    assert_eq!(back.value, json!(false));
    assert!(publisher.tick(&sources, wake + TICK));
    assert_eq!(register.read(key, wake + TICK).unwrap().seq, back.seq);
    let boundary = wake + TICK + LEASE;
    assert!(publisher.tick(&sources, boundary));
    assert_eq!(register.read(key, boundary).unwrap().seq, back.seq + 1);
    register.begin_generation_at("replacement", boundary);
    assert!(!publisher.tick(&sources, boundary + LEASE));
    assert!(register.read(key, boundary + LEASE).is_none());
}

#[test]
fn a_payload_with_node_never_starts_the_shell_publisher() {
    let env = BTreeMap::new();
    assert!(!start_at_boot("http://127.0.0.1:1", &env, Path::new("/"), true));
}

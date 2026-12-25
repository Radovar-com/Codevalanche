//! The shell's phase-1 route adapters against Node's answers for the same
//! profile on disk: every vector is answered byte for byte, or relayed where
//! Node would answer 500. The route vectors and `storagePaths` are POSIX
//! paths and run on Unix; `storagePathsWin32` is Node's `path.win32` answer
//! and runs on Windows.
#![cfg(test)]
use crate::proxy::http_ingress::{
    domains::{self, DomainConfig},
    envelope::DomainResponse,
    live_state::{LiveKey, LiveStateRegister, HEARTBEAT, LEASE},
    routes::{NativeRoute, RouteMatch},
    session::{AdmittedSession, SessionSource},
    storage_paths,
};
use serde_json::{json, Value};
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const VECTORS: &str = include_str!("../../../../../../tests/fixtures/astra131/domain-vectors.json");
const GENERATION: &str = "astra131-domain-generation";
const PID: u32 = 4242;
const KERNEL_HOST_PATH: &str = "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH";

/// The kernel host every profile here names: an absolute path to a file that
/// exists, the only override Node's resolver takes as it is.
fn kernel_host() -> String {
    std::env::current_exe()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned()
}

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

#[cfg(unix)]
fn route_named(name: &str) -> NativeRoute {
    NativeRoute::ALL
        .into_iter()
        .find(|route| format!("{route:?}") == name)
        .unwrap_or_else(|| panic!("no native route {name}"))
}

fn matched(route: NativeRoute) -> RouteMatch {
    RouteMatch {
        route,
        legacy_prefix: None,
    }
}

fn with_root(value: &str, placeholder: &str, root: &Path) -> String {
    value.replace(placeholder, root.to_str().unwrap())
}

#[cfg(unix)]
fn materialize(root: &Path, placeholder: &str, files: &Value) {
    for file in files.as_array().unwrap() {
        let target = root.join(file["path"].as_str().unwrap());
        if file.get("directory").is_some() {
            fs::create_dir_all(&target).unwrap();
            continue;
        }
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        if let Some(link) = file["symlink"].as_str() {
            std::os::unix::fs::symlink(with_root(link, placeholder, root), &target).unwrap();
        } else if let Some(encoded) = file["base64"].as_str() {
            fs::write(&target, decode(encoded)).unwrap();
        } else {
            let mut content = Vec::new();
            for part in file["parts"].as_array().unwrap() {
                let text = part[0].as_str().unwrap().as_bytes();
                content.extend(text.repeat(part[1].as_u64().unwrap() as usize));
            }
            fs::write(&target, content).unwrap();
        }
    }
}

/// Standard base64 with padding, as `Buffer.toString("base64")` writes it.
#[cfg(unix)]
fn decode(encoded: &str) -> Vec<u8> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bytes = Vec::with_capacity(encoded.len() / 4 * 3);
    let (mut buffer, mut bits) = (0_u32, 0);
    for symbol in encoded.bytes().filter(|symbol| *symbol != b'=') {
        let index = ALPHABET.iter().position(|known| *known == symbol).unwrap();
        buffer = buffer << 6 | index as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((buffer >> bits) as u8);
        }
    }
    bytes
}

/// The canonical desktop profile around the adapter values a vector sets.
fn environment(vector_env: &Value, placeholder: &str, root: &Path) -> HashMap<String, String> {
    let mut environment: HashMap<String, String> = vector_env
        .as_object()
        .unwrap()
        .iter()
        .map(|(key, value)| {
            (
                key.clone(),
                with_root(value.as_str().unwrap(), placeholder, root),
            )
        })
        .collect();
    environment.insert("NODE_ENV".into(), "production".into());
    environment.insert(
        "CODEVALANCHE_IDENTITY_ADAPTER".into(),
        "desktop-cookie".into(),
    );
    environment.insert(KERNEL_HOST_PATH.into(), kernel_host());
    environment
}

fn config(environment: &HashMap<String, String>, standalone: Option<&Path>) -> DomainConfig {
    let borrowed: HashMap<&str, &str> = environment
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    DomainConfig::from_values(&borrowed, standalone)
}

/// Where every generation in this file starts, as the shell installed it.
fn started_at() -> Instant {
    static STARTED_AT: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    *STARTED_AT.get_or_init(Instant::now)
}

fn message(kind: &str, key: LiveKey, seq: u64, value: Option<Value>) -> Value {
    let mut message = json!({
        "kind": kind, "protocolVersion": 1, "generation": GENERATION, "pid": PID,
        "key": key.name(), "seq": seq,
    });
    if let Some(value) = value {
        message["value"] = value;
        // Node's send time on the generation's clock.
        message["sentAtMs"] = json!(started_at().elapsed().as_millis() as u64);
    }
    message
}

/// Fence then settle `key` at `seq`, as Node's publisher does.
fn publish(register: &LiveStateRegister, key: LiveKey, seq: u64, value: Value) {
    let (fence, settle) = (
        message("liveStateFence", key, seq, None),
        message("liveStateSettle", key, seq, Some(value)),
    );
    let now = Instant::now();
    assert_eq!(register.apply(&fence, now).0, 200);
    assert_eq!(register.apply(&settle, now).0, 200);
}

/// The register as Node's publisher leaves it for the values Node held.
fn published(live: &Value) -> LiveStateRegister {
    let register = LiveStateRegister::default();
    register.begin_generation_at(GENERATION, started_at());
    for (name, value) in live.as_object().unwrap() {
        let key = LiveKey::ALL
            .into_iter()
            .find(|key| key.name() == name)
            .unwrap();
        publish(&register, key, 1, value.clone());
    }
    register
}

fn session(vectors: &Value, name: &str) -> AdmittedSession {
    let claims = &vectors["sessions"][name];
    let offline = name == "offline-account";
    AdmittedSession {
        tenant_id: claims["tenantId"].as_str().unwrap().into(),
        user_id: claims["userId"].as_str().unwrap().into(),
        provider: if offline {
            "codevalanche-account"
        } else {
            "codevalanche-desktop"
        }
        .into(),
        source: if offline {
            SessionSource::CodevalancheAccountOffline
        } else {
            SessionSource::LocalDev
        },
        jti: "astra131-domain-jti".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}

fn local_owner() -> AdmittedSession {
    session(&vectors(), "local-owner")
}

#[cfg(unix)]
fn at(ms: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(ms)
}

#[cfg(unix)]
fn header_map(response: &DomainResponse) -> BTreeMap<String, String> {
    let mut headers = BTreeMap::new();
    for (name, value) in &response.headers {
        assert_eq!(
            name.to_ascii_lowercase(),
            *name,
            "header names are lower-case"
        );
        assert!(
            headers.insert(name.to_string(), value.clone()).is_none(),
            "{name} is written once"
        );
    }
    headers
}

#[cfg(unix)]
fn assert_same_answer(name: &str, node: &Value, answer: &DomainResponse) {
    assert_eq!(
        u64::from(answer.status),
        node["status"].as_u64().unwrap(),
        "{name}"
    );
    let expected: BTreeMap<String, String> = node["headers"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(key, value)| (key.clone(), value.as_str().unwrap().to_owned()))
        .collect();
    assert_eq!(header_map(answer), expected, "{name}");
    if let Some(encoded) = node["bodyBase64"].as_str() {
        assert!(decode(encoded) == answer.body, "{name}: body bytes differ");
    } else {
        assert_eq!(
            answer.body.len() as u64,
            node["bodyLength"].as_u64().unwrap(),
            "{name}"
        );
        let digest: String = Sha256::digest(&answer.body)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(digest, node["bodySha256"].as_str().unwrap(), "{name}");
    }
}

/// The same port on a Windows install: drive, UNC, verbatim and mixed
/// separators resolve as Node's `path.win32` does; a rooted or drive-relative
/// root, which Node resolves against its own per-drive state, relays.

fn canonical_environment(root: &Path) -> HashMap<String, String> {
    environment(
        &json!({
            "CODEVALANCHE_WORKSPACE_ROOT": "<root>/workspaces",
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR": "<root>/user-data",
        }),
        "<root>",
        root,
    )
}

#[test]
fn live_state_routes_relay_unless_node_is_the_current_settled_publisher() {
    let scratch = tempfile::tempdir().unwrap();
    let mut environment = canonical_environment(scratch.path());
    let now = SystemTime::now();
    let flags = matched(NativeRoute::FeatureFlags);
    let health = matched(NativeRoute::Health);
    let owner = local_owner();
    let cfg = config(&environment, Some(scratch.path()));
    // Dormant: no generation, as in demand mode before Node is woken.
    let register = LiveStateRegister::default();
    for route in [&flags, &health] {
        assert_eq!(
            domains::serve(route, Some(&owner), &cfg, &register, now).err(),
            Some("live_state_unsettled")
        );
    }
    // A live generation that has fenced but not settled.
    register.begin_generation_at(GENERATION, started_at());
    register.apply(
        &message(
            "liveStateFence",
            LiveKey::PhoneCompanionRemoteDisabled,
            1,
            None,
        ),
        Instant::now(),
    );
    assert_eq!(
        domains::serve(&flags, Some(&owner), &cfg, &register, now).err(),
        Some("live_state_unsettled")
    );
    assert_eq!(
        domains::serve(&health, None, &cfg, &register, now).err(),
        Some("live_state_unsettled")
    );
    register.apply(
        &message(
            "liveStateSettle",
            LiveKey::PhoneCompanionRemoteDisabled,
            1,
            Some(json!(false)),
        ),
        Instant::now(),
    );
    assert!(domains::serve(&flags, Some(&owner), &cfg, &register, now).is_ok());
    // Without a journal root the status comes from the environment; the settled
    // key only shows Node is up.
    let (answer, used) = domains::serve(&health, None, &cfg, &register, now).unwrap();
    assert!(String::from_utf8(answer.body)
        .unwrap()
        .contains("\"agentJournal\":\"not_configured\""));
    assert_eq!(used, vec![(LiveKey::PhoneCompanionRemoteDisabled, 1)]);
    // With a journal root, its own key must be settled.
    environment.insert(
        "CODEVALANCHE_AGENT_EVENT_LOG_ROOT".into(),
        "/var/journal".into(),
    );
    let cfg = config(&environment, Some(scratch.path()));
    assert_eq!(
        domains::serve(&health, None, &cfg, &register, now).err(),
        Some("live_state_unsettled")
    );
    publish(&register, LiveKey::JournalPreparation, 3, json!("ready"));
    let (answer, used) = domains::serve(&health, None, &cfg, &register, now).unwrap();
    assert!(String::from_utf8(answer.body)
        .unwrap()
        .contains("\"agentJournal\":\"ready\""));
    assert_eq!(used, vec![(LiveKey::JournalPreparation, 3)]);
    // The generation ends (Node exited or was retired): everything relays again.
    register.end_generation(GENERATION);
    assert_eq!(
        domains::serve(&health, None, &cfg, &register, now).err(),
        Some("live_state_unsettled")
    );
}

/// Node's publisher settled every key as a generation the shell installed
/// `age` ago began, and has sent nothing since.
fn silent_since(age: Duration, live: &[(LiveKey, Value)]) -> (LiveStateRegister, Instant) {
    let started = Instant::now().checked_sub(age).unwrap();
    let register = LiveStateRegister::default();
    register.begin_generation_at(GENERATION, started);
    for (key, value) in live {
        let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":GENERATION,"pid":PID,"key":key.name(),"seq":1});
        let settle = json!({"kind":"liveStateSettle","protocolVersion":1,"generation":GENERATION,"pid":PID,"key":key.name(),"seq":1,"value":value,"sentAtMs":0});
        assert_eq!(register.apply(&fence, Instant::now()).0, 200);
        assert_eq!(register.apply(&settle, Instant::now()).0, 200);
    }
    (register, started)
}

#[test]
fn health_relays_once_nodes_latest_send_is_older_than_its_bound_though_leased() {
    assert_eq!(domains::HEALTH_MAX_AGE, HEARTBEAT * 2);
    assert!(domains::HEALTH_MAX_AGE < LEASE);
    // Past the health bound, well inside the lease: a wedged Node.
    let age = domains::HEALTH_MAX_AGE + (LEASE - domains::HEALTH_MAX_AGE) / 2;
    let scratch = tempfile::tempdir().unwrap();
    let mut environment = canonical_environment(scratch.path());
    let (flags, health) = (
        matched(NativeRoute::FeatureFlags),
        matched(NativeRoute::Health),
    );
    let owner = local_owner();
    let now = SystemTime::now();
    let live = [
        (LiveKey::JournalPreparation, json!("ready")),
        (LiveKey::PhoneCompanionRemoteDisabled, json!(false)),
    ];
    for journal in [false, true] {
        if journal {
            environment.insert(
                "CODEVALANCHE_AGENT_EVENT_LOG_ROOT".into(),
                "/var/journal".into(),
            );
        }
        let cfg = config(&environment, Some(scratch.path()));
        let (register, started) = silent_since(age, &live);
        // The lease still holds: the kill switch is answered from it.
        assert!(register
            .read(LiveKey::PhoneCompanionRemoteDisabled, Instant::now())
            .is_some());
        assert!(domains::serve(&flags, Some(&owner), &cfg, &register, now).is_ok());
        assert_eq!(
            domains::serve(&health, None, &cfg, &register, now).err(),
            Some("live_state_unsettled"),
            "journal {journal}"
        );
        // A heartbeat sent now answers health natively again.
        let lease = json!({"kind":"liveStateLease","protocolVersion":1,"generation":GENERATION,"pid":PID,
            "seqs":{"journalPreparation":1,"phoneCompanionRemoteDisabled":1},
            "sentAtMs":started.elapsed().as_millis() as u64});
        assert_eq!(register.apply(&lease, Instant::now()).0, 200);
        let (answer, _) = domains::serve(&health, None, &cfg, &register, now).unwrap();
        let expected = if journal { "ready" } else { "not_configured" };
        assert!(String::from_utf8(answer.body)
            .unwrap()
            .contains(&format!("\"agentJournal\":\"{expected}\"")));
    }
}

#[test]
fn the_kernel_host_override_counts_only_as_an_existing_absolute_file() {
    let scratch = tempfile::tempdir().unwrap();
    let environment = canonical_environment(scratch.path());
    let now = SystemTime::now();
    let register = published(&json!({"phoneCompanionRemoteDisabled": false}));
    let owner = local_owner();
    let visual = matched(NativeRoute::VisualFrame);
    let host = scratch.path().join("kernel-host");
    fs::write(&host, b"").unwrap();
    let host_text = host.to_str().unwrap();
    let with_host = |value: &str| {
        let mut environment = environment.clone();
        environment.insert(KERNEL_HOST_PATH.into(), value.into());
        config(&environment, Some(scratch.path()))
    };
    // Trimmed as `String.prototype.trim` trims it.
    for value in [host_text.to_owned(), format!(" \t{host_text}\u{feff}\n")] {
        let cfg = with_host(&value);
        assert_eq!(cfg.routes, domains::PHASE_1, "{value:?}");
        assert!(domains::serve(&visual, Some(&owner), &cfg, &register, now).is_ok());
    }
    // Node resolves a relative override against its own working directory.
    for value in ["kernel-host", "./kernel-host", " "] {
        let cfg = with_host(value);
        assert!(cfg.routes.is_empty(), "{value:?}");
    }
    // Missing, Node looks elsewhere or answers itself; a directory fails it.
    let missing = scratch.path().join("missing");
    for value in [missing.as_path(), scratch.path()] {
        let cfg = with_host(value.to_str().unwrap());
        assert_eq!(cfg.routes, domains::PHASE_1);
        for route in domains::PHASE_1 {
            assert_eq!(
                domains::serve(&matched(route), Some(&owner), &cfg, &register, now).err(),
                Some("profile_non_canonical"),
                "{value:?} {route:?}"
            );
        }
    }
    // Node checks on every request; so does the shell.
    let cfg = with_host(host_text);
    fs::remove_file(&host).unwrap();
    assert_eq!(
        domains::serve(&visual, Some(&owner), &cfg, &register, now).err(),
        Some("profile_non_canonical")
    );
    fs::write(&host, b"").unwrap();
    assert!(domains::serve(&visual, Some(&owner), &cfg, &register, now).is_ok());
}

#[test]
fn another_spelling_of_a_key_the_adapters_read_is_left_to_node() {
    // Node reads these through `process.env`, which ignores case on Windows.
    let scratch = tempfile::tempdir().unwrap();
    let environment = canonical_environment(scratch.path());
    let now = SystemTime::now();
    let register = published(&json!({"phoneCompanionRemoteDisabled": false}));
    let owner = local_owner();
    assert_eq!(
        config(&environment, Some(scratch.path())).routes,
        domains::PHASE_1
    );
    for (key, value) in [
        ("node_env", "development"),
        ("Codevalanche_Service_Mode", "accounts"),
        ("codevalanche_desktop_api_backend", "node"),
        (
            "codevalanche_desktop_kernel_host_path",
            "/elsewhere/kernel-host",
        ),
        ("codevalanche_workspace_root", "/elsewhere/workspaces"),
        ("Codevalanche_Desktop_User_Data_Dir", "/elsewhere/user-data"),
        ("codevalanche_desktop_packaged_resources_path", "/elsewhere"),
        ("codevalanche_feature_phone_companion", "0"),
        ("codevalanche_agent_event_log_root", "/elsewhere/events"),
    ] {
        let mut environment = environment.clone();
        environment.insert(key.into(), value.into());
        let cfg = config(&environment, Some(scratch.path()));
        assert!(cfg.routes.is_empty(), "{key}");
        for route in domains::PHASE_1 {
            assert_eq!(
                domains::serve(&matched(route), Some(&owner), &cfg, &register, now).err(),
                Some("profile_non_canonical"),
                "{key} {route:?}"
            );
        }
    }
    let mut unrelated = environment.clone();
    unrelated.insert("codevalanche_unrelated_setting".into(), "1".into());
    assert_eq!(
        config(&unrelated, Some(scratch.path())).routes,
        domains::PHASE_1
    );
}

#[test]
fn profile_route_session_and_tenant_gates_relay() {
    let scratch = tempfile::tempdir().unwrap();
    let environment = canonical_environment(scratch.path());
    let now = SystemTime::now();
    let register = published(&json!({"phoneCompanionRemoteDisabled": false}));
    let owner = local_owner();
    let studio = matched(NativeRoute::StudioUiState);
    for (key, value) in [
        ("CODEVALANCHE_DESKTOP_API_BACKEND", Some("node")),
        ("CODEVALANCHE_DESKTOP_API_BACKEND", Some("other")),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", Some("")),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", None),
        ("CODEVALANCHE_SERVICE_MODE", Some("accounts")),
        ("NODE_ENV", Some("development")),
        ("NODE_ENV", None),
    ] {
        let mut environment = environment.clone();
        match value {
            Some(value) => environment.insert(key.into(), value.into()),
            None => environment.remove(key),
        };
        let cfg = config(&environment, Some(scratch.path()));
        assert!(cfg.routes.is_empty(), "{key}={value:?}");
        for route in domains::PHASE_1 {
            assert_eq!(
                domains::serve(&matched(route), Some(&owner), &cfg, &register, now).err(),
                Some("profile_non_canonical"),
                "{key}={value:?} {route:?}"
            );
        }
    }
    let mut rust_backend = environment.clone();
    rust_backend.insert("CODEVALANCHE_DESKTOP_API_BACKEND".into(), "rust".into());
    assert_eq!(config(&rust_backend, None).routes, domains::PHASE_1);

    let cfg = config(&environment, Some(scratch.path()));
    for route in [
        NativeRoute::AiUsage,
        NativeRoute::Profile,
        NativeRoute::ReleaseHistory,
        NativeRoute::Models,
    ] {
        assert_eq!(
            domains::serve(&matched(route), Some(&owner), &cfg, &register, now).err(),
            Some("route_unknown")
        );
    }
    for route in [
        NativeRoute::VisualFrame,
        NativeRoute::ThirdPartyNotices,
        NativeRoute::StudioUiState,
        NativeRoute::FeatureFlags,
    ] {
        assert_eq!(
            domains::serve(&matched(route), None, &cfg, &register, now).err(),
            Some("session_absent")
        );
    }
    // CV-004 and non-ASCII tenants are Node's to refuse or resolve.
    for tenant in ["con", "a:b", "..", "tenant.", "café"] {
        let session = AdmittedSession {
            tenant_id: tenant.into(),
            ..owner.clone()
        };
        assert_eq!(
            domains::serve(&studio, Some(&session), &cfg, &register, now).err(),
            Some("domain_error"),
            "{tenant}"
        );
    }
    // The sidecar always sets the workspace root; Next's default is not ported.
    let mut unset = environment.clone();
    unset.remove("CODEVALANCHE_WORKSPACE_ROOT");
    assert_eq!(
        domains::serve(
            &studio,
            Some(&owner),
            &config(&unset, Some(scratch.path())),
            &register,
            now
        )
        .err(),
        Some("domain_error")
    );
    // Notices need Next's working directory.
    assert_eq!(
        domains::serve(
            &matched(NativeRoute::ThirdPartyNotices),
            Some(&owner),
            &config(&environment, None),
            &register,
            now
        )
        .err(),
        Some("profile_non_canonical")
    );
    // A studio read never creates storage.
    let (answer, _) = domains::serve(&studio, Some(&owner), &cfg, &register, now).unwrap();
    assert_eq!(answer.status, 200);
    assert!(!scratch.path().join("workspaces").exists());
}

#[test]
fn feature_flags_answers_match_the_value_they_were_computed_under() {
    let scratch = tempfile::tempdir().unwrap();
    let cfg = config(&canonical_environment(scratch.path()), Some(scratch.path()));
    let register = Arc::new(LiveStateRegister::default());
    register.begin_generation_at(GENERATION, started_at());
    let values = Arc::new(Mutex::new(HashMap::from([(1_u64, false)])));
    publish(
        &register,
        LiveKey::PhoneCompanionRemoteDisabled,
        1,
        json!(false),
    );
    let stop = Arc::new(AtomicBool::new(false));
    let publisher = {
        let (register, values, stop) = (register.clone(), values.clone(), stop.clone());
        thread::spawn(move || {
            let mut seq = 1;
            while !stop.load(Ordering::Relaxed) && seq < 20_000 {
                seq += 1;
                let value = seq % 2 == 0;
                values.lock().unwrap().insert(seq, value);
                publish(
                    &register,
                    LiveKey::PhoneCompanionRemoteDisabled,
                    seq,
                    json!(value),
                );
            }
        })
    };
    let owner = local_owner();
    let flags = matched(NativeRoute::FeatureFlags);
    let (mut answered, mut relayed) = (0, 0);
    for _ in 0..2_000 {
        match domains::serve(&flags, Some(&owner), &cfg, &register, SystemTime::now()) {
            Ok((answer, used)) => {
                let body: Value = serde_json::from_slice(&answer.body).unwrap();
                let [(LiveKey::PhoneCompanionRemoteDisabled, seq)] = used[..] else {
                    panic!("{used:?}");
                };
                let value = values.lock().unwrap()[&seq];
                assert_eq!(
                    body["flags"]["phoneCompanion"]["remotelyDisabled"],
                    json!(value),
                    "seq {seq}"
                );
                answered += 1;
            }
            Err(reason) => {
                assert!(
                    reason == "live_state_unsettled" || reason == "state_changed",
                    "{reason}"
                );
                relayed += 1;
            }
        }
    }
    stop.store(true, Ordering::Relaxed);
    publisher.join().unwrap();
    assert!(answered > 0, "answered {answered}, relayed {relayed}");
}

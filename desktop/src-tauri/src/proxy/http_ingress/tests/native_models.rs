//! `/api/codevalanche/models` against Node's answers in
//! tests/fixtures/astra131/models-vectors.json (owner decision W9): the shell
//! sends the kernel host exactly the request Node sent, then answers Node's
//! bytes or relays; nothing may mismatch. Production admits no frame that
//! carries a diagnostic, and the catalogue gives every request without a
//! Gemini key one, so production relays every vector before it asks the
//! kernel. The harness hook that
//! admits only that one warning shows the rest of the answer is Node's. The
//! kernel-child replay runs the real kernel host
//! (CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH, else the release build) on Unix.
use crate::proxy::http_ingress::{
    kernel_client::{self, KernelConfig},
    live_state::{LiveKey, LiveStateRegister},
    models_native::{CREDENTIAL_KEYS, SECRET_STORE},
    routes::{NativeRoute, RouteMatch},
    session::{AdmittedSession, SessionSource},
};
use http::Uri;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
    time::{Instant, SystemTime},
};

/// A configured kernel host must be absolute on this platform; the file is never spawned.
const FAKE_KERNEL_HOST: &str = if cfg!(windows) {
    "C:/opt/codevalanche/kernel-host"
} else {
    "/opt/codevalanche/kernel-host"
};

const VECTORS: &str = include_str!("../../../../../../tests/fixtures/astra131/models-vectors.json");
const POLICY: &str = include_str!(
    "../../../../../../desktop/src-tauri/src/proxy/http_ingress/models_policy.generated.json"
);
const GENERATION: &str = "astra131-models-generation";
const PID: u32 = 4545;
const MODELS: RouteMatch = RouteMatch {
    route: NativeRoute::Models,
    legacy_prefix: None,
};

fn vectors() -> Vec<Value> {
    let fixture: Value = serde_json::from_str(VECTORS).unwrap();
    fixture["vectors"].as_array().unwrap().clone()
}

fn name(vector: &Value) -> &str {
    vector["name"].as_str().unwrap()
}

/// Whether Node's environment held a provider key, even an empty one.
fn has_key(vector: &Value) -> bool {
    CREDENTIAL_KEYS
        .iter()
        .any(|key| vector["env"].get(*key).is_some())
}

/// Node's first kernel request, with the shared policy in place.
fn node_input(vector: &Value) -> Value {
    let mut input = vector["kernel"][0]["input"].clone();
    assert_eq!(input["policy"], "<policy>", "{}", name(vector));
    input["policy"] = serde_json::from_str(POLICY).unwrap();
    input
}

/// The canonical sidecar environment with the vector's own values.
fn config(vector: &Value, user_data: &Path, kernel: &str) -> KernelConfig {
    let user_data = user_data.to_str().unwrap().to_owned();
    let mut environment: HashMap<&str, &str> = HashMap::from([
        ("NODE_ENV", "production"),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", kernel),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", user_data.as_str()),
        ("HOME", "/nonexistent"),
    ]);
    for (key, value) in vector["env"].as_object().unwrap() {
        environment.insert(key.as_str(), value.as_str().unwrap());
    }
    KernelConfig::from_values(&environment)
}

fn session() -> AdmittedSession {
    AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "astra131-models".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}

/// Node's published profile names the kernel host it resolved.
fn settled(kernel: &str) -> LiveStateRegister {
    let register = LiveStateRegister::default();
    let now = Instant::now();
    register.begin_generation_at(GENERATION, now);
    let fence = json!({"kind": "liveStateFence", "protocolVersion": 1, "generation": GENERATION, "pid": PID, "key": "icuProfile", "seq": 1});
    assert_eq!(register.apply(&fence, now).0, 200);
    let profile = json!({"protocolVersion": 1, "kernelHostPath": kernel, "runtime": {}});
    let settle = json!({"kind": "liveStateSettle", "protocolVersion": 1, "generation": GENERATION, "pid": PID, "key": "icuProfile", "seq": 1, "value": profile, "sentAtMs": 0});
    assert_eq!(register.apply(&settle, now).0, 200);
    register
}

/// The shell's answer against Node's: the same status, headers and bytes.
fn assert_node_answer(vector: &Value, status: u16, headers: &[(&str, String)], body: &[u8]) {
    let node = &vector["node"];
    let name = name(vector);
    assert_eq!(
        node["outcome"], "response",
        "{name}: Node threw, the shell answered"
    );
    assert_eq!(node["status"], status, "{name}: status");
    let headers: BTreeMap<&str, &str> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
    assert_eq!(node["headers"], json!(headers), "{name}: headers");
    assert_eq!(
        node["body"].as_str().unwrap().as_bytes(),
        body,
        "{name}: body {}",
        String::from_utf8_lossy(body)
    );
}

#[test]
fn the_vectors_cover_every_frame_the_shell_classifies() {
    let vectors = vectors();
    assert!(vectors.len() > 100, "{} vectors", vectors.len());
    let mut kinds = BTreeMap::new();
    for vector in &vectors {
        for call in vector["kernel"].as_array().unwrap() {
            // `requestFromKernelHost` as the backend calls it.
            assert_eq!(
                call["capabilities"],
                json!(["text_compute"]),
                "{}",
                name(vector)
            );
            assert_eq!(call["responseFrameProfile"], "modelsCatalog");
            assert_eq!(call["timeoutMs"], 0);
            *kinds
                .entry(call["frame"]["kind"].as_str().unwrap().to_owned())
                .or_insert(0) += 1;
        }
    }
    for kind in ["response", "discovery", "configured_default_error"] {
        assert!(kinds.contains_key(kind), "{kind}: {kinds:?}");
    }
    assert!(vectors
        .iter()
        .any(|vector| !has_key(vector) && vector["node"]["outcome"] == "response"));
    assert!(vectors
        .iter()
        .any(|vector| vector["node"]["outcome"] == "throws"));
}

fn cfg_answer(frame: &Value) -> Result<Vec<u8>, &'static str> {
    let user_data = tempfile::tempdir().unwrap();
    let cfg = config(&json!({"env": {}}), user_data.path(), FAKE_KERNEL_HOST);
    cfg.models.answer(frame).map(|answer| answer.body)
}

#[test]
fn a_secret_store_write_after_start_relays_from_then_on() {
    let user_data = tempfile::tempdir().unwrap();
    let store = SECRET_STORE
        .iter()
        .fold(user_data.path().to_path_buf(), |path, part| path.join(part));
    let empty = json!({"env": {}});
    // No store at start; a key saved later (and reloaded into Node) relays,
    // and keeps relaying after the file is gone: Node still holds the key.
    let cfg = config(&empty, user_data.path(), FAKE_KERNEL_HOST);
    assert!(cfg.models.input().is_ok());
    fs::create_dir_all(store.parent().unwrap()).unwrap();
    fs::write(&store, "[]").unwrap();
    assert_eq!(cfg.models.input().err(), Some("models_credentials"));
    fs::remove_file(&store).unwrap();
    assert_eq!(cfg.models.input().err(), Some("models_credentials"));
    // A store present at start: rewriting it, even with the same bytes, relays.
    fs::write(&store, "[]").unwrap();
    let cfg = config(&empty, user_data.path(), FAKE_KERNEL_HOST);
    assert!(cfg.models.input().is_ok());
    let replacement = store.with_extension("tmp");
    fs::write(&replacement, "[]").unwrap();
    fs::rename(&replacement, &store).unwrap();
    assert_eq!(cfg.models.input().err(), Some("models_credentials"));
    // Without a user data directory there is no store to watch.
    let unknown = KernelConfig::from_values(&HashMap::from([
        ("NODE_ENV", "production"),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", FAKE_KERNEL_HOST),
    ]));
    assert_eq!(
        unknown.unservable(NativeRoute::Models),
        Some("models_credentials")
    );
}

#[test]
fn another_spelling_or_an_empty_key_is_left_to_node() {
    let user_data = tempfile::tempdir().unwrap();
    for (key, value, reason) in [
        ("gemini_api_key", "x", "models_environment"),
        ("Openai_Api_Key", "", "models_environment"),
        ("ai_default_model", "auto", "models_environment"),
        (
            "codevalanche_ai_routing_mode",
            "manual",
            "models_environment",
        ),
        ("GEMINI_API_KEY", "", "models_credentials"),
        ("DEEPSEEK_API_KEY", " ", "models_credentials"),
    ] {
        let cfg = config(
            &json!({"env": {key: value}}),
            user_data.path(),
            FAKE_KERNEL_HOST,
        );
        assert_eq!(cfg.unservable(NativeRoute::Models), Some(reason), "{key}");
    }
    // Node does not take the native owner: nothing is answered.
    let node_backend = config(
        &json!({"env": {"CODEVALANCHE_DESKTOP_API_BACKEND": "node"}}),
        user_data.path(),
        FAKE_KERNEL_HOST,
    );
    assert_eq!(
        node_backend.unservable(NativeRoute::Models),
        Some("profile_non_canonical")
    );
}

#[cfg(feature = "native-route-test-hooks")]
#[test]
fn an_unsettled_or_foreign_profile_relays_before_any_kernel_call() {
    let user_data = tempfile::tempdir().unwrap();
    let mut cfg = config(&json!({"env": {}}), user_data.path(), FAKE_KERNEL_HOST);
    let uri: Uri = "/api/codevalanche/models".parse().unwrap();
    // Production relays before the live state is even read.
    assert_eq!(
        kernel_client::serve(
            &MODELS,
            &session(),
            &uri,
            &cfg,
            &LiveStateRegister::default(),
            SystemTime::now()
        )
        .err(),
        Some("models_diagnostics")
    );
    cfg.models.admit_missing_gemini_warning = true;
    let serve = |register: &LiveStateRegister| {
        kernel_client::serve(&MODELS, &session(), &uri, &cfg, register, SystemTime::now()).err()
    };
    assert_eq!(
        serve(&LiveStateRegister::default()),
        Some("live_state_unsettled")
    );
    assert_eq!(
        serve(&settled("/elsewhere/kernel-host")),
        Some("profile_non_canonical")
    );
}

#[cfg(unix)]
fn kernel_host() -> PathBuf {
    let configured = std::env::var("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH").unwrap_or_default();
    let path = if configured.trim().is_empty() {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../desktop/native/rust/target/release/codevalanche-native-host")
    } else {
        PathBuf::from(configured.trim())
    };
    assert!(
        path.is_file(),
        "the models vectors need the kernel host at {}",
        path.display()
    );
    path
}

/// A kernel host that records every request line the shell writes to it,
/// before the real host can see the line and answer it.
#[cfg(unix)]
fn recording_host(root: &Path, real: &Path) -> (PathBuf, PathBuf) {
    let log = root.join("kernel-requests.jsonl");
    let script = root.join("kernel-host");
    fs::write(
        &script,
        format!(
            "#!/bin/sh\nwhile IFS= read -r line; do printf '%s\\n' \"$line\" >> '{}'; printf '%s\\n' \"$line\"; done | '{}' \"$@\"\n",
            log.display(),
            real.display()
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    (script, log)
}

#[cfg(unix)]
#[cfg(feature = "native-route-test-hooks")]
#[test]
fn every_vector_is_answered_exactly_or_relayed_through_the_kernel_child() {
    let real = kernel_host();
    let root = tempfile::tempdir().unwrap();
    let (host, log) = recording_host(root.path(), &real);
    let host_text = host.to_str().unwrap();
    let register = settled(host_text);
    let uri: Uri = "/api/codevalanche/models".parse().unwrap();
    let user_data = root.path().join("user-data");
    fs::create_dir_all(&user_data).unwrap();
    let (mut native, mut relayed) = (BTreeMap::new(), BTreeMap::new());
    for admit in [false, true] {
        for vector in vectors() {
            let mut cfg = config(&vector, &user_data, host_text);
            cfg.models.admit_missing_gemini_warning = admit;
            fs::write(&log, "").unwrap();
            let result = kernel_client::serve(
                &MODELS,
                &session(),
                &uri,
                &cfg,
                &register,
                SystemTime::now(),
            );
            let sent: Vec<Value> = fs::read_to_string(&log)
                .unwrap()
                .lines()
                .filter(|line| !line.contains(r#""type":"hello""#))
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            match result {
                Ok((answer, used)) => {
                    assert!(admit, "{}: production answered", name(&vector));
                    assert_node_answer(&vector, answer.status, &answer.headers, &answer.body);
                    assert_eq!(used, vec![(LiveKey::IcuProfile, 1)]);
                    *native.entry(admit).or_insert(0) += 1;
                }
                Err(reason) => {
                    let expected: &[&str] = if has_key(&vector) {
                        &["models_credentials"]
                    } else if !admit {
                        // Production: the warning every keyless frame carries.
                        &["models_diagnostics"]
                    } else if vector["node"]["outcome"] == "throws" {
                        &["models_configured_default"]
                    } else {
                        &["models_diagnostics"]
                    };
                    assert!(expected.contains(&reason), "{}: {reason}", name(&vector));
                    assert!(
                        !admit || reason != "models_diagnostics",
                        "{}",
                        name(&vector)
                    );
                    *relayed.entry((admit, reason)).or_insert(0) += 1;
                }
            }
            // The kernel saw exactly Node's request, and a key never reached
            // it; production, which cannot answer, never asks it.
            if has_key(&vector) || !admit {
                assert!(sent.is_empty(), "{}", name(&vector));
            } else {
                assert_eq!(sent.len(), 1, "{}", name(&vector));
                assert_eq!(sent[0]["type"], "modelsCatalog");
                assert_eq!(sent[0]["input"], node_input(&vector), "{}", name(&vector));
            }
        }
    }
    eprintln!("native: {native:?}\nrelayed: {relayed:?}");
    assert_eq!(native.get(&false), None);
    assert!(native[&true] > 100, "{native:?}");
}

use crate::proxy::{
    cookies::mint_local_owner_cookie,
    http_ingress::{
        live_state::{LiveKey, LiveStateRegister, LEASE},
        revocation,
        session::{admit, admit_live, Admission, SessionConfig, SessionSource},
    },
};
use serde_json::{json, Value};
use std::{collections::HashMap, fs, path::Path, time::Instant};

const VECTORS: &str = include_str!("../../../../../../tests/fixtures/astra131/session-vectors.json");
/// Node's verdicts for an online account's cookie, each with the sessions Node
/// published at that instant (scripts/astra131/generate-online-session-vectors.mts).
const ONLINE_VECTORS: &str = include_str!("../../../../../../tests/fixtures/astra131/online-session-vectors.json");
const ONLINE_GENERATION: &str = "astra131-online-generation";
const REVOCATION_SOURCE: &str =
    include_str!("../../../../../../desktop/src-tauri/src/proxy/http_ingress/revocation.rs");
const SECRET: &str = "astra131-session-vector-secret-0123456789";
const MIRROR: &str = "auth/codevalanche-session-revocations.json";

/// Every vector the shell answers itself. Each one is a Node admission; the
/// rest of Node's admissions are spellings the native verifier relays.
const NATIVE_ADMISSIONS: &[&str] = &[
    "expires-leap-day",
    "expires-one-millisecond-after-now",
    "local-dev-source-other-user-in-local-tenant",
    "local-owner",
    "local-owner-in-account-tenant",
    "offline-account",
    "offline-account-in-local-tenant",
    "revocation-absent",
    "revocation-both-current-unlisted",
    "revocation-legacy-only-unlisted",
    "revocation-listed-at-now",
    "revocation-listed-expired",
    "revocation-listed-string-expiry",
    "revocation-other-user-same-jti",
    "revocation-v1-string-watermark",
    "revocation-v1-with-watermark",
    "revocation-v2-absent-watermark",
    "revocation-v2-null-watermark",
    "revocation-v2-watermark-below",
    "secret-length-16",
    "secret-length-31",
    "secret-length-32",
    "shell-minted-shape-without-optional-claims",
    "surrounding-whitespace",
];

fn environment(secret: &str, user_data_dir: Option<&Path>) -> HashMap<String, String> {
    let mut environment = HashMap::from([
        ("NODE_ENV".to_owned(), "production".to_owned()),
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".to_owned(),
            "desktop-cookie".to_owned(),
        ),
        ("CODEVALANCHE_SESSION_SECRET".to_owned(), secret.to_owned()),
        (
            "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".to_owned(),
            "codevalanche-native-host".to_owned(),
        ),
    ]);
    if let Some(root) = user_data_dir {
        environment.insert(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
            root.to_string_lossy().into_owned(),
        );
    }
    environment
}

fn config(environment: &HashMap<String, String>) -> SessionConfig {
    let borrowed: HashMap<&str, &str> = environment
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    SessionConfig::from_values(&borrowed)
}

fn materialize(files: &serde_json::Map<String, Value>, root: &Path) {
    for (relative, content) in files {
        let target = root.join(relative);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        if content["directory"] == true {
            fs::create_dir(&target).unwrap();
        } else if let Some(text) = content["utf8"].as_str() {
            fs::write(&target, text).unwrap();
        } else {
            let hex = content["hex"].as_str().unwrap();
            let bytes: Vec<u8> = (0..hex.len())
                .step_by(2)
                .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap())
                .collect();
            fs::write(&target, bytes).unwrap();
        }
    }
}

#[test]
fn every_native_admission_is_a_node_admission_of_the_same_identity() {
    let fixture: Value = serde_json::from_str(VECTORS).unwrap();
    let now_ms = fixture["nowMs"].as_u64().unwrap();
    let vectors = fixture["vectors"].as_array().unwrap();
    let mut admitted = Vec::new();
    let mut node_admissions = 0;
    for vector in vectors {
        let name = vector["name"].as_str().unwrap();
        let root = tempfile::tempdir().unwrap();
        let user_data_dir = match vector["userDataDir"].as_object() {
            Some(directory) => {
                materialize(directory["files"].as_object().unwrap(), root.path());
                Some(root.path())
            }
            None => None,
        };
        let environment = environment(vector["secret"].as_str().unwrap(), user_data_dir);
        let outcome = admit(
            &config(&environment),
            vector["token"].as_str().unwrap(),
            now_ms,
        );
        let node_admits = vector["node"] == "admit";
        node_admissions += usize::from(node_admits);
        match outcome {
            Admission::Admit(session) => {
                assert!(node_admits, "{name}: Node refuses {}", vector["node"]);
                assert_eq!(session.tenant_id, vector["claims"]["tenantId"], "{name}");
                assert_eq!(session.user_id, vector["claims"]["userId"], "{name}");
                assert!(session.expires_at_ms > now_ms as i64, "{name}");
                admitted.push(name);
            }
            Admission::Relay(reason) => {
                // A refused mirror is the revocation reader's verdict, reached
                // only after the session itself was found canonical.
                if name.starts_with("revocation-") && !node_admits {
                    assert!(reason.starts_with("revocation_"), "{name}: {reason}");
                }
                if name.starts_with("secret-") {
                    assert_eq!(reason, "profile_non_canonical", "{name}");
                }
            }
        }
    }
    admitted.sort_unstable();
    assert_eq!(admitted, NATIVE_ADMISSIONS);
    // Not vacuous: the shell admits, and Node admits strictly more.
    assert!(!admitted.is_empty());
    assert!(node_admissions > admitted.len(), "{node_admissions}");
    assert!(vectors.len() > 90, "{}", vectors.len());
}

#[test]
fn the_shell_minted_local_owner_cookie_is_admitted_and_its_tampering_relayed() {
    let root = tempfile::tempdir().unwrap();
    let config = config(&environment(SECRET, Some(root.path())));
    let now_ms = 1_800_000_000_000;
    let minted = mint_local_owner_cookie(SECRET, now_ms, 3_600_000).unwrap();
    let Admission::Admit(session) = admit(&config, &minted.value, now_ms + 1) else {
        panic!("the shell's own cookie must be admitted");
    };
    assert_eq!(session.tenant_id, "local-dev");
    assert_eq!(session.user_id, "local-user");
    assert_eq!(session.provider, "codevalanche-desktop");
    assert_eq!(session.source, SessionSource::LocalDev);
    assert_eq!(session.issued_at_ms, now_ms as i64);
    assert_eq!(session.expires_at_ms, (now_ms + 3_600_000) as i64);
    assert_eq!(
        admit(&config, &minted.value, now_ms + 3_600_000),
        Admission::Relay("session_invalid")
    );
    let mut tampered = minted.value.clone().into_bytes();
    let last = tampered.len() - 1;
    tampered[last] = if tampered[last] == b'A' { b'B' } else { b'A' };
    assert_eq!(
        admit(&config, std::str::from_utf8(&tampered).unwrap(), now_ms),
        Admission::Relay("session_non_canonical")
    );
}

#[test]
fn the_revocation_mirror_is_read_fresh_on_every_admission() {
    let root = tempfile::tempdir().unwrap();
    let config = config(&environment(SECRET, Some(root.path())));
    let now_ms = 1_800_000_000_000;
    let minted = mint_local_owner_cookie(SECRET, now_ms, 3_600_000).unwrap();
    let Admission::Admit(session) = admit(&config, &minted.value, now_ms) else {
        panic!("admitted before any revocation");
    };
    let mirror = root.path().join(MIRROR);
    fs::create_dir_all(mirror.parent().unwrap()).unwrap();
    let key = format!("{}:{}", session.user_id, session.jti);
    fs::write(
        &mirror,
        serde_json::json!({"version":2,"revocations":{key:now_ms + 60_000},"integrityResetAtMs":null})
            .to_string(),
    )
    .unwrap();
    assert_eq!(
        admit(&config, &minted.value, now_ms),
        Admission::Relay("revocation_listed")
    );
    fs::write(&mirror, "{\"version\":2,\"revocations\":{}}").unwrap();
    assert!(matches!(
        admit(&config, &minted.value, now_ms),
        Admission::Admit(_)
    ));
}

#[test]
fn the_revocation_reader_never_writes_the_mirror() {
    let root = tempfile::tempdir().unwrap();
    let mirror = root.path().join(MIRROR);
    for contents in [
        "{\"version\":2,\"revocations\":{\"local-user:jti\":1900000000000}}",
        "{\"version\":2,\"revocations\":{",
        "\u{feff}{\"version\":2,\"revocations\":{}}",
    ] {
        fs::create_dir_all(mirror.parent().unwrap()).unwrap();
        fs::write(&mirror, contents).unwrap();
        let before = fs::metadata(&mirror).unwrap().modified().unwrap();
        for _ in 0..3 {
            assert!(revocation::check(
                Some(root.path()),
                "local-user",
                "jti",
                1_800_000_000_000,
                1_800_000_000_000
            )
            .is_err());
        }
        assert_eq!(fs::read_to_string(&mirror).unwrap(), contents);
        assert_eq!(fs::metadata(&mirror).unwrap().modified().unwrap(), before);
        let entries: Vec<_> = fs::read_dir(mirror.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1, "{entries:?}");
    }
    // An absent mirror is not created either.
    fs::remove_file(&mirror).unwrap();
    assert_eq!(
        revocation::check(Some(root.path()), "local-user", "jti", 0, 0),
        Ok(())
    );
    assert!(!mirror.exists());
    for forbidden in [
        "OpenOptions",
        "fs::write",
        "File::create",
        "create_dir",
        "fs::rename",
        "remove_file",
        "set_permissions",
        "write_all",
        "io::Write",
    ] {
        assert!(!REVOCATION_SOURCE.contains(forbidden), "{forbidden}");
    }
}

#[test]
fn another_spelling_of_a_profile_key_is_left_to_node() {
    // Node reads these through `process.env`, which ignores case on Windows:
    // the other spelling may be the value Node sees.
    let root = tempfile::tempdir().unwrap();
    let canonical = environment(SECRET, Some(root.path()));
    for (key, value) in [
        ("Codevalanche_Require_Enterprise_Auth", "1"),
        ("codevalanche_entitlements_adapter", "database"),
        ("Codevalanche_Allow_Local_Dev", "1"),
        ("codevalanche_service_mode", "accounts"),
        ("codevalanche_desktop_api_backend", "node"),
        (
            "codevalanche_desktop_kernel_host_path",
            "/elsewhere/kernel-host",
        ),
        ("codevalanche_identity_adapter", "desktop-cookie"),
        ("node_env", "production"),
        ("Codevalanche_Session_Secret", SECRET),
        ("codevalanche_desktop_user_data_dir", "/elsewhere"),
    ] {
        let mut changed = canonical.clone();
        changed.insert(key.to_owned(), value.to_owned());
        let config = config(&changed);
        assert!(!config.profile_ok, "{key}");
        assert!(config.secret.is_empty(), "{key}");
        assert_eq!(
            admit(&config, "payload.signature", 0),
            Admission::Relay("profile_non_canonical"),
            "{key}"
        );
    }
    // A key the profile does not read changes nothing.
    let mut unrelated = canonical.clone();
    unrelated.insert("codevalanche_unrelated_setting".to_owned(), "1".to_owned());
    assert!(config(&unrelated).profile_ok);
}

#[test]
fn only_the_canonical_desktop_profile_enables_admission() {
    let root = tempfile::tempdir().unwrap();
    let canonical = environment(SECRET, Some(root.path()));
    assert!(config(&canonical).profile_ok);
    for (key, value, expected) in [
        ("CODEVALANCHE_IDENTITY_ADAPTER", Some("local-dev"), false),
        ("CODEVALANCHE_IDENTITY_ADAPTER", None, false),
        ("NODE_ENV", Some("development"), false),
        ("NODE_ENV", None, false),
        ("CODEVALANCHE_ENTITLEMENTS_ADAPTER", Some("database"), false),
        ("CODEVALANCHE_ENTITLEMENTS_ADAPTER", Some(""), false),
        (
            "CODEVALANCHE_ENTITLEMENTS_ADAPTER",
            Some(" LOCAL-DEV\t"),
            true,
        ),
        ("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH", Some("1"), false),
        ("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH", Some("0"), true),
        ("CODEVALANCHE_ALLOW_LOCAL_DEV", Some("0"), false),
        ("CODEVALANCHE_SERVICE_MODE", Some("accounts"), false),
        ("CODEVALANCHE_SERVICE_MODE", Some(""), true),
        ("CODEVALANCHE_DESKTOP_API_BACKEND", Some("node"), false),
        ("CODEVALANCHE_DESKTOP_API_BACKEND", Some("rust"), true),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", Some(""), false),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", None, false),
        ("CODEVALANCHE_SESSION_SECRET", None, false),
        (
            "CODEVALANCHE_SESSION_SECRET",
            Some("fifteen-chars!!"),
            false,
        ),
        (
            "CODEVALANCHE_SESSION_SECRET",
            Some("sixteen-chars!!!"),
            true,
        ),
        (
            "CODEVALANCHE_SESSION_SECRET",
            Some(" padded-secret-of-32-characters "),
            false,
        ),
        (
            "CODEVALANCHE_SESSION_SECRET",
            Some("secret-with-\u{e9}-non-ascii-bytes"),
            false,
        ),
    ] {
        let mut changed = canonical.clone();
        match value {
            Some(value) => changed.insert(key.to_owned(), value.to_owned()),
            None => changed.remove(key),
        };
        let config = config(&changed);
        assert_eq!(config.profile_ok, expected, "{key}={value:?}");
        if !expected {
            assert!(config.secret.is_empty());
            assert_eq!(
                admit(&config, "payload.signature", 0),
                Admission::Relay("profile_non_canonical")
            );
        }
    }
    // The mirror root is trimmed as Node trims it; a root Node would resolve
    // against its own working directory is no root at all.
    let mut padded = canonical.clone();
    padded.insert(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
        format!(" {}\u{a0}", root.path().display()),
    );
    assert_eq!(config(&padded).user_data_dir.as_deref(), Some(root.path()));
    for relative in ["profile", "", "   "] {
        let mut changed = canonical.clone();
        changed.insert(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
            relative.to_owned(),
        );
        assert!(config(&changed).user_data_dir.is_none(), "{relative:?}");
    }
    let mut dotted = canonical.clone();
    dotted.insert(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
        root.path().join("..").join("profile").display().to_string(),
    );
    assert!(config(&dotted).user_data_dir.is_none());
    let unrooted = config(&environment(SECRET, None));
    let minted = mint_local_owner_cookie(SECRET, 1_800_000_000_000, 3_600_000).unwrap();
    assert_eq!(
        admit(&unrooted, &minted.value, 1_800_000_000_000),
        Admission::Relay("revocation_no_root")
    );
}

/// A register holding `published` as Node's current generation settled it.
fn published(value: &Value) -> LiveStateRegister {
    let register = LiveStateRegister::default();
    let now = Instant::now();
    register.begin_generation_at(ONLINE_GENERATION, now);
    let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":ONLINE_GENERATION,"pid":77,"key":"supabaseSessions","seq":1});
    assert_eq!(register.apply(&fence, now).0, 200);
    let settle = json!({"kind":"liveStateSettle","protocolVersion":1,"generation":ONLINE_GENERATION,"pid":77,"key":"supabaseSessions","seq":1,"value":value,"sentAtMs":0});
    assert_eq!(register.apply(&settle, now).0, 200, "{value}");
    register
}

/// Every online vector the shell answers itself. Each is a Node admission;
/// Node also admits the cookies whose confirmation ran out, while it rechecks.
const NATIVE_ONLINE_ADMISSIONS: &[&str] = &[
    "confirmed-5s-ago",
    "confirmed-window-ends-1ms-after-now",
    "cookie-local-tenant",
    "one-token-strike-1s-ago",
    "rechecked-1s-ago",
    "service-unreachable-after-confirmation",
    "token-expires-1ms-after-now",
];

#[test]
fn every_native_online_admission_is_a_node_admission_on_what_node_published() {
    let fixture: Value = serde_json::from_str(ONLINE_VECTORS).unwrap();
    let now_ms = fixture["nowMs"].as_u64().unwrap();
    let vectors = fixture["vectors"].as_array().unwrap();
    let (mut admitted, mut node_admissions) = (Vec::new(), 0);
    for vector in vectors {
        let name = vector["name"].as_str().unwrap();
        let root = tempfile::tempdir().unwrap();
        materialize(vector["userDataDir"]["files"].as_object().unwrap(), root.path());
        let cfg = config(&environment(vector["secret"].as_str().unwrap(), Some(root.path())));
        let token = vector["token"].as_str().unwrap();
        let node_admits = vector["node"] == "admit";
        node_admissions += usize::from(node_admits);
        // Without the register nothing online is admitted.
        assert!(matches!(admit(&cfg, token, now_ms), Admission::Relay(_)), "{name}");
        match admit_live(&cfg, token, now_ms, Some(&published(&vector["published"]))) {
            Admission::Admit(session) => {
                assert!(node_admits, "{name}: Node refuses {}", vector["node"]);
                assert_eq!(session.source, SessionSource::SupabaseAccount, "{name}");
                assert_eq!(session.tenant_id, vector["claims"]["tenantId"], "{name}");
                assert_eq!(session.user_id, vector["claims"]["userId"], "{name}");
                admitted.push(name);
            }
            Admission::Relay(reason) => {
                let expected = match name {
                    "confirmed-window-ends-at-now" | "confirmed-1min-ago" | "service-unreachable-window-over"
                    | "token-expired-inside-window" | "token-expires-at-now" | "two-token-strikes"
                    | "identity-failure" | "signed-out" | "this-device-revoked" | "no-credential"
                    | "cookie-unknown-reference" => "online_session_absent",
                    "cookie-other-subject" => "online_session_subject",
                    "cookie-null-reference" | "cookie-empty-reference" => "online_session_unreferenced",
                    "cookie-foreign-account-tenant" | "cookie-expired" => "session_invalid",
                    "jti-revoked" => "revocation_listed",
                    _ => panic!("{name}: relayed with {reason}"),
                };
                assert_eq!(reason, expected, "{name}");
            }
        }
    }
    admitted.sort_unstable();
    assert_eq!(admitted, NATIVE_ONLINE_ADMISSIONS);
    // Not vacuous: Node admits strictly more (it answers while it rechecks).
    assert!(node_admissions > admitted.len(), "{node_admissions}");
    assert!(vectors.len() >= 20, "{}", vectors.len());
}

#[test]
fn an_online_admission_reads_only_a_settled_leased_entry_of_the_current_generation() {
    let fixture: Value = serde_json::from_str(ONLINE_VECTORS).unwrap();
    let now_ms = fixture["nowMs"].as_u64().unwrap();
    let vector = fixture["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|vector| vector["name"] == "confirmed-5s-ago")
        .unwrap();
    let root = tempfile::tempdir().unwrap();
    let cfg = config(&environment(SECRET, Some(root.path())));
    let token = vector["token"].as_str().unwrap();
    let value = vector["published"].clone();
    let (reference, entry) = value.as_object().unwrap().iter().next().unwrap();
    let with = |patch: Value| {
        let mut entry = entry.clone();
        for (key, field) in patch.as_object().unwrap() {
            entry[key] = field.clone();
        }
        json!({ reference.clone(): entry })
    };
    let relayed = |register: &LiveStateRegister| match admit_live(&cfg, token, now_ms, Some(register)) {
        Admission::Relay(reason) => reason,
        Admission::Admit(_) => "admitted",
    };
    let register = published(&value);
    assert_eq!(relayed(&register), "admitted");
    // The confirmation's last millisecond, and its end.
    assert_eq!(relayed(&published(&with(json!({"verifiedUntil": now_ms + 1})))), "admitted");
    assert_eq!(relayed(&published(&with(json!({"verifiedUntil": now_ms})))), "online_session_recheck");
    // The access token's expiry is the ceiling, whatever the confirmation says.
    assert_eq!(relayed(&published(&with(json!({"expires": now_ms})))), "online_session_expired");
    assert_eq!(relayed(&published(&with(json!({"subject": "account-subject-0002"})))), "online_session_subject");
    assert_eq!(relayed(&published(&json!({"another-reference": entry}))), "online_session_absent");
    assert_eq!(relayed(&published(&json!({}))), "online_session_absent");
    // A fence Node sent before removing an entry holds the register empty.
    let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":ONLINE_GENERATION,"pid":77,"key":"supabaseSessions","seq":2});
    assert_eq!(register.apply(&fence, Instant::now()).0, 200);
    assert_eq!(register.read(LiveKey::SupabaseSessions, Instant::now()), None);
    assert_eq!(relayed(&register), "online_sessions_unpublished");
    // Another generation's value, and a generation that ended, count for nothing.
    let register = published(&value);
    register.begin_generation_at("astra131-next-generation", Instant::now());
    assert_eq!(relayed(&register), "online_sessions_unpublished");
    let register = published(&value);
    register.end_generation(ONLINE_GENERATION);
    assert_eq!(relayed(&register), "online_sessions_unpublished");
    // A lease that ran out: Node may have applied a removal by now.
    let register = LiveStateRegister::default();
    let long_ago = Instant::now().checked_sub(LEASE * 2).unwrap();
    register.begin_generation_at(ONLINE_GENERATION, long_ago);
    let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":ONLINE_GENERATION,"pid":77,"key":"supabaseSessions","seq":1});
    assert_eq!(register.apply(&fence, Instant::now()).0, 200);
    let settle = json!({"kind":"liveStateSettle","protocolVersion":1,"generation":ONLINE_GENERATION,"pid":77,"key":"supabaseSessions","seq":1,"value":value,"sentAtMs":0});
    assert_eq!(register.apply(&settle, Instant::now()).0, 200);
    assert_eq!(relayed(&register), "online_sessions_unpublished");
    // Only the published shape lands; anything else is refused and forgotten.
    for malformed in [
        json!([]),
        json!({"": entry}),
        json!({ reference.clone(): "entry" }),
        with(json!({"subject": ""})),
        with(json!({"verifiedUntil": "1800000010000"})),
        with(json!({"token": "secret"})),
        json!({ reference.clone(): {"subject": "account-subject-0001", "verifiedUntil": now_ms + 1} }),
    ] {
        let register = published(&value);
        let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":ONLINE_GENERATION,"pid":77,"key":"supabaseSessions","seq":2});
        assert_eq!(register.apply(&fence, Instant::now()).0, 200);
        let settle = json!({"kind":"liveStateSettle","protocolVersion":1,"generation":ONLINE_GENERATION,"pid":77,"key":"supabaseSessions","seq":2,"value":malformed,"sentAtMs":0});
        assert_eq!(register.apply(&settle, Instant::now()).0, 400, "{malformed}");
        assert_eq!(relayed(&register), "online_sessions_unpublished", "{malformed}");
    }
}

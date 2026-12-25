//! The phase-2 routes (release-history, Profile, AI usage) against Node's
//! answers in tests/fixtures/astra131/icu-vectors.json: every primitive the
//! shell answers is Node's, every request it sends the kernel host is the one
//! Node sent, and every route answer is Node's byte for byte; everything else
//! relays. Nothing may mismatch, and each route has native answers. The route
//! vectors run the real kernel host (CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH,
//! else the release build) and are POSIX paths, so they run on Unix only.
use crate::proxy::http_ingress::{
    icu_subset,
    kernel_client::{self, KernelConfig},
    live_state::{LiveKey, LiveStateRegister},
    routes::{NativeRoute, RouteMatch},
    session::{AdmittedSession, SessionSource},
};
use http::Uri;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// A configured kernel host must be absolute on this platform; the file is never spawned.
const FAKE_KERNEL_HOST: &str = if cfg!(windows) {
    "C:/opt/codevalanche/kernel-host"
} else {
    "/opt/codevalanche/kernel-host"
};

/// The zone Node ran in when the vectors were taken: a date without an
/// offset is local time, and these were recorded as UTC.
const VECTOR_ZONE: &str = "UTC";
const VECTORS: &str = include_str!("../../../../../../tests/fixtures/astra131/icu-vectors.json");
const GENERATION: &str = "astra131-icu-generation";
const PID: u32 = 4343;

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item.as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn the_pinned_runtime_is_the_one_the_vectors_were_generated_with() {
    let vectors = vectors();
    assert!(icu_subset::runtime_pinned(&vectors["runtime"]));
    assert_eq!(vectors["runtime"]["node"], icu_subset::ICU_NODE);
    let mut other = vectors["runtime"].clone();
    other["icu"] = json!("77.1");
    assert!(!icu_subset::runtime_pinned(&other));
}

#[test]
fn date_parse_is_node_wherever_it_answers() {
    let vectors = vectors();
    let (mut native, mut unanswered) = (0, 0);
    for vector in vectors["dates"].as_array().unwrap() {
        let input = vector["input"].as_str().unwrap();
        match icu_subset::date_ms_in(input, VECTOR_ZONE) {
            Some(ms) => {
                native += 1;
                assert_eq!(vector["ms"], json!(ms), "Date.parse({input:?})");
                assert_eq!(
                    icu_subset::iso_string(ms).as_deref(),
                    vector["iso"].as_str(),
                    "toISOString of {input:?}"
                );
            }
            None => {
                unanswered += 1;
                assert_eq!(vector["ms"], Value::Null, "Date.parse({input:?}) is NaN");
            }
        }
    }
    // `new Date("")` is the one non-finite answer the AI usage route gives itself.
    let empty = vectors["dates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["input"] == "")
        .unwrap();
    assert_eq!(empty["ms"], Value::Null);
    // Since 4573255777 nothing is relayed to Node: an input the native
    // parser does not answer must be one Node reads as an invalid date, and
    // every answer is held to the Node vectors above.
    assert!(
        native > 1500 && unanswered > 100,
        "native {native}, unanswered {unanswered}"
    );
}

#[test]
fn calendar_fields_are_node_for_fixed_offsets_and_every_region_relays() {
    let vectors = vectors();
    let instants = strings(&vectors["calendarInstants"]);
    let (mut zones, mut fields) = (0, 0);
    for vector in vectors["timeZones"].as_array().unwrap() {
        let input = vector["input"].as_str().unwrap();
        let Some(offset) = icu_subset::time_zone_offset(input) else {
            continue;
        };
        zones += 1;
        assert_eq!(vector["valid"], true, "{input} is a valid ICU time zone");
        for (index, instant) in instants.iter().enumerate() {
            if let Some(calendar) = icu_subset::calendar(instant, offset) {
                fields += 1;
                assert_eq!(
                    vector["calendar"][index],
                    json!(calendar),
                    "{input} at {instant}"
                );
            }
        }
    }
    assert!(zones >= 8 && fields > 100, "zones {zones}, fields {fields}");
    for region in [
        "US/Eastern",
        "Europe/Helsinki",
        "utc",
        "Zulu",
        "+0545",
        "+24:00",
        "+05:60",
    ] {
        assert_eq!(
            icu_subset::time_zone_offset(region),
            None,
            "{region} relays"
        );
    }
}

#[test]
fn collation_groups_are_node_root_order_for_printable_ascii() {
    let vectors = vectors();
    let expected: Vec<Vec<String>> = vectors["collation"]["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(strings)
        .collect();
    let mut corpus: Vec<String> = expected.iter().flatten().cloned().collect();
    assert_eq!(
        corpus.len() as u64,
        vectors["collation"]["corpusSize"].as_u64().unwrap()
    );
    corpus.reverse();
    assert_eq!(icu_subset::collation_groups(&corpus).unwrap(), expected);
    assert_eq!(
        icu_subset::collation_groups(&["é".to_owned(), "e".to_owned()]),
        None
    );
    assert_eq!(
        icu_subset::collation_groups(&["a\u{1}".to_owned(), "a".to_owned()]),
        None
    );
}

#[test]
fn only_locales_that_keep_root_order_with_default_options_are_admitted() {
    let vectors = vectors();
    let locales = vectors["collation"]["locales"].as_array().unwrap();
    for vector in locales {
        let collator = json!({
            "locale": vector["locale"], "usage": "sort", "sensitivity": "variant", "ignorePunctuation": false,
            "collation": "default", "numeric": false, "caseFirst": "false",
        });
        let admitted = icu_subset::collator_in_subset(&collator);
        let keeps_root = locales
            .iter()
            .filter(|other| other["locale"] == vector["locale"])
            .all(|other| other["sameAsRoot"] == true && other["defaults"] == true);
        assert_eq!(admitted, keeps_root, "{}", vector["locale"]);
    }
    for locale in icu_subset::COLLATION_LOCALES {
        assert!(
            locales.iter().any(|vector| vector["locale"] == locale),
            "{locale} is pinned"
        );
    }
}

// ---------------------------------------------------------------------------
// Route vectors
// ---------------------------------------------------------------------------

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
        "the route vectors need the kernel host at {}",
        path.display()
    );
    path
}

#[cfg(unix)]
fn temp_root(name: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "astra131-phase2-{name}-{}-{stamp}",
        std::process::id()
    ));
    fs::create_dir_all(&root).unwrap();
    fs::canonicalize(root).unwrap()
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

fn replace_placeholders(value: &Value, root: &str, kernel: &str) -> Value {
    match value {
        Value::String(text) => {
            Value::String(text.replace("<root>", root).replace("<kernel>", kernel))
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| replace_placeholders(item, root, kernel))
                .collect(),
        ),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, item)| (key.clone(), replace_placeholders(item, root, kernel)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn settled(profile: Value) -> LiveStateRegister {
    let register = LiveStateRegister::default();
    let now = Instant::now();
    register.begin_generation_at(GENERATION, now);
    let fence = json!({"kind": "liveStateFence", "protocolVersion": 1, "generation": GENERATION, "pid": PID, "key": "icuProfile", "seq": 1});
    assert_eq!(register.apply(&fence, now).0, 200);
    let settle = json!({"kind": "liveStateSettle", "protocolVersion": 1, "generation": GENERATION, "pid": PID, "key": "icuProfile", "seq": 1, "value": profile, "sentAtMs": 0});
    assert_eq!(register.apply(&settle, now).0, 200);
    register
}

#[cfg(unix)]
fn route_named(name: &str) -> NativeRoute {
    NativeRoute::ALL
        .into_iter()
        .find(|route| format!("{route:?}") == name)
        .unwrap_or_else(|| panic!("no native route {name}"))
}

#[cfg(unix)]
fn path_of(route: NativeRoute) -> &'static str {
    route.path()
}

fn session() -> AdmittedSession {
    AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "astra131-icu".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}

/// Node's own requests with the per-run directory left out.
#[cfg(unix)]
fn without_transport(mut request: Value) -> Value {
    if let Some(input) = request["input"].as_object_mut() {
        if input.contains_key("transportDirectory") {
            input.insert("transportDirectory".into(), json!("<transport>"));
        }
    }
    request
}

/// The primitives Node wrote, recomputed by the shell where its subset reaches.
#[cfg(unix)]
fn assert_primitives(vector: &Value) {
    let Some(rows) = vector["primitives"].as_array() else {
        return;
    };
    let query = kernel_client::query_pairs(vector["query"].as_str().unwrap_or("")).unwrap();
    let zone = query
        .iter()
        .find(|(key, _)| key == "timeZone")
        .map(|(_, value)| value.trim().to_owned())
        .filter(|zone| !zone.is_empty())
        .unwrap_or_else(|| "UTC".into());
    let mut collated = Vec::new();
    for row in rows {
        let row: Value = serde_json::from_str(row.as_str().unwrap()).unwrap();
        match row["kind"].as_str().unwrap() {
            "calendar" => {
                let timestamp = row["value"][0].as_str().unwrap();
                if let Some(offset) = icu_subset::time_zone_offset(&zone) {
                    if let Some(fields) = icu_subset::calendar(timestamp, offset) {
                        assert_eq!(
                            row["value"][1],
                            json!(fields),
                            "{}: calendar {timestamp}",
                            vector["name"]
                        );
                    }
                }
            }
            _ => collated.push(strings(&row["value"])),
        }
    }
    let mut values: Vec<String> = collated.iter().flatten().cloned().collect();
    values.reverse();
    if let Some(groups) = icu_subset::collation_groups(&values) {
        assert_eq!(groups, collated, "{}: collation", vector["name"]);
    }
}

#[cfg(unix)]
#[test]
fn every_route_vector_is_answered_exactly_or_relayed() {
    let vectors = vectors();
    let real = kernel_host();
    let mut answered: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut relayed: BTreeMap<String, Vec<String>> = BTreeMap::new();
    // One recording host for every vector, so the pool keeps reusing its sessions.
    let host_root = temp_root("host");
    let (host, log) = recording_host(&host_root, &real);
    for vector in vectors["routes"].as_array().unwrap() {
        let name = vector["name"].as_str().unwrap();
        let route = route_named(vector["route"].as_str().unwrap());
        assert_primitives(vector);
        fs::write(&log, "").unwrap();
        let root = temp_root("route");
        let run = root.join("run");
        fs::create_dir_all(run.join("profile")).unwrap();
        for (file, text) in vector["files"].as_object().unwrap() {
            let path = run.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text.as_str().unwrap()).unwrap();
        }
        let run_text = run.to_str().unwrap();
        let host_text = host.to_str().unwrap();
        let profile = replace_placeholders(&vector["profile"], run_text, host_text);
        let register = settled(profile);
        let environment = HashMap::from([
            ("NODE_ENV", "production"),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", host_text),
            ("HOME", "/nonexistent"),
            ("TZ", VECTOR_ZONE),
        ]);
        let config = KernelConfig::from_values(&environment);
        let query = vector["query"].as_str().unwrap_or("");
        let uri: Uri = format!(
            "{}{}{}",
            path_of(route),
            if query.is_empty() { "" } else { "?" },
            query
        )
        .parse()
        .unwrap();
        let now = UNIX_EPOCH
            + Duration::from_millis(
                icu_subset::date_ms_in(vector["now"].as_str().unwrap(), VECTOR_ZONE).unwrap() as u64,
            );
        let m = RouteMatch {
            route,
            legacy_prefix: None,
        };
        let result = kernel_client::serve(&m, &session(), &uri, &config, &register, now);
        let label = format!("{route:?}");
        match result {
            Ok((answer, used)) => {
                let node = &vector["node"];
                assert_eq!(
                    node["outcome"], "response",
                    "{name}: Node threw, the shell answered"
                );
                assert_eq!(node["status"], answer.status, "{name}: status");
                let headers: Vec<Value> =
                    answer.headers.iter().map(|(k, v)| json!([k, v])).collect();
                assert_eq!(node["headers"], json!(headers), "{name}: headers");
                assert_eq!(
                    node["bodySha256"],
                    hex(&Sha256::digest(&answer.body)),
                    "{name}: body {}",
                    String::from_utf8_lossy(&answer.body)
                );
                assert_eq!(used, vec![(LiveKey::IcuProfile, 1)]);
                // The shell sent the kernel exactly the requests Node sent.
                let sent: Vec<Value> = fs::read_to_string(&log)
                    .unwrap()
                    .lines()
                    .filter(|line| !line.contains(r#""type":"hello""#))
                    .map(|line| {
                        let mut request: Value = serde_json::from_str(line).unwrap();
                        request.as_object_mut().unwrap().remove("id");
                        without_transport(request)
                            .to_string()
                            .replace(run_text, "<root>")
                            .replace(host_text, "<kernel>")
                    })
                    .map(|text| serde_json::from_str(&text).unwrap())
                    .collect();
                let expected: Vec<Value> = vector["kernelRequests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .cloned()
                    .map(without_transport)
                    .collect();
                assert_eq!(sent, expected, "{name}: kernel requests");
                answered.entry(label).or_default().push(name.to_owned());
            }
            Err(reason) => relayed
                .entry(label)
                .or_default()
                .push(format!("{name}: {reason}")),
        }
        fs::remove_dir_all(&root).unwrap();
    }
    fs::remove_dir_all(&host_root).unwrap();
    eprintln!("answered natively: {answered:#?}\nrelayed: {relayed:#?}");
    for route in ["ReleaseHistory", "Profile", "AiUsage"] {
        assert!(
            answered.get(route).is_some_and(|names| !names.is_empty()),
            "{route} has native answers"
        );
    }
    for (route, name) in [
        ("ReleaseHistory", "basic changelog"),
        ("ReleaseHistory", "audit chain"),
        ("ReleaseHistory", "missing sources"),
        ("ReleaseHistory", "locale ro"),
        ("Profile", "time zone UTC"),
        ("Profile", "time zone %2B05:45"),
        ("Profile", "ignored widening query"),
        ("Profile", "unicode project labels"),
        ("AiUsage", "events"),
        ("AiUsage", "iso range"),
        ("AiUsage", "bad limit"),
        // An IANA region, through the native calendar rules (5c4a2eb9c5).
        ("Profile", "time zone US/Eastern"),
        // V8's legacy date forms, read by the native parser.
        ("ReleaseHistory", "audit date \"Jul 8 2026\""),
        ("ReleaseHistory", "audit date \"2026-07-08 12:30:00\""),
        ("AiUsage", "legacy date range"),
    ] {
        assert!(
            answered[route].iter().any(|answered| answered == name),
            "{route} {name} is answered natively"
        );
    }
    // Not relayed since 4573255777: the native route refuses these.
    for (route, name) in [
        ("Profile", "interior parse error"),
    ] {
        assert!(
            relayed[route]
                .iter()
                .any(|relayed| relayed.starts_with(&format!("{name}:"))),
            "{route} {name} relays"
        );
    }
}

#[test]
fn an_unsettled_or_foreign_profile_relays_before_any_kernel_call() {
    let vectors = vectors();
    let vector = &vectors["routes"].as_array().unwrap()[1];
    let environment = HashMap::from([
        ("NODE_ENV", "production"),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", FAKE_KERNEL_HOST),
    ]);
    let config = KernelConfig::from_values(&environment);
    let m = RouteMatch {
        route: NativeRoute::ReleaseHistory,
        legacy_prefix: None,
    };
    let uri: Uri = "/api/codevalanche-desktop/release-history".parse().unwrap();
    let serve = |register: &LiveStateRegister| {
        kernel_client::serve(&m, &session(), &uri, &config, register, SystemTime::now()).err()
    };
    assert_eq!(
        serve(&LiveStateRegister::default()),
        Some("live_state_unsettled")
    );
    // Node resolved a different kernel host than the one the shell configured.
    let foreign = replace_placeholders(&vector["profile"], "/tmp/none", "/elsewhere/kernel-host");
    assert_eq!(serve(&settled(foreign)), Some("profile_non_canonical"));
    let mut other_runtime = replace_placeholders(&vector["profile"], "/tmp/none", FAKE_KERNEL_HOST);
    other_runtime["runtime"]["node"] = json!("v24.19.0");
    assert_eq!(serve(&settled(other_runtime)), Some("icu_out_of_subset"));
    let node_backend = KernelConfig::from_values(&HashMap::from([
        ("NODE_ENV", "production"),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", FAKE_KERNEL_HOST),
        ("CODEVALANCHE_DESKTOP_API_BACKEND", "node"),
    ]));
    let settled_profile = settled(replace_placeholders(
        &vector["profile"],
        "/tmp/none",
        FAKE_KERNEL_HOST,
    ));
    assert_eq!(
        kernel_client::serve(
            &m,
            &session(),
            &uri,
            &node_backend,
            &settled_profile,
            SystemTime::now()
        )
        .err(),
        Some("profile_non_canonical")
    );
}

#[test]
fn a_relative_or_respelled_kernel_host_relays_every_route() {
    let canonical = HashMap::from([
        ("NODE_ENV", "production"),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", FAKE_KERNEL_HOST),
    ]);
    let config = KernelConfig::from_values(&canonical);
    for route in kernel_client::PHASE_2 {
        assert_ne!(config.unservable(route), Some("profile_non_canonical"));
    }
    // Node resolves a relative override against Next's working directory and
    // the shell would spawn it against its own: they need not be one file.
    for host in [
        "codevalanche-native-host",
        "./kernel-host",
        "../kernel-host",
        " ",
    ] {
        let mut environment = canonical.clone();
        environment.insert("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", host);
        let config = KernelConfig::from_values(&environment);
        for route in kernel_client::PHASE_2 {
            assert_eq!(
                config.unservable(route),
                Some("profile_non_canonical"),
                "{host:?} {route:?}"
            );
        }
    }
    // Node reads these through `process.env`, which ignores case on Windows.
    for (key, value) in [
        ("node_env", "development"),
        ("Codevalanche_Service_Mode", "accounts"),
        ("codevalanche_desktop_api_backend", "node"),
        (
            "codevalanche_desktop_kernel_host_path",
            "/elsewhere/kernel-host",
        ),
    ] {
        let mut environment = canonical.clone();
        environment.insert(key, value);
        let config = KernelConfig::from_values(&environment);
        for route in kernel_client::PHASE_2 {
            assert_eq!(
                config.unservable(route),
                Some("profile_non_canonical"),
                "{key} {route:?}"
            );
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

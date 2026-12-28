//! The export route against the recorded answers of the Node route it
//! replaced (a static corpus: the Node route is gone): status, headers and
//! bytes, request by request, with tokens compared by the order they were
//! issued.
use super::*;
use super::super::{FLAG, KERNEL_HOST_PATH, USER_DATA_DIR, WORKING_DIRECTORY};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    sync::atomic::AtomicU64,
};

const FIXTURE: &str = include_str!("../../../tests/fixtures/fn7-l7b/diagnostic-pack-node.json");

struct Scratch(PathBuf);
impl Scratch {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("diag-export-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(path.join("profile")).unwrap();
        Self(path)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn sha(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// The token spelling the oracle writes: `<tN>` by order of first appearance.
fn normalize(text: &str, tokens: &mut Vec<String>) -> String {
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut at = 0;
    while at < bytes.len() {
        let window = bytes.get(at..at + 48);
        let is_token = window.is_some_and(|w| w.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        if is_token {
            let token = &text[at..at + 48];
            let index = tokens.iter().position(|seen| seen == token).unwrap_or_else(|| {
                tokens.push(token.to_owned());
                tokens.len() - 1
            });
            out.push_str(&format!("<t{index}>"));
            at += 48;
        } else {
            let ch = text[at..].chars().next().unwrap();
            out.push(ch);
            at += ch.len_utf8();
        }
    }
    out
}
fn fill(text: &str, tokens: &[String]) -> String {
    let mut out = text.to_owned();
    for (index, token) in tokens.iter().enumerate().rev() {
        out = out.replace(&format!("{{{{t{index}}}}}"), token);
    }
    out
}

fn inputs_for(scratch: &Scratch, extra: &[(String, String)]) -> Inputs {
    let profile = scratch.0.join("profile");
    let mut values: Vec<(String, String)> = vec![
        (FLAG.into(), "1".into()),
        ("NODE_ENV".into(), "production".into()),
        (KERNEL_HOST_PATH.into(), std::env::current_exe().unwrap().to_str().unwrap().into()),
        (WORKING_DIRECTORY.into(), scratch.0.to_str().unwrap().into()),
        (USER_DATA_DIR.into(), profile.to_str().unwrap().into()),
    ];
    values.extend(extra.iter().cloned());
    let map: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    Inputs::from_values(&map).expect("a row for this profile")
}

struct Harness {
    row: DiagnosticPack,
    gate: Arc<Gate>,
    clock: Arc<AtomicU64>,
}
fn harness(inputs: Inputs, facts: HostFacts) -> Harness {
    let clock = Arc::new(AtomicU64::new(1_800_000_000_000));
    let seen = clock.clone();
    let sessions = Arc::new(Sessions::new(move || seen.load(Ordering::SeqCst), random_token));
    let gate = Arc::new(Gate::default());
    let row = DiagnosticPack::with_ports(inputs, sessions, gate.clone(), facts);
    Harness { row, gate, clock }
}

fn check(name: &str, step: usize, answer: &ExtensionResponse, expected: &Value, tokens: &mut Vec<String>) {
    let at = format!("{name} #{step}");
    assert_eq!(u64::from(answer.status), expected["status"].as_u64().unwrap(), "{at}: status");
    let headers: BTreeMap<String, String> = answer.headers.iter().map(|(k, v)| (k.to_lowercase(), v.clone())).collect();
    let wanted: BTreeMap<String, String> = expected["headers"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
        .collect();
    assert_eq!(headers, wanted, "{at}: headers");
    if headers.get("content-type").map(String::as_str) == Some("application/zip") {
        assert_eq!(sha(&answer.body), expected["bodySha256"].as_str().unwrap(), "{at}: zip bytes");
        return;
    }
    let body = normalize(std::str::from_utf8(&answer.body).unwrap(), tokens);
    let wanted = expected["body"].as_str().unwrap();
    if body == wanted {
        assert_eq!(sha(body.as_bytes()), expected["bodySha256"].as_str().unwrap(), "{at}: body hash");
        return;
    }
    // The only difference Node itself has between its two collectors is the
    // order of a preview file's keys (the TS collector writes `truncated`
    // before `contents`, the kernel host after it, and Node relays whichever
    // answered). The shell follows the kernel host; every value is the same.
    let (got, want): (Value, Value) = (serde_json::from_str(&body).unwrap(), serde_json::from_str(wanted).unwrap());
    assert_eq!(got, want, "{at}: body");
    assert!(want["preview"]["files"].is_array(), "{at}: only a preview may differ in key order");
}

#[test]
fn the_registry_keeps_four_snapshots_for_five_minutes_under_their_owner() {
    let clock = Arc::new(AtomicU64::new(1_000));
    let seen = clock.clone();
    let counter = Arc::new(AtomicU64::new(0));
    let next = counter.clone();
    let sessions = Sessions::new(move || seen.load(Ordering::SeqCst), move || format!("t{}", next.fetch_add(1, Ordering::SeqCst)));
    let tokens: Vec<String> = (0..4).map(|n| sessions.prepare("a", format!("p{n}"))).collect();
    assert_eq!(sessions.snapshot("a", &tokens[0]).as_deref(), Some("p0"));
    assert_eq!(sessions.snapshot("b", &tokens[0]), None, "another owner");
    let fifth = sessions.prepare("a", "p4".into());
    assert_eq!(sessions.snapshot("a", &tokens[0]), None, "the oldest was evicted");
    assert_eq!(sessions.snapshot("a", &tokens[1]).as_deref(), Some("p1"));
    assert_eq!(sessions.snapshot("a", &fifth).as_deref(), Some("p4"));
    sessions.discard("b", &fifth);
    assert!(sessions.snapshot("a", &fifth).is_some(), "only the owner discards");
    sessions.discard("a", &fifth);
    assert!(sessions.snapshot("a", &fifth).is_none());
    clock.store(1_000 + 299_999, Ordering::SeqCst);
    assert!(sessions.snapshot("a", &tokens[1]).is_some());
    clock.store(1_000 + 300_000, Ordering::SeqCst);
    assert!(sessions.snapshot("a", &tokens[1]).is_none(), "expired at the boundary");
}

#[test]
fn one_prepare_runs_at_a_time_and_the_gate_reopens() {
    let gate = Gate::default();
    let first = gate.begin().expect("free");
    assert!(gate.begin().is_none());
    drop(first);
    assert!(gate.begin().is_some());
}

#[test]
fn the_row_declares_post_only() {
    let scratch = Scratch::new("methods");
    let row = harness(inputs_for(&scratch, &[]), HostFacts::current()).row;
    assert_eq!(row.methods(), &[("POST", "desktop.settings_write")]);
    assert!(row.matches(super::super::DIAGNOSTIC_PACK));
    assert!(!row.matches("/api/codevalanche-desktop/diagnostic-pack/"));
    assert!(row.max_body(&Method::POST, "desktop.settings_write") > 0);
}

#[test]
fn a_profile_without_a_directory_relays() {
    let scratch = Scratch::new("no-profile");
    let mut inputs = inputs_for(&scratch, &[]);
    inputs.user_data = None;
    let row = harness(inputs, HostFacts::current()).row;
    assert_eq!(row.post("[]", br#"{"action":"prepare"}"#).err(), Some("rust_domain_profile"));
    // A body Node refuses before it looks at the profile is refused the same way.
    assert_eq!(row.post("[]", b"{").unwrap().status, 400);
}

#[test]
fn a_missing_kernel_host_relays_as_nodes_adapter_would_look_elsewhere() {
    let scratch = Scratch::new("no-host");
    let mut inputs = inputs_for(&scratch, &[]);
    inputs.kernel_host = scratch.0.join("absent-host");
    let row = harness(inputs, HostFacts::current()).row;
    assert_eq!(row.post("[]", br#"{"action":"prepare"}"#).err(), Some("rust_domain_host_absent"));
}

#[test]
fn host_facts_carry_the_names_node_uses() {
    let facts = HostFacts::current();
    assert!(["win32", "darwin", "linux"].contains(&facts.platform.as_str()));
    assert!(["x64", "arm64", "ia32"].contains(&facts.arch.as_str()), "{}", facts.arch);
    assert!(!facts.release.is_empty());
}

#[test]
fn export_diagnostic_replies() {
    fn document(answer: DiagnosticReply<'_>) -> Value {
        let response = answer.send();
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(response.headers[0].1, JSON);
        json!({ "status": response.status, "body": body })
    }
    let download = DiagnosticReply::Download(vec![1, 2, 3]).send();
    assert_eq!(download.body, [1, 2, 3]);
    let mime = download.headers.iter().find(|(k, _)| k == "content-type").unwrap();
    let token = "a".repeat(48);
    let sample = json!({
        "prepared": document(DiagnosticReply::Prepared { token: &token, preview: r#"{"files":[{"path":"versions.json"}]}"# }),
        "discarded": document(DiagnosticReply::Discarded),
        "download": { "status": download.status, "type": mime.1 },
        "failed": document(DiagnosticReply::Failed),
        "invalid": document(DiagnosticReply::Invalid { with_issue: false }),
        "invalidJson": document(DiagnosticReply::Invalid { with_issue: true }),
        "busy": document(DiagnosticReply::Busy),
    });
    println!("\nCV_DIAGNOSTIC_REPLIES {sample}");
    let expected: Value = serde_json::from_str(include_str!("../../../contracts/diagnostic-replies.json")).unwrap();
    assert_eq!(sample, expected);
    let raw = DiagnosticReply::Prepared { token: &token, preview: r#"{"text":"\ud800"}"# }.send();
    assert!(std::str::from_utf8(&raw.body).unwrap().contains(r#""text":"\ud800""#));
}

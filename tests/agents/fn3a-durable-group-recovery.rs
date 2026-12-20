//! Group commit (1.1.85.3): a crash in the middle of a native group commit can
//! leave a transaction that covers several events of one run. A downgrade to the
//! TypeScript reader (or an older build) must recover it, not refuse the journal.
use codevalanche_agent_durable_writer::Journal;
use serde_json::{json, Value};
use std::path::Path;

const NOW: &str = "2026-12-17T12:00:00.000Z";
const TX_DOMAIN: &str = "codevalanche-agent-durable-event-transaction-v1";

fn event(seq: u64) -> Value {
    if seq == 1 {
        return json!({"v":1,"runId":"run_group","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"task":"group"}});
    }
    json!({"v":1,"runId":"run_group","seq":seq,"ts":NOW,"kind":"tool.stdout","payloadV":1,
        "payload":{"toolCallId":"call_group","capabilityId":"external_agent.run","providerId":"codex","chunk":format!("piece {seq}\n")}})
}

fn only_lease(root: &Path) -> Value {
    let dir = root.join("leases");
    let entry = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| p.to_string_lossy().ends_with(".lease.json"))
        .unwrap();
    serde_json::from_slice(&std::fs::read(entry).unwrap()).unwrap()
}

/// The journal exactly as a native group commit of events 2..=8 leaves it when
/// the process dies after the anchor moved and before the transaction is removed.
fn crashed_after_group_anchor(root: &Path) -> (Value, Value) {
    let mut journal = Journal::open(root, NOW, "group-owner").unwrap();
    journal.append(&event(1), NOW).unwrap();
    let previous_head = journal.head().clone();
    let lease = only_lease(root);
    let inputs: Vec<_> = (2..=8).map(|seq| (event(seq), NOW.to_owned())).collect();
    assert!(journal.append_batch(&inputs).iter().all(Result::is_ok));
    let next_head = journal.head().clone();
    let grant = json!({"ownerId":lease["ownerId"],"previousOwnerId":lease["ownerId"],"acquiredAt":lease["acquiredAt"],
        "heartbeatAt":lease["heartbeatAt"],"expiresAt":lease["expiresAt"],"previousHeartbeatAt":lease["heartbeatAt"],
        "previousExpiresAt":lease["expiresAt"],"reason":"renewed"});
    let mut tx = json!({"v":1,"previousHead":previous_head,"nextHead":next_head,"runId":"run_group",
        "leaseGrant":grant,"previousLease":lease,"releaseLeaseOnCommit":false});
    tx["mac"] = json!(journal.record_verifier().sign(TX_DOMAIN, &tx));
    drop(journal);
    std::fs::write(
        root.join("events.transaction.json"),
        format!("{}\n", serde_json::to_string_pretty(&tx).unwrap()),
    )
    .unwrap();
    (previous_head, next_head)
}

fn typescript(input: Value) -> Value {
    use std::io::Write;
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap();
    let node = std::env::var_os("FN3A_NODE_EXE")
        .or_else(|| std::env::var_os("FN3A_NODE"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            let local = repo.join(".fn3a-tools/node-v24.18.1-win-x64/node.exe");
            if local.is_file() { local } else { std::path::PathBuf::from("node") }
        });
    let version = std::process::Command::new(&node).arg("--version").output().expect("Node 24.18.1 is required");
    assert_eq!(String::from_utf8_lossy(&version.stdout).trim(), "v24.18.1");
    let mut child = std::process::Command::new(node)
        .arg(repo.join("tests/agents/fn3a-durable-group-recovery-reference.mts"))
        .current_dir(repo)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input.to_string().as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap()
}

#[test]
fn native_recovery_keeps_a_whole_group_left_by_a_crash() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("journal");
    let (_, next) = crashed_after_group_anchor(&root);
    let mut reopened = Journal::open(&root, NOW, "group-owner").unwrap();
    assert_eq!(reopened.head(), &next);
    assert!(!root.join("events.transaction.json").exists());
    assert_eq!(reopened.verified_events().unwrap().len(), 8);
}

#[test]
fn typescript_recovery_accepts_a_native_group_transaction() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("journal");
    let (_, next) = crashed_after_group_anchor(&root);
    let answer = typescript(json!({"root": root}));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["eventCount"], next["eventCount"]);
    assert_eq!(answer["transactionLeft"], false);
    // The native writer continues on what TypeScript recovered.
    let mut reopened = Journal::open(&root, NOW, "group-owner").unwrap();
    assert_eq!(reopened.verified_events().unwrap().len(), 8);
    reopened.append(&event(9), NOW).unwrap();
}

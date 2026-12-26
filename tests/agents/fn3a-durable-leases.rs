use codevalanche_agent_durable_writer::worker_leases::{valid_snapshot, WorkerLeases};
use serde_json::json;
const NOW: &str = "2026-10-28T15:00:00.000Z";
#[test]
fn claims_refreshes_releases_same_owner_and_refuses_superseded_token() {
    let tmp = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(tmp.path()).unwrap();
    let claimed = leases
        .claim("run_test", " owner ", " runtime ", NOW)
        .unwrap();
    assert!(valid_snapshot(&claimed));
    assert_eq!(claimed["processId"], std::process::id());
    assert_eq!(claimed["processScope"], "shared_runtime");
    assert_eq!(claimed["ownerId"], "owner");
    assert_eq!(claimed["expiresAt"], "2026-10-28T15:00:02.000Z");
    assert_eq!(
        leases
            .refresh(&claimed, "2026-10-28T15:00:00.500Z")
            .unwrap(),
        "refreshed"
    );
    let disk: serde_json::Value =
        serde_json::from_slice(&std::fs::read(leases.path("run_test").unwrap()).unwrap()).unwrap();
    assert_eq!(disk["acquiredAt"], NOW);
    assert_eq!(disk["heartbeatAt"], "2026-10-28T15:00:00.500Z");
    let mut foreign = claimed.clone();
    foreign["token"] = json!("f".repeat(36));
    assert_eq!(leases.release(&foreign).unwrap(), "superseded");
    assert_eq!(leases.release(&claimed).unwrap(), "released");
    assert_eq!(leases.release(&claimed).unwrap(), "missing");
    assert!(!leases.path("run_test").unwrap().exists());
}
#[test]
fn claim_fails_closed_for_live_expired_or_corrupt_owners_and_self_identity_only() {
    let tmp = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(tmp.path()).unwrap();
    let snapshot = leases.claim("run_live", "owner", "runtime", NOW).unwrap();
    assert_eq!(
        leases
            .claim("run_live", "other", "runtime", NOW)
            .unwrap_err(),
        "run_worker_lease_held:run_live"
    );
    std::fs::write(leases.path("run_unknown").unwrap(), "broken").unwrap();
    assert_eq!(
        leases
            .claim("run_unknown", "owner", "runtime", NOW)
            .unwrap_err(),
        "run_worker_lease_held:run_unknown"
    );
    assert_eq!(
        leases.refresh(&json!({}), NOW).unwrap_err(),
        "run_worker_process_identity_unavailable"
    );
    let mut other = snapshot.clone();
    other["processId"] = json!(99999999);
    assert_eq!(
        leases.release(&other).unwrap_err(),
        "run_worker_process_identity_unavailable"
    );
    assert!(leases.path("../escape").is_err());
    assert!(leases.claim("run", " ", "runtime", NOW).is_err());
}

fn reference(input: serde_json::Value) -> serde_json::Value {
    use std::io::Write;
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .unwrap();
    let node = std::env::var_os("FN3A_NODE_EXE")
        .or_else(|| std::env::var_os("FN3A_NODE"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            let local = root.join(".fn3a-tools/node-v24.24.0-win-x64/node.exe");
            if local.is_file() {
                local
            } else {
                std::path::PathBuf::from("node")
            }
        });
    let version = std::process::Command::new(&node)
        .arg("--version")
        .output()
        .expect("Node 24.24.0 is required");
    assert_eq!(String::from_utf8_lossy(&version.stdout).trim(), "v24.24.0");
    let mut child = std::process::Command::new(node)
        .arg(root.join("tests/agents/fn3a-durable-leases-reference.mts"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}
#[test]
fn unchanged_typescript_reads_refreshes_and_releases_native_snapshot_and_native_continues_ts_snapshot(
) {
    let tmp = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(tmp.path()).unwrap();
    let native = leases
        .claim("native", "rust-owner", "rust-runtime", NOW)
        .unwrap();
    let inspected = reference(
        json!({"action":"inspect","root":tmp.path(),"runId":"native","snapshot":native,"now":NOW}),
    );
    assert_eq!(inspected["ok"], true);
    assert_eq!(inspected["result"]["valid"], true);
    assert_eq!(inspected["result"]["liveness"], "live");
    assert_eq!(inspected["result"]["fingerprint"], leases.fingerprint());
    assert_eq!(
        reference(json!({"action":"refresh","root":tmp.path(),"snapshot":native}))["result"],
        "refreshed"
    );
    let disk: serde_json::Value =
        serde_json::from_slice(&std::fs::read(leases.path("native").unwrap()).unwrap()).unwrap();
    assert_eq!(disk["token"], native["token"]);
    assert_eq!(disk["acquiredAt"], native["acquiredAt"]);
    assert_eq!(leases.refresh(&native, NOW).unwrap(), "refreshed");
    assert_eq!(
        reference(json!({"action":"release","root":tmp.path(),"snapshot":native}))["result"],
        "released"
    );
    let ts = reference(json!({"action":"claim","root":tmp.path(),"runId":"typescript"}));
    assert_eq!(ts["ok"], true);
    let ts = &ts["result"];
    assert!(valid_snapshot(ts));
    assert_eq!(ts["processId"], std::process::id());
    assert_eq!(ts["processStartFingerprint"], leases.fingerprint());
    assert_eq!(leases.refresh(ts, NOW).unwrap(), "refreshed");
    assert_eq!(leases.release(ts).unwrap(), "released");
}
#[test]
fn snapshot_validation_and_four_way_liveness_match_unchanged_typescript_on_same_files() {
    let tmp = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(tmp.path()).unwrap();
    let snapshot = leases.claim("validation", "owner", "runtime", NOW).unwrap();
    let mut variants = vec![
        snapshot.clone(),
        serde_json::Value::Null,
        json!([]),
        json!({}),
    ];
    for (key, value) in [
        ("extra", json!(true)),
        ("v", json!(2)),
        ("processId", json!(0)),
        ("processId", json!(9_007_199_254_740_992u64)),
        ("processScope", json!("other")),
        ("token", json!("bad")),
        ("processStartFingerprint", json!("A".repeat(64))),
        ("acquiredAt", json!("2026-10-28T15:00:00Z")),
        ("ownerId", json!("")),
        ("ownerId", json!(" ")),
    ] {
        let mut v = snapshot.clone();
        v[key] = value;
        variants.push(v);
    }
    let mut legacy = snapshot.clone();
    legacy.as_object_mut().unwrap().shift_remove("processScope");
    variants.push(legacy);
    let expected = reference(json!({"action":"validate","snapshots":variants}));
    assert_eq!(
        expected["result"],
        json!(variants.iter().map(valid_snapshot).collect::<Vec<_>>())
    );
    let mut cases = vec![("missing", None), ("unknown", Some(json!({})))];
    let mut expired_live = snapshot.clone();
    expired_live["expiresAt"] = json!(NOW);
    cases.push(("live", Some(expired_live)));
    let mut dead = snapshot.clone();
    dead["processId"] = json!(99999999);
    dead["expiresAt"] = json!(NOW);
    cases.push(("dead", Some(dead.clone())));
    let mut recycled = dead.clone();
    recycled["processId"] = json!(std::process::id());
    recycled["processStartFingerprint"] = json!("f".repeat(64));
    cases.push(("dead", Some(recycled)));
    let mut future = dead.clone();
    future["expiresAt"] = json!("2099-01-01T00:00:00.000Z");
    cases.push(("live", Some(future)));
    let mut inaccessible = dead;
    inaccessible["processId"] = json!(9_007_199_254_740_991u64);
    cases.push(("unknown", Some(inaccessible)));
    for (expected, snapshot) in cases {
        let path = leases.path("classification").unwrap();
        if let Some(ref snapshot) = snapshot {
            std::fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
        } else {
            let _ = std::fs::remove_file(&path);
        }
        let observed = reference(
            json!({"action":"inspect","root":tmp.path(),"runId":"classification","snapshot":snapshot,"now":NOW}),
        );
        assert_eq!(observed["result"]["liveness"], expected);
        assert_eq!(leases.liveness("classification", NOW).unwrap(), expected);
        let before = std::fs::read(&path).ok();
        let claim = leases.claim("classification", "next-owner", "next-runtime", NOW);
        if expected == "live" || expected == "unknown" {
            assert_eq!(claim.unwrap_err(), "run_worker_lease_held:classification");
            assert_eq!(std::fs::read(&path).ok(), before);
        } else {
            assert!(valid_snapshot(&claim.unwrap()));
        }
    }
}

#[test]
fn writer_lease_command_receipts_errors_and_ownership_fences_match_protocol() {
    let tmp = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(tmp.path()).unwrap();
    let claim = json!({"op":"lease-claim","runId":"commands","runtimeIdentity":{"ownerId":"owner","runtimeInstanceId":"runtime"}});
    let snapshot = leases.command(&claim, NOW).unwrap();
    let held = leases.command(&claim, NOW).unwrap_err();
    assert_eq!(held.code, "durable_writer_lease_held");
    assert_eq!(held.outcome, "not_submitted");
    let mut invalid = claim.clone();
    invalid["runId"] = json!("../escape");
    assert_eq!(
        leases.command(&invalid, NOW).unwrap_err().code,
        "durable_writer_input_invalid"
    );
    assert_eq!(
        leases
            .command(&json!({"op":"lease-refresh","expected":{}}), NOW)
            .unwrap_err()
            .code,
        "durable_writer_lease_identity_refused"
    );
    assert_eq!(
        leases
            .command(&json!({"op":"lease-refresh","expected":snapshot}), NOW)
            .unwrap(),
        json!({"kind":"lease","status":"refreshed"})
    );
    let mut foreign = snapshot.clone();
    foreign["ownerId"] = json!("different");
    assert_eq!(
        leases
            .command(&json!({"op":"lease-release","expected":foreign}), NOW)
            .unwrap(),
        json!({"kind":"lease","status":"superseded"})
    );
    let path = leases.path("commands").unwrap();
    std::fs::write(&path, "broken").unwrap();
    let failed = leases
        .command(&json!({"op":"lease-release","expected":snapshot}), NOW)
        .unwrap_err();
    assert_eq!(failed.code, "durable_writer_lease_failed");
    assert_eq!(failed.outcome, "unknown");
    std::fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
    assert_eq!(
        leases
            .command(&json!({"op":"lease-release","expected":snapshot}), NOW)
            .unwrap(),
        json!({"kind":"lease","status":"released"})
    );
    assert_eq!(
        leases
            .command(&json!({"op":"lease-refresh","expected":snapshot}), NOW)
            .unwrap(),
        json!({"kind":"lease","status":"missing"})
    );
    assert!(WorkerLeases::for_execution(tmp.path(), 99999999, leases.fingerprint()).is_err());
    assert!(WorkerLeases::for_execution(tmp.path(), std::process::id(), &"f".repeat(64)).is_err());
}

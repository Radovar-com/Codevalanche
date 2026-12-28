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

/// A lease as every version of the app has written it, for a process that lives now.
fn written_by_another_version(leases: &WorkerLeases, run: &str) -> serde_json::Value {
    json!({"v":1,"runId":run,"ownerId":"other-owner","runtimeInstanceId":"other-runtime",
        "processId":std::process::id(),"processScope":"shared_runtime","processStartFingerprint":leases.fingerprint(),
        "token":"0f1e2d3c-4b5a-4978-8765-43210fedcba9","acquiredAt":NOW,"heartbeatAt":NOW,"expiresAt":"2026-10-28T15:00:02.000Z"})
}
#[test]
fn a_lease_of_another_version_is_read_refreshed_and_released_and_ours_has_the_same_form() {
    let tmp = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(tmp.path()).unwrap();
    let native = leases.claim("native", "rust-owner", "rust-runtime", NOW).unwrap();
    let other = written_by_another_version(&leases, "other");
    let keys = |lease: &serde_json::Value| {
        lease.as_object().unwrap().keys().cloned().collect::<std::collections::BTreeSet<_>>()
    };
    assert_eq!(keys(&native), keys(&other), "an extra or missing field makes the other version refuse the lease");
    assert_eq!(native["token"].as_str().unwrap().len(), 36);
    assert!(valid_snapshot(&other));
    let path = leases.path("other").unwrap();
    std::fs::write(&path, serde_json::to_vec_pretty(&other).unwrap()).unwrap();
    assert_eq!(leases.liveness("other", NOW).unwrap(), "live");
    assert_eq!(leases.claim("other", "owner", "runtime", NOW).unwrap_err(), "run_worker_lease_held:other");
    assert_eq!(leases.refresh(&other, "2026-10-28T15:00:01.000Z").unwrap(), "refreshed");
    let disk: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!((&disk["token"], &disk["acquiredAt"]), (&other["token"], &other["acquiredAt"]));
    assert_eq!(disk["expiresAt"], "2026-10-28T15:00:03.000Z");
    assert_eq!(leases.release(&other).unwrap(), "released");
    assert!(!path.exists());
}
#[test]
fn snapshot_validation_and_four_way_liveness_stay_as_every_version_reads_them() {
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
    // Only the lease itself, a blank but present owner and the form without a scope are read.
    let mut expected = vec![false; variants.len()];
    for (index, variant) in variants.iter().enumerate() {
        expected[index] = *variant == snapshot || variant["ownerId"] == " " || index == variants.len() - 1;
    }
    assert_eq!(variants.iter().map(valid_snapshot).collect::<Vec<_>>(), expected);
    assert_eq!(expected.iter().filter(|read| **read).count(), 3);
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

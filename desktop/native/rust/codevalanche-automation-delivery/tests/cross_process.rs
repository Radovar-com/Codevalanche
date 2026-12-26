use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Barrier};
use std::thread;

use serde_json::{json, Value};

fn temp_root(label: &str) -> PathBuf {
    // Two tests can ask in the same tick of the clock.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let root = std::env::temp_dir().join(format!(
        "codevalanche-automation-delivery-{label}-{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    fs::create_dir_all(&root).unwrap();
    root
}

fn invoke(root: &PathBuf, request: Value) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-automation-delivery-host"))
        .arg("--state-root")
        .arg(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn host");
    writeln!(child.stdin.take().unwrap(), "{request}").unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("one response")
}

fn upsert_request() -> Value {
    json!({
        "protocolVersion": 1,
        "requestId": "upsert",
        "operation": {
            "type": "upsert_authority",
            "mode": "disabled",
            "projection": {
                "authorityId": format!("adv1:{}:atm_race", "b".repeat(64)),
                "automationId": "atm_race",
                "workspaceRootDigest": "b".repeat(64),
                "revision": 1,
                "fingerprint": "f".repeat(64),
                "createdAtMs": 0,
                "enabled": true,
                "timeZone": "UTC",
                "schedule": null,
                "misfirePolicy": "skip",
                "retryPolicy": {"strategy":"none","maxAttempts":1,"baseDelayMs":1000,"maxDelayMs":1000,"retryCanceled":false},
                "cooldownUntilMs": null,
                "definitionFingerprint": "d".repeat(64)
            },
            "legacyRunningRunIds": []
        }
    })
}

#[test]
fn two_hosts_racing_one_manual_operation_produce_one_active_lease() {
    let root = temp_root("race");
    let upsert = invoke(&root, upsert_request());
    assert_eq!(upsert["type"], "result");
    let activate = invoke(
        &root,
        json!({
            "protocolVersion":1,"requestId":"activate",
            "operation":{"type":"activate_authority","authorityId":format!("adv1:{}:atm_race", "b".repeat(64)),"fingerprint":"f".repeat(64),"reconciledLegacyRunIds":[]}
        }),
    );
    assert_eq!(activate["type"], "result");

    let barrier = Arc::new(Barrier::new(3));
    let mut joins = Vec::new();
    for owner in ["owner-a", "owner-b"] {
        let root = root.clone();
        let barrier = barrier.clone();
        joins.push(thread::spawn(move || {
            barrier.wait();
            invoke(&root, json!({
                "protocolVersion":1,"requestId":owner,
                "operation":{"type":"claim_manual","authorityId":format!("adv1:{}:atm_race", "b".repeat(64)),"fingerprint":"f".repeat(64),"leaseOwnerId":owner,"manualOfRunId":null}
            }))
        }));
    }
    barrier.wait();
    let responses: Vec<Value> = joins.into_iter().map(|join| join.join().unwrap()).collect();
    assert_eq!(
        responses
            .iter()
            .filter(|value| value["type"] == "result")
            .count(),
        1
    );
    assert_eq!(
        responses
            .iter()
            .filter(|value| value["code"] == "active_lease_exists")
            .count(),
        1,
        "responses: {responses:?}"
    );
    let state: Value =
        serde_json::from_slice(&fs::read(root.join("authority-v1.json")).unwrap()).unwrap();
    assert!(state["active"].is_object());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn projection_read_is_a_durable_peek_and_only_exact_ack_advances_it() {
    let root = temp_root("projection-read");
    assert_eq!(invoke(&root, upsert_request())["type"], "result");
    assert_eq!(
        invoke(
            &root,
            json!({
                "protocolVersion":1,"requestId":"activate",
                "operation":{"type":"activate_authority","authorityId":format!("adv1:{}:atm_race", "b".repeat(64)),"fingerprint":"f".repeat(64),"reconciledLegacyRunIds":[]}
            }),
        )["type"],
        "result"
    );
    assert_eq!(
        invoke(
            &root,
            json!({
                "protocolVersion":1,"requestId":"claim",
                "operation":{"type":"claim_manual","authorityId":format!("adv1:{}:atm_race", "b".repeat(64)),"fingerprint":"f".repeat(64),"leaseOwnerId":"owner-a","manualOfRunId":null}
            }),
        )["type"],
        "result"
    );

    let first = invoke(
        &root,
        json!({"protocolVersion":1,"requestId":"read-1","operation":{"type":"peek_projection"}}),
    );
    assert_eq!(first["result"]["kind"], "projection_peeked");
    assert_eq!(first["result"]["projection"]["kind"], "delivery_claimed");
    let projection_id = first["result"]["projection"]["projectionId"]
        .as_str()
        .expect("projection id")
        .to_owned();
    let second = invoke(
        &root,
        json!({"protocolVersion":1,"requestId":"read-2","operation":{"type":"peek_projection"}}),
    );
    assert_eq!(
        second["result"]["projection"],
        first["result"]["projection"]
    );

    let wrong_ack = invoke(
        &root,
        json!({"protocolVersion":1,"requestId":"wrong-ack","operation":{"type":"ack_projection","projectionId":"aproj1_000000000000000000000000_999"}}),
    );
    assert_eq!(wrong_ack["code"], "projection_not_found");
    let after_wrong_ack = invoke(
        &root,
        json!({"protocolVersion":1,"requestId":"read-3","operation":{"type":"peek_projection"}}),
    );
    assert_eq!(
        after_wrong_ack["result"]["projection"],
        first["result"]["projection"]
    );

    let exact_ack = invoke(
        &root,
        json!({"protocolVersion":1,"requestId":"exact-ack","operation":{"type":"ack_projection","projectionId":projection_id}}),
    );
    assert_eq!(exact_ack["result"]["kind"], "projection_acknowledged");
    let empty = invoke(
        &root,
        json!({"protocolVersion":1,"requestId":"read-empty","operation":{"type":"peek_projection"}}),
    );
    assert_eq!(empty["result"]["projection"], Value::Null);
    let _ = fs::remove_dir_all(root);
}

/// Two app instances on one PC share one state root. They race `claim_due`
/// on the same elapsed hourly occurrence: the OS file lock plus the persisted
/// schedule high-water mark must hand it to exactly one of them, and nobody
/// gets it again afterwards.
#[test]
fn two_hosts_racing_one_scheduled_occurrence_deliver_it_exactly_once() {
    let root = temp_root("schedule-race");
    let authority_id = format!("adv1:{}:atm_sched", "c".repeat(64));
    let mut upsert = upsert_request();
    upsert["operation"]["projection"]["authorityId"] = json!(authority_id);
    upsert["operation"]["projection"]["automationId"] = json!("atm_sched");
    upsert["operation"]["projection"]["workspaceRootDigest"] = json!("c".repeat(64));
    upsert["operation"]["projection"]["misfirePolicy"] = json!("run_once");
    upsert["operation"]["projection"]["schedule"] =
        json!({"preset":"hourly","hour":0,"minute":0,"weekday":null});
    assert_eq!(invoke(&root, upsert)["type"], "result");
    let activate = invoke(
        &root,
        json!({
            "protocolVersion":1,"requestId":"activate",
            "operation":{"type":"activate_authority","authorityId":authority_id,"fingerprint":"f".repeat(64),"reconciledLegacyRunIds":[]}
        }),
    );
    assert_eq!(activate["type"], "result");
    // Activation owes no slot older than itself. Rewind the persisted
    // high-water mark (as if the app had been closed for a while) so the
    // newest hourly occurrence is due right now for every racer.
    let state_path = root.join("authority-v1.json");
    let mut state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    state["authorities"][&authority_id]["scheduledThroughMs"] = json!(0);
    fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();

    let barrier = Arc::new(Barrier::new(3));
    let mut joins = Vec::new();
    for owner in ["instance-a", "instance-b"] {
        let root = root.clone();
        let barrier = barrier.clone();
        let authority_id = authority_id.clone();
        joins.push(thread::spawn(move || {
            barrier.wait();
            invoke(&root, json!({
                "protocolVersion":1,"requestId":owner,
                "operation":{"type":"claim_due","authorityId":authority_id,"fingerprint":"f".repeat(64),"leaseOwnerId":owner}
            }))
        }));
    }
    barrier.wait();
    let responses: Vec<Value> = joins.into_iter().map(|join| join.join().unwrap()).collect();
    let claimed: Vec<&Value> = responses
        .iter()
        .filter(|value| value["result"]["kind"] == "delivery_claimed")
        .collect();
    assert_eq!(claimed.len(), 1, "{responses:#?}");
    // A loser either finds the occurrence already consumed, or is refused
    // (a later clock already committed, or the lock was busy on a loaded
    // machine); no refusal ever runs it.
    for other in responses
        .iter()
        .filter(|value| value["result"]["kind"] != "delivery_claimed")
    {
        let consumed = other["type"] == "result" && other["result"]["kind"] == "no_due";
        let refused = other["type"] == "refusal"
            && (other["code"] == "clock_regressed" || other["code"] == "lock_timeout");
        assert!(consumed || refused, "{other:#?}");
    }
    let state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(
        state["active"]["leaseOwnerId"], claimed[0]["result"]["lease"]["leaseOwnerId"],
        "{state:#?}"
    );
    let again = invoke(&root, json!({
        "protocolVersion":1,"requestId":"late",
        "operation":{"type":"claim_due","authorityId":authority_id,"fingerprint":"f".repeat(64),"leaseOwnerId":"instance-late"}
    }));
    assert_ne!(again["result"]["kind"], "delivery_claimed", "{again:#?}");
    let _ = fs::remove_dir_all(root);
}

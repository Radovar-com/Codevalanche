use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use codevalanche_automation_delivery::{MAX_FRAME_BYTES, PROTOCOL_VERSION};
use serde_json::{json, Value};

fn temp_root() -> PathBuf {
    // Two tests can ask in the same tick of the clock.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let root = std::env::temp_dir().join(format!(
        "codevalanche-automation-protocol-{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&root).unwrap();
    root
}

fn invoke(root: &Path, request: Value) -> Value {
    let mut frame = serde_json::to_vec(&request).unwrap();
    frame.push(b'\n');
    let root_string = root.to_string_lossy().into_owned();
    let (code, stdout, stderr) = run(Some(&frame), &["--state-root", &root_string]);
    assert_eq!(code, 0, "{}", String::from_utf8_lossy(&stderr));
    serde_json::from_slice(&stdout).expect("one typed response")
}

fn run(frame: Option<&[u8]>, args: &[&str]) -> (i32, Vec<u8>, Vec<u8>) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-automation-delivery-host"))
        .args(args)
        .stdin(if frame.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(frame) = frame {
        child.stdin.take().unwrap().write_all(frame).unwrap();
    }
    let output = child.wait_with_output().unwrap();
    (
        output.status.code().unwrap_or(-1),
        output.stdout,
        output.stderr,
    )
}

#[test]
fn malformed_and_oversized_frames_are_typed_refusals_and_never_mutate_state() {
    let root = temp_root();
    let root_string = root.to_string_lossy().into_owned();
    for frame in [b"not-json\n".to_vec(), vec![b'x'; MAX_FRAME_BYTES + 1]] {
        let (code, stdout, _) = run(Some(&frame), &["--state-root", &root_string]);
        assert_eq!(code, 2);
        let response: Value = serde_json::from_slice(&stdout).expect("typed response");
        assert_eq!(response["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(response["type"], "refusal");
    }
    assert!(!root.join("authority-v1.json").exists());
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn state_root_must_be_an_absolute_launch_argument() {
    let (code, stdout, _) = run(
        None,
        &["--state-root", "relative-state"],
    );
    assert_eq!(code, 2);
    let response: Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(response["code"], "state_root_invalid");
}

#[test]
fn run_reference_queries_are_bounded_and_read_only() {
    let root = temp_root();
    let authority_id = format!("adv1:{}:atm_run_refs", "a".repeat(64));
    let response = invoke(&root, json!({"protocolVersion":1,"requestId":"run-refs","operation":{
        "type":"run_references","authorityId":authority_id,"runIds":(0..256).map(|i|format!("candidate_{i}")).collect::<Vec<_>>()
    }}));
    assert_eq!(response["type"], "result");
    assert_eq!(response["result"]["kind"], "run_references");
    assert_eq!(response["result"]["referencedRunIds"], json!([]));
    assert_eq!(response["result"]["authorityPresent"], false);
    assert_eq!(response["result"]["stateEpoch"].as_str().unwrap().len(), 24);
    assert!(!root.join("authority-v1.json").exists());
    let response = invoke(&root, json!({"protocolVersion":1,"requestId":"over-bound","operation":{
        "type":"run_references","authorityId":authority_id,"runIds":vec!["candidate";257]
    }}));
    assert_eq!(response["code"], "run_reference_candidates_invalid");
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn definition_store_identity_is_read_only_stable_on_reset_and_distinct_for_parallel_roots() {
    let root = temp_root();
    let other = temp_root();
    let authority_id = format!("adv1:{}:atm_store", "a".repeat(64));
    let request = json!({"protocolVersion":1,"requestId":"store","operation":{
        "type":"definition_references","authorityId":authority_id,"definitionFingerprints":[]
    }});
    let first = invoke(&root, request.clone());
    let again = invoke(&root, request.clone());
    let parallel = invoke(&other, request);
    assert_eq!(first["result"]["storeId"], again["result"]["storeId"]);
    assert_ne!(first["result"]["storeId"], parallel["result"]["storeId"]);
    assert_eq!(first["result"]["storeId"].as_str().unwrap().len(), 24);
    assert!(!root.join("authority-v1.json").exists());
    assert!(!other.join("authority-v1.json").exists());
    let _ = std::fs::remove_dir_all(root);
    let _ = std::fs::remove_dir_all(other);
}

#[test]
fn definition_reference_queries_are_bounded_and_do_not_mutate_the_clock() {
    let root = temp_root();
    let authority_id = format!("adv1:{}:atm_refs", "a".repeat(64));
    let response = invoke(&root, json!({
        "protocolVersion": 1, "requestId": "refs", "operation": {
            "type": "definition_references", "authorityId": authority_id,
            "definitionFingerprints": (0..256).map(|value| format!("{value:064x}")).collect::<Vec<_>>()
        }
    }));
    assert_eq!(response["result"]["kind"], "definition_references");
    assert!(response["result"]["currentRevision"].is_null());
    assert_eq!(response["result"]["referencedFingerprints"], json!([]));
    for candidates in [vec!["b".repeat(64); 257], vec!["invalid".into()]] {
        let rejected = invoke(&root, json!({
            "protocolVersion": 1, "requestId": "bad-refs", "operation": {
                "type": "definition_references", "authorityId": authority_id,
                "definitionFingerprints": candidates
            }
        }));
        assert_eq!(rejected["type"], "refusal");
        assert_eq!(rejected["code"], "definition_fingerprint_invalid");
    }
    let snapshot = invoke(&root, json!({ "protocolVersion": 1, "requestId": "snapshot", "operation": { "type": "snapshot" } }));
    assert_eq!(snapshot["result"]["clockHighWaterMs"], 0);
    assert!(!root.join("authority-v1.json").exists());
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn peek_projection_returns_only_the_oldest_event_and_ack_remains_separate() {
    let root = temp_root();
    let authority_id = format!("adv1:{}:atm_peek", "d".repeat(64));
    let upsert = invoke(
        &root,
        json!({
            "protocolVersion": 1,
            "requestId": "upsert",
            "operation": {
                "type": "upsert_authority",
                "mode": "disabled",
                "projection": {
                    "authorityId": authority_id,
                    "automationId": "atm_peek",
                    "workspaceRootDigest": "d".repeat(64),
                    "revision": 1,
                    "fingerprint": "f".repeat(64),
                    "createdAtMs": 0,
                    "enabled": true,
                    "timeZone": "UTC",
                    "schedule": null,
                    "misfirePolicy": "skip",
                    "retryPolicy": {"strategy":"none","maxAttempts":1,"baseDelayMs":1000,"maxDelayMs":1000,"retryCanceled":false},
                    "cooldownUntilMs": null,
                    "definitionFingerprint": "e".repeat(64)
                },
                "legacyRunningRunIds": []
            }
        }),
    );
    assert_eq!(upsert["type"], "result");
    assert_eq!(upsert["result"]["activationRequired"], true);
    assert_eq!(
        invoke(
            &root,
            json!({
                "protocolVersion":1,
                "requestId":"activate",
                "operation":{"type":"activate_authority","authorityId":authority_id,"fingerprint":"f".repeat(64),"reconciledLegacyRunIds":[]}
            }),
        )["type"],
        "result"
    );
    let claim = invoke(
        &root,
        json!({
            "protocolVersion":1,
            "requestId":"claim",
            "operation":{"type":"claim_manual","authorityId":authority_id,"fingerprint":"f".repeat(64),"leaseOwnerId":"owner-peek","manualOfRunId":null}
        }),
    );
    assert_eq!(claim["type"], "result");

    let before_peek = std::fs::read(root.join("authority-v1.json")).unwrap();
    let peek = invoke(
        &root,
        json!({"protocolVersion":1,"requestId":"peek","operation":{"type":"peek_projection"}}),
    );
    assert_eq!(peek["result"]["kind"], "projection_peeked");
    assert_eq!(peek["result"]["projection"]["kind"], "delivery_claimed");
    assert_eq!(
        peek["result"]["projection"]["lease"],
        claim["result"]["lease"]
    );
    assert_eq!(
        std::fs::read(root.join("authority-v1.json")).unwrap(),
        before_peek,
        "peek must not acknowledge or mutate the durable outbox"
    );

    let projection_id = peek["result"]["projection"]["projectionId"]
        .as_str()
        .unwrap();
    assert_eq!(
        invoke(
            &root,
            json!({"protocolVersion":1,"requestId":"ack","operation":{"type":"ack_projection","projectionId":projection_id}}),
        )["result"]["kind"],
        "projection_acknowledged"
    );
    let empty = invoke(
        &root,
        json!({"protocolVersion":1,"requestId":"peek-empty","operation":{"type":"peek_projection"}}),
    );
    assert!(empty["result"]["projection"].is_null());

    let identical = invoke(
        &root,
        json!({
            "protocolVersion": 1,
            "requestId": "upsert-identical",
            "operation": {
                "type": "upsert_authority",
                "mode": "disabled",
                "projection": {
                    "authorityId": authority_id,
                    "automationId": "atm_peek",
                    "workspaceRootDigest": "d".repeat(64),
                    "revision": 1,
                    "fingerprint": "f".repeat(64),
                    "createdAtMs": 0,
                    "enabled": true,
                    "timeZone": "UTC",
                    "schedule": null,
                    "misfirePolicy": "skip",
                    "retryPolicy": {"strategy":"none","maxAttempts":1,"baseDelayMs":1000,"maxDelayMs":1000,"retryCanceled":false},
                    "cooldownUntilMs": null,
                    "definitionFingerprint": "e".repeat(64)
                },
                "legacyRunningRunIds": []
            }
        }),
    );
    assert_eq!(identical["result"]["activationRequired"], false);
    let _ = std::fs::remove_dir_all(root);
}

fn retire_projection(authority_id: &str, automation_id: &str) -> Value {
    json!({
        "authorityId": authority_id,
        "automationId": automation_id,
        "workspaceRootDigest": "c".repeat(64),
        "revision": 1,
        "fingerprint": "f".repeat(64),
        "createdAtMs": 0,
        "enabled": true,
        "timeZone": "UTC",
        "schedule": null,
        "misfirePolicy": "skip",
        "retryPolicy": {"strategy":"none","maxAttempts":1,"baseDelayMs":1000,"maxDelayMs":1000,"retryCanceled":false},
        "cooldownUntilMs": null,
        "definitionFingerprint": "e".repeat(64)
    })
}

#[test]
fn retire_authority_removes_the_entry_and_its_unacknowledged_events_durably() {
    let root = temp_root();
    let gone = format!("adv1:{}:atm_gone", "c".repeat(64));
    let kept = format!("adv1:{}:atm_kept", "c".repeat(64));
    for (id, automation) in [(&gone, "atm_gone"), (&kept, "atm_kept")] {
        let upsert = invoke(&root, json!({"protocolVersion":1,"requestId":"upsert","operation":{
            "type":"upsert_authority","mode":"disabled","projection":retire_projection(id, automation),"legacyRunningRunIds":[]
        }}));
        assert_eq!(upsert["type"], "result");
        let activate = invoke(&root, json!({"protocolVersion":1,"requestId":"activate","operation":{
            "type":"activate_authority","authorityId":id,"fingerprint":"f".repeat(64),"reconciledLegacyRunIds":[]
        }}));
        assert_eq!(activate["type"], "result");
    }
    let claim = invoke(&root, json!({"protocolVersion":1,"requestId":"claim","operation":{
        "type":"claim_manual","authorityId":gone,"fingerprint":"f".repeat(64),"leaseOwnerId":"owner-retire","manualOfRunId":null
    }}));
    let claim_id = claim["result"]["lease"]["claimId"].as_str().unwrap().to_owned();
    let retire = json!({"protocolVersion":1,"requestId":"retire","operation":{
        "type":"retire_authority","authorityId":gone,"fingerprint":"f".repeat(64)
    }});
    let leased = invoke(&root, retire.clone());
    assert_eq!(leased["type"], "refusal");
    assert_eq!(leased["code"], "active_lease_exists");
    let complete = invoke(&root, json!({"protocolVersion":1,"requestId":"complete","operation":{
        "type":"complete","authorityId":gone,"claimId":claim_id,"leaseOwnerId":"owner-retire","outcome":"success"
    }}));
    assert_eq!(complete["result"]["kind"], "delivery_completed");
    let stale = invoke(&root, json!({"protocolVersion":1,"requestId":"retire-stale","operation":{
        "type":"retire_authority","authorityId":gone,"fingerprint":"b".repeat(64)
    }}));
    assert_eq!(stale["code"], "projection_fingerprint_mismatch");

    let retired = invoke(&root, retire.clone());
    assert_eq!(retired["type"], "result");
    assert_eq!(retired["result"], json!({"kind":"authority_retired","authorityId":gone,"droppedProjections":2}));

    // The file the next process reads passes the full validator.
    let snapshot = invoke(&root, json!({"protocolVersion":1,"requestId":"snapshot","operation":{"type":"snapshot"}}));
    assert_eq!(snapshot["result"]["authorityCount"], 1);
    assert_eq!(snapshot["result"]["unackedProjectionCount"], 0);
    let durable: Value = serde_json::from_slice(&std::fs::read(root.join("authority-v1.json")).unwrap()).unwrap();
    assert!(durable["authorities"].get(&gone).is_none());
    assert!(durable["authorities"].get(&kept).is_some());
    let references = invoke(&root, json!({"protocolVersion":1,"requestId":"refs","operation":{
        "type":"run_references","authorityId":gone,"runIds":[]
    }}));
    assert_eq!(references["result"]["authorityPresent"], false);
    let again = invoke(&root, retire);
    assert_eq!(again["code"], "authority_not_found");
    let _ = std::fs::remove_dir_all(root);
}

#[cfg(unix)]
#[test]
fn non_unicode_cli_arguments_return_typed_refusals() -> Result<(), Box<dyn std::error::Error>> {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let root = std::env::temp_dir()
        .join(OsString::from_vec(b"nonunicode-\xff".to_vec())).into_os_string();
    for (arguments, expected_code) in [
        (
            vec![OsString::from("--state-root"), root.clone()],
            "frame_malformed",
        ),
        (vec![root], "state_root_invalid"),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-automation-delivery-host"))
            .args(arguments)
            .stdin(Stdio::null())
            .output()?;
        assert_eq!(
            output.status.code(),
            Some(2),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let response: Value = serde_json::from_slice(&output.stdout)?;
        assert_eq!(
            response.get("type").and_then(Value::as_str),
            Some("refusal")
        );
        assert_eq!(
            response.get("code").and_then(Value::as_str),
            Some(expected_code)
        );
        assert!(!String::from_utf8_lossy(&output.stderr).contains("panicked"));
    }
    Ok(())
}

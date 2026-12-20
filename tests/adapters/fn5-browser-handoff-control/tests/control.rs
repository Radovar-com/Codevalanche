use fn5_browser_handoff_control_contracts::{proxy::browser_handoff::DISPATCHES, Harness};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
fn bytes(h: &Harness) -> Vec<u8> {
    serde_json::to_vec(&json!({"action":"browserHandoff","request":{"generation":h.bootstrap["sidecarGeneration"],"kind":"previewCommand","operationId":uuid::Uuid::new_v4(),"payload":{"workspaceId":"cws_fixture","action":"observe"}}})).unwrap()
}
fn key(h: &Harness) -> Vec<u8> {
    let s = h.bootstrap["capability"].as_str().unwrap();
    (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}
fn headers(h: &Harness, b: &[u8]) -> http::HeaderMap {
    let mut mac = Hmac::<Sha256>::new_from_slice(&key(h)).unwrap();
    mac.update(b"codevalanche-backend-lifecycle-v1\0");
    mac.update(b);
    let signature = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let mut headers = http::HeaderMap::new();
    headers.insert(
        "x-codevalanche-backend-signature",
        signature.parse().unwrap(),
    );
    headers
}
#[test]
fn real_control_requires_signature_generation_and_clean_caller_before_browser_dispatch() {
    let h = Harness::new();
    let body = bytes(&h);
    assert_eq!(
        h.handle(&http::HeaderMap::new(), &body).1["error"],
        "backend_lifecycle_signature_invalid"
    );
    let mut hostile = headers(&h, &body);
    hostile.insert("cookie", "codevalanche_session=forged".parse().unwrap());
    assert_eq!(
        h.handle(&hostile, &body).1["error"],
        "backend_lifecycle_caller_invalid"
    );
    let mut stale: Value = serde_json::from_slice(&body).unwrap();
    let operation = stale["request"]["operationId"].as_str().unwrap().to_owned();
    stale["request"]["generation"] = json!(uuid::Uuid::new_v4());
    let stale = serde_json::to_vec(&stale).unwrap();
    assert_eq!(
        h.handle(&headers(&h, &stale), &stale).1["error"],
        "backend_generation_stale"
    );
    assert_eq!(
        h.handle(&headers(&h, &body), &body).1["error"],
        "browser_handoff_unavailable"
    );
    assert!(!DISPATCHES.lock().unwrap().contains(&operation));
}
#[test]
fn real_control_dispatches_only_configured_authenticated_envelopes_and_signs_correlated_answers() {
    let h = Harness::new();
    h.configure();
    let body = bytes(&h);
    let answer = h.handle(&headers(&h, &body), &body);
    assert_eq!(answer.1["error"], "browser_handoff_fixture_dispatch");
    let bytes = serde_json::to_vec(&answer.1).unwrap();
    let signature = h.signature(answer.0, &body, &bytes).unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(&key(&h)).unwrap();
    mac.update(b"codevalanche-backend-lifecycle-response-v1\0");
    mac.update(&answer.0.to_be_bytes());
    mac.update(&Sha256::digest(&body));
    mac.update(&bytes);
    assert_eq!(
        signature,
        mac.finalize()
            .into_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    );
    h.stop();
    assert_eq!(
        h.handle(&headers(&h, &body), &body).1["error"],
        "backend_lifecycle_not_ready"
    );
}
#[test]
fn real_control_withdraws_only_retired_browser_generation() {
    use fn5_browser_handoff_control_contracts::proxy::browser_handoff::RETIRED;
    let first = Harness::new();
    let old = first.bootstrap["sidecarGeneration"].as_str().unwrap();
    assert_eq!(first.retire(old)["ok"], true);
    assert!(RETIRED.lock().unwrap().iter().any(|g| g == old));
    let stopped = Harness::new();
    let stop_gen = stopped.bootstrap["sidecarGeneration"].as_str().unwrap();
    stopped.stop();
    assert!(RETIRED.lock().unwrap().iter().any(|g| g == stop_gen));
    let rotated = Harness::new();
    let previous = rotated.bootstrap["sidecarGeneration"].as_str().unwrap();
    let current = rotated.rotate();
    assert!(RETIRED.lock().unwrap().iter().any(|g| g == previous));
    assert!(!RETIRED
        .lock()
        .unwrap()
        .iter()
        .any(|g| g == current["sidecarGeneration"].as_str().unwrap()));
    let old_request = bytes(&rotated);
    assert_ne!(
        rotated
            .handle(&headers(&rotated, &old_request), &old_request)
            .0,
        200
    );
}

#[test]
fn raw_browser_wire_overhead_does_not_change_other_control_body_limits() {
    let h = Harness::new();
    h.configure();
    let mut input: Value = serde_json::from_slice(&bytes(&h)).unwrap();
    input["request"]["payloadJson"] =
        json!(format!(r#"{{"text":"{}"}}"#, r#"\ud800"#.repeat(40_000)));
    let body = serde_json::to_vec(&input).unwrap();
    assert!(body.len() > 262_144);
    assert!(body.len() < 262_144 * 2 + 4096);
    assert_eq!(
        h.handle(&http::HeaderMap::new(), &body).1["error"],
        "backend_lifecycle_signature_invalid"
    );
    assert_eq!(
        h.handle(&headers(&h, &body), &body).1["error"],
        "browser_handoff_fixture_dispatch"
    );
    input["action"] = json!("wakePromptQueue");
    let ordinary = serde_json::to_vec(&input).unwrap();
    assert_eq!(h.handle(&headers(&h, &ordinary), &ordinary).0, 413);
    input["action"] = json!("browserHandoff");
    input["request"]["kind"] = json!("launch");
    let launch = serde_json::to_vec(&input).unwrap();
    assert_eq!(h.handle(&headers(&h, &launch), &launch).0, 413);
}

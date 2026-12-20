use super::*;
use crate::proxy::http_ingress::live_state::LiveKey;
use std::time::Instant;

// Each test owns its proxy origin, so parallel tests never share a register.
fn signed(c: &BackendLifecycleControl, bootstrap: &Value, message: &Value) -> (u16, Value) {
    let body = serde_json::to_vec(message).unwrap();
    c.handle("POST", CALLBACK_PATH, &headers(bootstrap, &body), &body)
}
fn fence(bootstrap: &Value, seq: u64) -> Value {
    json!({"kind":"liveStateFence","protocolVersion":1,"generation":bootstrap["sidecarGeneration"],"pid":4242,"key":"journalPreparation","seq":seq})
}
fn settle(bootstrap: &Value, seq: u64, value: &str) -> Value {
    json!({"kind":"liveStateSettle","protocolVersion":1,"generation":bootstrap["sidecarGeneration"],"pid":4242,"key":"journalPreparation","seq":seq,"value":value,"sentAtMs":0})
}
fn published(origin: &str) -> (BackendLifecycleControl, Value, Arc<LiveStateRegister>) {
    let c = control();
    let bootstrap = c.rotate_generation(origin).unwrap();
    assert_eq!(signed(&c, &bootstrap, &fence(&bootstrap, 1)), (200, json!({"ok":true})));
    assert_eq!(signed(&c, &bootstrap, &settle(&bootstrap, 1, "ready")), (200, json!({"ok":true})));
    let live = live_state::register_for(origin);
    assert_eq!(live.read(LiveKey::JournalPreparation, Instant::now()).unwrap().value, "ready");
    (c, bootstrap, live)
}

#[test]
fn astra131_signed_live_state_messages_reach_the_proxy_register() {
    let (c, bootstrap, live) = published("http://127.0.0.1:41301");
    assert_eq!(signed(&c, &bootstrap, &fence(&bootstrap, 2)).0, 200);
    assert!(live.read(LiveKey::JournalPreparation, Instant::now()).is_none(), "a fence is in force when it is acknowledged");
    assert_eq!(signed(&c, &bootstrap, &settle(&bootstrap, 1, "ready")).1["error"], "live_state_seq_stale");
    assert_eq!(signed(&c, &bootstrap, &settle(&bootstrap, 2, "failed")).0, 200);
    let lease = json!({"kind":"liveStateLease","protocolVersion":1,"generation":bootstrap["sidecarGeneration"],"pid":4242,"seqs":{"journalPreparation":2},"sentAtMs":0});
    assert_eq!(signed(&c, &bootstrap, &lease), (200, json!({"ok":true,"extended":["journalPreparation"]})));
    assert_eq!(live.read(LiveKey::JournalPreparation, Instant::now()).unwrap(), live_state::LiveRead { seq: 2, value: json!("failed") });
    // The other lifecycle messages keep their own lane.
    let operation = envelope(bootstrap["sidecarGeneration"].as_str().unwrap());
    assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&bootstrap, &operation), &operation).0, 200);
    assert!(live.read(LiveKey::JournalPreparation, Instant::now()).is_some());
}

#[test]
fn astra131_rotation_exit_and_stop_forget_every_live_value() {
    let (c, old, live) = published("http://127.0.0.1:41302");
    let current = c.rotate_generation("http://127.0.0.1:41302").unwrap();
    assert!(live.read(LiveKey::JournalPreparation, Instant::now()).is_none());
    assert_eq!(signed(&c, &current, &settle(&old, 1, "ready")).1["error"], "backend_generation_stale");
    assert_eq!(signed(&c, &current, &fence(&current, 1)).0, 200);
    assert_eq!(signed(&c, &current, &settle(&current, 1, "ready")).0, 200);
    assert!(live.read(LiveKey::JournalPreparation, Instant::now()).is_some());
    assert!(!c.observe_native_event(1, false), "the sidecar process exited");
    assert!(live.read(LiveKey::JournalPreparation, Instant::now()).is_none());
    assert_eq!(signed(&c, &current, &fence(&current, 2)).1["error"], "backend_lifecycle_not_ready");
    let (c, _, live) = published("http://127.0.0.1:41303");
    c.stop();
    assert!(live.read(LiveKey::JournalPreparation, Instant::now()).is_none());
}

#[test]
fn astra131_only_a_signed_live_state_callback_changes_the_register() {
    let (c, bootstrap, live) = published("http://127.0.0.1:41304");
    let held = || live.read(LiveKey::JournalPreparation, Instant::now()).is_some();
    let republish = |seq: u64| {
        assert_eq!(signed(&c, &bootstrap, &fence(&bootstrap, seq)).0, 200);
        assert_eq!(signed(&c, &bootstrap, &settle(&bootstrap, seq, "ready")).0, 200);
        assert!(held());
    };
    // Any local process can post here: an unsigned body is nobody's message.
    let operation = envelope(bootstrap["sidecarGeneration"].as_str().unwrap());
    assert_eq!(c.handle("POST", CALLBACK_PATH, &HeaderMap::new(), &operation).0, 403);
    let body = serde_json::to_vec(&fence(&bootstrap, 9)).unwrap();
    let mut forged = headers(&bootstrap, b"another body");
    assert_eq!(c.handle("POST", CALLBACK_PATH, &forged, &body).0, 403);
    assert!(held(), "signature mismatch");
    forged.insert(SIGNATURE_HEADER, "not-hex".parse().unwrap());
    assert_eq!(c.handle("POST", CALLBACK_PATH, &forged, &body).0, 403);
    assert!(held(), "malformed signature");
    assert_eq!(c.handle("POST", CALLBACK_PATH, &HeaderMap::new(), &body).0, 403);
    assert!(held(), "missing signature");
    assert_eq!(c.handle("POST", CALLBACK_PATH, &HeaderMap::new(), br#"{"kind":"liveStateSettle","seq":"#).0, 403);
    assert!(held(), "unsigned and not JSON");
    // Node's own message that cannot be processed forgets every value.
    for (seq, broken) in [2, 3].into_iter().zip([&b"{\"kind\":\"liveStateFence\",\"seq\":"[..], &b"{\"kind\":\"liveStateSettle\",\"protocolVersion\":1}"[..]]) {
        assert_eq!(c.handle("POST", CALLBACK_PATH, &headers(&bootstrap, broken), broken).0, 400);
        assert!(!held(), "parse error");
        republish(seq);
    }
    // A lease names only what it extended, so Node settles the rest again.
    live.invalidate_all();
    let lease = json!({"kind":"liveStateLease","protocolVersion":1,"generation":bootstrap["sidecarGeneration"],"pid":4242,"seqs":{"journalPreparation":3},"sentAtMs":0});
    assert_eq!(signed(&c, &bootstrap, &lease), (200, json!({"ok":true,"extended":[]})));
    assert!(!held());
}

#[test]
fn astra131_the_bootstrap_asks_for_live_state_only_from_a_reading_proxy() {
    let c = control();
    let quiet = c.rotate_generation("http://127.0.0.1:41305").unwrap();
    assert!(quiet.get("liveState").is_none());
    let reader = live_state::register_for("http://127.0.0.1:41306");
    reader.mark_read_by_proxy();
    let asked = c.rotate_generation("http://127.0.0.1:41306").unwrap();
    assert_eq!(asked["liveState"], true);
}

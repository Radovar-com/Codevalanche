//! L5e item 6: what a managed connection run is launched with, against Node's
//! real `bindCodevalancheConnectionRunEnvironment`
//! (the retired managed-bind oracle ->
//! `tests/fixtures/fn3-agent-runtime/managed-bind-node.json`): the bound
//! environment, the lease or the refusal code, the two continuity
//! fingerprints, and the sentences. Every key in the fixture is synthetic.
use codevalanche_agent_runtime::provider_routes::{
    env::Env,
    managed::{self, ConnectionRun},
};
use codevalanche_ai_connections::connections_runtime::RuntimeAuthority;
use serde_json::{json, Value};
use std::sync::Arc;

fn fixture() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/managed-bind-node.json");
    serde_json::from_slice(&std::fs::read(path).expect("fixture")).expect("json")
}
fn with_incarnation(value: &Value, incarnation: &str) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(|item| with_incarnation(item, incarnation)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), if k == "incarnationId" && v == "$inc" { json!(incarnation) } else { with_incarnation(v, incarnation) })).collect()),
        other => other.clone(),
    }
}
fn authority() -> (Arc<RuntimeAuthority>, String) {
    let doc = fixture();
    let authority = Arc::new(RuntimeAuthority::new());
    let incarnation = authority.apply(&json!({"operation": "challenge"}))["incarnationId"].as_str().unwrap().to_owned();
    for frame in doc["setup"].as_array().unwrap() {
        assert_eq!(authority.apply(&with_incarnation(frame, &incarnation))["ok"], true);
    }
    (authority, incarnation)
}
fn env_of(value: &Value) -> Env {
    value.as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned())).collect()
}
/// The delta is compared as JSON (its key order is not a contract).
fn comparable(env: &Env) -> Value {
    let mut map = serde_json::Map::new();
    for (key, value) in env {
        let parsed = if key == "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA" { serde_json::from_str(value).unwrap_or_else(|_| json!(value)) } else { json!(value) };
        map.insert(key.clone(), parsed);
    }
    Value::Object(map)
}

#[test]
fn a_bind_refusal_is_filed_as_each_harness_files_it() {
    let doc = fixture();
    let sentence = doc["sentences"]["connection_binding_unavailable"].as_str().unwrap();
    // Claude: the code is its own message; anything else is `connection_binding_unavailable`.
    let claude = managed::bind_error("connection_disabled", true);
    assert_eq!((claude.code.as_str(), claude.message.as_str()), ("connection_disabled", "connection_disabled"));
    let claude = managed::bind_error("something_else", true);
    assert_eq!((claude.code.as_str(), claude.message.as_str()), ("connection_binding_unavailable", "connection_binding_unavailable"));
    // Codex: a `connection_*` code is kept, anything else is the unavailable one, both with the sentence.
    let codex = managed::bind_error("connection_credential_missing", false);
    assert_eq!((codex.code.as_str(), codex.message.as_str()), ("connection_credential_missing", sentence));
    let codex = managed::bind_error("x", false);
    assert_eq!((codex.code.as_str(), codex.message.as_str()), ("connection_binding_unavailable", sentence));
}

#[test]
fn a_run_ends_when_its_lease_is_revoked_and_a_pending_one_when_the_connection_stops_accepting_tasks() {
    let doc = fixture();
    let (authority, incarnation) = authority();
    let id = doc["leases"]["anthropic"].as_str().unwrap();
    let lease = authority.capture(id, "anthropic").unwrap().unwrap();
    let run = ConnectionRun::new(authority.clone(), "anthropic", Some(lease.clone()), true);
    run.assert_current().expect("current");
    // A fence that revokes the active lease ends the run, filed as Claude files it.
    let fence = json!({"operation": "fence", "incarnationId": incarnation, "storeEpoch": "epoch_alpha", "connectionId": id, "mutationId": "mut_1", "expectedActivationId": "act_1"});
    assert_eq!(authority.apply(&fence)["ok"], true);
    let refused = run.admit_turn().expect_err("a revoked lease starts no task");
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("claude_cli_credential_rotated", managed::CLAUDE_ROTATED_MESSAGE));
    // A metadata fence (`preserve_active`): a dispatched run keeps its authority.
    let (authority, incarnation) = self::authority();
    let lease = authority.capture(id, "anthropic").unwrap().unwrap();
    let run = ConnectionRun::new(authority.clone(), "anthropic", Some(lease), false);
    run.admit_turn().expect("admitted while eligible");
    let fence = json!({"operation": "fence", "incarnationId": incarnation, "storeEpoch": "epoch_alpha", "connectionId": id, "mutationId": "mut_2", "expectedActivationId": "act_1", "mutationEffect": "preserve_active"});
    let answer = authority.apply(&fence);
    assert_eq!(answer["ok"], true, "{answer}");
    run.assert_current().expect("a dispatched run keeps its active authority");
    assert_eq!(run.message("connection_new_run_unavailable").as_deref(), Some(managed::NEW_RUN_UNAVAILABLE_MESSAGE));
}

#[test]
fn a_pending_run_loses_admission_on_a_metadata_fence_and_a_dispatched_one_does_not() {
    let doc = fixture();
    let id = doc["leases"]["openai"].as_str().unwrap();
    let fence = |incarnation: &str, mutation: &str| json!({"operation": "fence", "incarnationId": incarnation, "storeEpoch": "epoch_alpha", "connectionId": id, "mutationId": mutation, "expectedActivationId": "act_2", "mutationEffect": "preserve_active"});
    let (authority, incarnation) = authority();
    let lease = authority.capture(id, "openai").unwrap().unwrap();
    let pending = ConnectionRun::new(authority.clone(), "openai", Some(lease.clone()), false);
    let dispatched = ConnectionRun::new(authority.clone(), "openai", Some(lease), false);
    dispatched.admit_turn().expect("admitted");
    assert_eq!(authority.apply(&fence(&incarnation, "mut_a"))["ok"], true);
    let refused = pending.admit_turn().expect_err("a fenced connection starts no new task");
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("connection_new_run_unavailable", managed::NEW_RUN_UNAVAILABLE_MESSAGE));
    dispatched.assert_current().expect("the dispatched run keeps its authority");
}

/// A run that started on the terminal's own key, before the saved connections were read, ends as
/// soon as they are: it cannot go on with a key nobody chose.
#[test]
fn a_run_on_the_terminals_key_ends_when_a_saved_connection_takes_its_place() {
    let authority = Arc::new(RuntimeAuthority::new());
    let doc = fixture();
    let run = ConnectionRun::new(authority.clone(), "anthropic", None, true);
    run.assert_current().expect("nothing is saved yet");
    let incarnation = authority.apply(&json!({"operation": "challenge"}))["incarnationId"].as_str().unwrap().to_owned();
    let mut taken = false;
    for frame in doc["setup"].as_array().unwrap() {
        let mut frame = with_incarnation(frame, &incarnation);
        if frame["operation"] == "snapshot" {
            frame["legacyDefaults"] = json!({"anthropic": doc["leases"]["anthropic"]});
            taken = true;
        }
        assert_eq!(authority.apply(&frame)["ok"], true, "{frame}");
    }
    assert!(taken, "the setup publishes a snapshot");
    let refused = run.assert_current().expect_err("the saved connection owns this provider now");
    assert_eq!(refused.code, "claude_cli_credential_rotated");
}

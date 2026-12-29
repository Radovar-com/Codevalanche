//! The control history of one project replayed against Node's frozen answers:
//! canonical JSON, hashes and ids, the whole-log verdicts, and the journal's
//! idempotent, compare-and-set appends.
use codevalanche_projects_lead::canonical::{canonical_json, control_stream_id, projects_id, request_hash};
use codevalanche_projects_lead::journal::{validate_project_log, ControlAppend, ControlJournal, ControlStore};
use serde_json::{json, Value};
use std::cell::RefCell;

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/projects-journal-node.json")).unwrap()
}
fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
fn answer(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => json!({"ok": true, "value": value}),
        Err(error) => json!({"ok": false, "error": error}),
    }
}
/// The answer of one recorded call, without what was asked.
fn recorded(case: &Value) -> Value {
    let key = if case["ok"] == true { "value" } else { "error" };
    json!({"ok": case["ok"], key: case[key]})
}

#[derive(Default)]
struct Store(RefCell<Vec<Value>>);
impl ControlStore for Store {
    fn list(&self, stream_id: &str) -> Result<Vec<Value>, String> {
        Ok(self.0.borrow().iter().filter(|e| e["runId"] == stream_id).cloned().collect())
    }
    fn append(&self, event: &Value) -> Result<Value, String> {
        let mut next = self.0.borrow().clone();
        next.push(event.clone());
        let errors = validate_project_log(&next);
        if !errors.is_empty() {
            return Err(format!("invalid_codevalanche_agent_event_log:{}", errors.join(",")));
        }
        *self.0.borrow_mut() = next;
        Ok(event.clone())
    }
}

#[test]
fn canonical_json_hashes_and_ids_match_the_frozen_answers() {
    let vectors = vectors();
    for case in list(&vectors["canonical"]) {
        assert_eq!(canonical_json(&case["value"]).unwrap(), case["canonical"], "{case}");
        assert_eq!(request_hash(&case["value"]).unwrap(), case["hash"], "{case}");
    }
    for case in list(&vectors["ids"]) {
        assert_eq!(projects_id(case["domain"].as_str().unwrap(), list(&case["parts"])).unwrap(), case["id"], "{case}");
    }
    for case in list(&vectors["streamIds"]) {
        let result = control_stream_id(Some(&case["scope"])).map(Value::from).map_err(str::to_owned);
        assert_eq!(answer(result), recorded(case), "{case}");
    }
}

#[test]
fn a_damaged_control_history_is_refused_with_the_frozen_verdict() {
    let vectors = vectors();
    let cases: Vec<_> = list(&vectors["validation"]).iter().filter(|c| c["domain"] == "project").collect();
    assert_eq!(cases.len(), 62);
    for case in cases {
        assert_eq!(json!(validate_project_log(list(&case["events"]))), case["verdict"]["errors"], "{}", case["name"]);
    }
}

#[test]
fn appends_are_idempotent_and_refuse_a_stale_revision_or_term() {
    let vectors = vectors();
    let recording = &vectors["journal"];
    let store = Store::default();
    let journal = ControlJournal::new(&store, &recording["scope"]).unwrap();
    for case in list(&recording["appends"]) {
        let request = &case["request"];
        let append = ControlAppend {
            operation_id: request["operationId"].as_str().unwrap().into(),
            expected_revision: request["expectedRevision"].as_u64().unwrap(),
            expected_controller_term: request["expectedControllerTerm"].as_u64().unwrap(),
            controller_term: request["controllerTerm"].as_u64(),
            data: request["data"].as_object().unwrap().clone(),
            lease_grant: request.get("leaseGrant").cloned(),
        };
        assert_eq!(answer(journal.append(&append, recording["now"].as_str().unwrap())), recorded(case), "{request}");
    }
    assert_eq!(json!(store.list(journal.stream_id()).unwrap()), recording["committed"]);
    assert_eq!(json!(journal.read().unwrap()), recording["read"]);

    let mut damaged = list(&vectors["validation"][0]["events"]).clone();
    damaged[1]["seq"] = json!(9);
    let damaged = Store(RefCell::new(damaged));
    let journal = ControlJournal::new(&damaged, &recording["scope"]).unwrap();
    assert_eq!(answer(journal.read().map(|r| json!(r))), recording["invalidHistory"]);
}

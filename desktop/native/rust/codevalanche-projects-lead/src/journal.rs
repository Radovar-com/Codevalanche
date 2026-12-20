//! `lib/projects/codevalancheProjectsControlJournal.ts`: the control history
//! of one project scope, kept as a stream of the agent journal.
use crate::canonical::{canonical_json, control_stream_id, request_hash};
use crate::control::{validate_event, Cursor};
use crate::js;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

/// The agent event store, as the control journal uses it.
pub trait ControlStore {
    /// Committed events of one stream, in order.
    fn list(&self, stream_id: &str) -> Result<Vec<Value>, String>;
    /// Commits one event or fails with the store's message (Node's error
    /// message text, e.g. `invalid_codevalanche_agent_event_log:...`).
    fn append(&self, event: &Value) -> Result<Value, String>;
    /// `validateCodevalancheAgentEventLog(events).errors`. The default covers
    /// a project-domain stream; the agent runtime answers with its whole kernel
    /// validator, which also covers a stream whose first event is native.
    fn validate_log(&self, events: &[Value]) -> Vec<String> {
        validate_project_log(events)
    }
}
/// The whole-log walk and verdict for a stream whose first event is a
/// project-control event (`codevalancheAgentEventLogValidation.ts`, project
/// branch). A native-first stream is refused with Node's first native rule.
pub fn validate_project_log(events: &[Value]) -> Vec<String> {
    let mut walk = ProjectWalk::default();
    let runs: HashSet<String> = events.iter().map(|e| js::to_string_opt(e.get("runId"))).collect();
    for event in events {
        walk.advance(event);
    }
    let mut errors = Vec::new();
    if events.is_empty() {
        errors.push("empty_event_log".into());
    }
    if runs.len() > 1 {
        errors.push("mixed_run_ids".into());
    }
    errors.extend(walk.errors);
    if walk.native {
        errors.push("first_event_must_be_run_started".into());
    }
    errors
}
#[derive(Default)]
struct ProjectWalk {
    count: usize,
    native: bool,
    cursor: Option<Cursor>,
    operations: HashSet<String>,
    errors: Vec<String>,
}
impl ProjectWalk {
    fn advance(&mut self, event: &Value) {
        let index = self.count;
        self.count += 1;
        if event.get("seq").and_then(Value::as_f64) != Some(index as f64 + 1.0) {
            self.errors.push(format!("non_contiguous_seq:{}", js::to_string_opt(event.get("seq"))));
        }
        if event.get("v").and_then(Value::as_f64) != Some(1.0) {
            self.errors.push(format!("unsupported_envelope_version:{}", js::to_string_opt(event.get("v"))));
        }
        if index == 0 && !crate::canonical::is_control_kind(event.get("kind").and_then(Value::as_str).unwrap_or("")) {
            self.native = true;
        }
        if self.native {
            return;
        }
        let (errors, accepted) = validate_event(event, self.cursor, |id| self.operations.contains(id));
        self.errors.extend(errors);
        if let Some(accepted) = accepted {
            self.cursor = Some(accepted.cursor);
            self.operations.insert(accepted.operation_id);
        }
    }
}
/// `ProjectControlReceipt`.
pub fn receipt(event: &Value) -> Value {
    let record = &event["payload"];
    let run = event["runId"].as_str().unwrap_or_default();
    json!({
        "streamId": run, "eventId": format!("{run}:{}", js::to_string_opt(event.get("seq"))), "seq": event["seq"],
        "revision": record["revision"], "controllerTerm": record["controllerTerm"],
        "operationId": record["operationId"], "requestHash": record["requestHash"],
    })
}
/// `ProjectControlAppend`.
#[derive(Debug, Clone)]
pub struct ControlAppend {
    pub operation_id: String,
    pub expected_revision: u64,
    pub expected_controller_term: u64,
    pub controller_term: Option<u64>,
    pub data: Map<String, Value>,
    pub lease_grant: Option<Value>,
}
pub struct ControlJournal<'a, S: ControlStore> {
    store: &'a S,
    scope: Value,
    stream_id: String,
}
impl<'a, S: ControlStore> ControlJournal<'a, S> {
    /// `createCodevalancheProjectsControlJournal({ store, scope })`. The scope
    /// comes from the caller's authority, never from model-authored arguments.
    pub fn new(store: &'a S, scope: &Value) -> Result<Self, String> {
        let stream_id = control_stream_id(Some(scope)).map_err(str::to_owned)?;
        let mut copy = Map::new();
        if let Some(map) = scope.as_object() {
            copy.extend(map.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
        Ok(Self { store, scope: Value::Object(copy), stream_id })
    }
    pub fn stream_id(&self) -> &str {
        &self.stream_id
    }
    fn events(&self) -> Result<Vec<Value>, String> {
        let found = self.store.list(&self.stream_id)?;
        if !found.is_empty() {
            let errors = self.store.validate_log(&found);
            if !errors.is_empty() {
                return Err(format!("project_control_invalid_history:{}", errors.join(",")));
            }
            if found.iter().any(|e| e.get("runId").and_then(Value::as_str) != Some(self.stream_id.as_str())) {
                return Err("project_control_scope_mismatch".into());
            }
        }
        Ok(found)
    }
    /// `read()`: the committed records, validated.
    pub fn read(&self) -> Result<Vec<Value>, String> {
        Ok(self.events()?.into_iter().map(|mut e| e["payload"].take()).collect())
    }
    /// `replay(initial, reduce)`.
    pub fn replay<T>(&self, initial: T, mut reduce: impl FnMut(T, &Value) -> Result<T, String>) -> Result<T, String> {
        let mut state = initial;
        for record in self.read()? {
            state = reduce(state, &record)?;
        }
        Ok(state)
    }
    /// `append(request)`: a receipt only after the append commits, or after a
    /// committed record proves the identical operation already committed.
    pub fn append(&self, request: &ControlAppend, now: &str) -> Result<Value, String> {
        let controller_term = request.controller_term.unwrap_or(if request.expected_controller_term == 0 {
            1
        } else {
            request.expected_controller_term
        });
        let mut body = json!({ "data": Value::Object(request.data.clone()), "controllerTerm": controller_term });
        if let Some(grant) = &request.lease_grant {
            body["leaseGrant"] = grant.clone();
        }
        let body: Value = serde_json::from_str(&canonical_json(&body)?).map_err(|e| e.to_string())?;
        let hash = request_hash(&json!({ "data": body["data"], "controllerTerm": controller_term }))?;
        let mut attempt = 0;
        loop {
            let previous = self.events()?;
            if let Some(duplicate) = previous
                .iter()
                .find(|e| e["payload"]["operationId"].as_str() == Some(request.operation_id.as_str()))
            {
                if duplicate["payload"]["requestHash"].as_str() != Some(hash.as_str()) {
                    return Err("project_control_idempotency_conflict".into());
                }
                return Ok(receipt(duplicate));
            }
            let tail = previous.last().map(|e| &e["payload"]);
            let tail_number = |k: &str| tail.and_then(|t| t[k].as_f64()).unwrap_or(0.0);
            if request.expected_revision as f64 != tail_number("revision") {
                return Err("project_control_stale_revision".into());
            }
            if request.expected_controller_term as f64 != tail_number("controllerTerm") {
                return Err("project_control_stale_term".into());
            }
            let mut record = json!({
                "scope": self.scope, "expectedRevision": request.expected_revision, "revision": request.expected_revision + 1,
                "expectedControllerTerm": request.expected_controller_term, "controllerTerm": controller_term,
                "operationId": request.operation_id, "requestHash": hash, "data": body["data"],
            });
            if body.get("leaseGrant").is_some() {
                record["leaseGrant"] = body["leaseGrant"].clone();
            }
            let event = json!({
                "v": 1, "runId": self.stream_id, "seq": previous.len() + 1, "ts": now,
                "kind": if previous.is_empty() { "project.created" } else { "project.transition" },
                "payloadV": 1, "payload": record,
            });
            match self.store.append(&event) {
                Ok(_) => return Ok(receipt(&event)),
                Err(error) => {
                    if attempt >= 2 || !error.starts_with("invalid_codevalanche_agent_event_log:non_contiguous_seq:") {
                        return Err(error);
                    }
                }
            }
            attempt += 1;
        }
    }
}

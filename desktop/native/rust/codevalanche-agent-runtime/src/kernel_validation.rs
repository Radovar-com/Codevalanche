//! Retained event-log admission fold. Verdict ordering matches the TypeScript owner.
use super::{upcast, EventKind};
use crate::projection::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
mod kernel_rules;
use kernel_rules::{canonical_time, increment, valid_operation, wire};
#[path = "kernel_identifiers.rs"]
mod identifiers;
use identifiers::{identifier, instance_id};

#[derive(Default, Clone)]
pub(crate) struct ValidationState {
    count: usize,
    first_started: Option<bool>,
    started: bool,
    contract: bool,
    cancel: bool,
    terminal: Option<String>,
    errors: Vec<String>,
    diagnostics: Vec<String>,
    runs: HashSet<String>,
    lifecycle: Vec<(String, Option<u64>)>,
    lifecycle_index: HashMap<String, usize>,
    requests: HashMap<String, Value>,
    approvals: HashMap<String, Value>,
    operations: HashMap<String, Value>,
    modes: HashMap<String, bool>,
    question: Option<(Value, String)>,
    /// Asked on the same tool call while `question` waited, oldest first.
    queued_questions: Vec<(Value, String)>,
    operation_owner: Option<String>,
    cancel_epoch: u64,
    budget: Value,
    budget_seq: Option<Value>,
    trial_active: bool,
    /// L6a: the stream's domain is fixed by its first event (Node's `cursor.domain`).
    project: Option<super::projects::ProjectDomain>,
}
// A proposal may touch one entry of each keyed collection, never the whole
// history. Only compact cursor values and those entries are retained for undo.
struct LifecycleUndo {
    id: String,
    previous: Option<(usize, Option<u64>)>,
}
struct TrialUndo {
    count: usize,
    first_started: Option<bool>,
    started: bool,
    contract: bool,
    cancel: bool,
    terminal: Option<String>,
    errors: usize,
    diagnostics: usize,
    run_id: String,
    run_existed: bool,
    lifecycle_len: usize,
    lifecycle: Option<LifecycleUndo>,
    request: Option<(String, Option<Value>)>,
    approval: Option<(String, Option<Value>)>,
    operation: Option<(String, Option<Value>)>,
    mode: Option<(String, Option<bool>)>,
    question: Option<(Option<(Value, String)>, Vec<(Value, String)>)>,
    operation_owner: Option<String>,
    cancel_epoch: u64,
    budget_seq: Option<Value>,
    project: Option<Option<super::projects::ProjectDomain>>,
}
impl ValidationState {
    /// Persist the retained admission cursor, never a live-original overlay.
    pub(crate) fn snapshot_value(&self) -> Option<Value> {
        if self.trial_active {
            return None;
        }
        let mut value = serde_json::Map::new();
        macro_rules! fields { ($($field:ident),* $(,)?) => { $(
            value.insert(stringify!($field).into(), json!(&self.$field));
        )* }; }
        fields!(
            count,
            first_started,
            started,
            contract,
            cancel,
            terminal,
            errors,
            diagnostics,
            runs,
            lifecycle,
            lifecycle_index,
            requests,
            approvals,
            operations,
            modes,
            question,
            queued_questions,
            operation_owner,
            cancel_epoch,
            budget,
            budget_seq
        );
        value.insert(
            "project".into(),
            self.project
                .as_ref()
                .map(super::projects::ProjectDomain::snapshot_value)
                .unwrap_or(Value::Null),
        );
        Some(Value::Object(value))
    }
    pub(crate) fn from_snapshot(value: &mut Value, expected_count: usize) -> Option<Self> {
        let mut state = Self::new();
        macro_rules! fields { ($($field:ident),* $(,)?) => { $(
            state.$field = serde_json::from_value(value.get_mut(stringify!($field))?.take()).ok()?;
        )* }; }
        fields!(
            count,
            first_started,
            started,
            contract,
            cancel,
            terminal,
            errors,
            diagnostics,
            runs,
            lifecycle,
            lifecycle_index,
            requests,
            approvals,
            operations,
            modes,
            question,
            operation_owner,
            cancel_epoch,
            budget,
            budget_seq
        );
        state.project = match value.get("project")? {
            Value::Null => None,
            project => Some(super::projects::ProjectDomain::from_snapshot(project)?),
        };
        // Absent from a cursor kept before a run could ask several questions at once.
        if let Some(queued) = value.get_mut("queued_questions") {
            state.queued_questions = serde_json::from_value(queued.take()).ok()?;
        }
        if state.count != expected_count
            || state.lifecycle_index.len() != state.lifecycle.len()
            || state
                .lifecycle
                .iter()
                .enumerate()
                .any(|(i, (id, _))| state.lifecycle_index.get(id) != Some(&i))
        {
            return None;
        }
        Some(state)
    }
    pub(crate) fn new() -> Self {
        Self {
            budget: json!({"entries":[],"exhausted":false,"blockingReasons":[]}),
            ..Self::default()
        }
    }
    pub(crate) fn advance(&mut self, event: &Value) {
        let index = self.count;
        self.count += 1;
        self.runs.insert(
            event
                .get("runId")
                .map(js_string)
                .unwrap_or("undefined".into()),
        );
        if index == 0 {
            self.first_started = Some(EventKind::of(event) == Some(EventKind::RunStarted));
        }
        let seq = event
            .get("seq")
            .map(js_string)
            .unwrap_or("undefined".into());
        if event["seq"].as_u64() != Some(index as u64 + 1) {
            self.errors.push(format!("non_contiguous_seq:{seq}"));
        }
        if event["v"] != 1 {
            self.errors.push(format!(
                "unsupported_envelope_version:{}",
                event.get("v").map(js_string).unwrap_or("undefined".into())
            ));
        }
        if index == 0 && super::projects::is_project_event(event) {
            self.project = Some(super::projects::ProjectDomain::default());
        }
        if let Some(domain) = self.project.as_mut() {
            self.errors.extend(domain.advance(event));
            return;
        }
        if super::projects::touches_project_domain(event) {
            self.errors.push("mixed_native_project_domain".into());
        }
        let e = upcast(event);
        let kind = text(&e["kind"]);
        let ek = EventKind::from_wire(kind);
        let p = &e["payload"];
        if let Some(terminal) = &self.terminal {
            self.errors
                .push(format!("event_after_terminal:{terminal}:{kind}:{seq}"));
            if ek.is_some_and(EventKind::ends_run) {
                self.errors
                    .push(format!("second_terminal:{terminal}:{kind}:{seq}"));
            }
        }
        if ek == Some(EventKind::RunStarted) {
            if self.started {
                self.errors.push(format!("duplicate_run_started:{seq}"));
            }
            self.started = true;
            if let Some(v) = p.get("runtimeContractVersion") {
                if v != 1 {
                    self.errors.push(format!(
                        "unsupported_runtime_contract_version:{}",
                        js_string(v)
                    ));
                }
            }
            self.contract = p["runtimeContractVersion"] == 1;
        }
        if ek == Some(EventKind::RunCancelRequested) {
            if self.cancel {
                self.errors.push(format!("duplicate_cancel_request:{seq}"));
            }
            self.cancel = true;
        }
        if ek == Some(EventKind::RunCancelled) && !self.cancel {
            self.errors.push(format!("cancelled_without_request:{seq}"));
        }
        if ek == Some(EventKind::RunFinished) && self.cancel {
            self.errors
                .push(format!("finished_after_cancel_request:{seq}"));
        }
        if self.terminal.is_none() && ek.is_some_and(EventKind::ends_run) {
            self.terminal = Some(kind.into());
        }
        if e["payloadV"] != 1 {
            self.errors.push(format!(
                "unsupported_payload_version:{}:{}",
                text(&event["kind"]),
                event
                    .get("payloadV")
                    .map(js_string)
                    .unwrap_or("undefined".into())
            ));
        }
        if !truthy(&event["ts"]) {
            self.errors.push(format!("missing_ts:{seq}"));
        }
        let phase = if ek == Some(EventKind::ToolRequested) {
            Some("request")
        } else if ek.is_some_and(EventKind::is_tool_progress) {
            Some("progress")
        } else if ek.is_some_and(EventKind::ends_tool) {
            Some("terminal")
        } else {
            None
        };
        if let Some(phase) = phase {
            if let Some(id) = p["toolCallId"].as_str().filter(|s| !js_trim(s).is_empty()) {
                let id = id.to_owned();
                let previous = self
                    .lifecycle_index
                    .get(&id)
                    .copied()
                    .map(|index| &mut self.lifecycle[index]);
                let finding = match previous {
                    None if phase == "request" => {
                        self.lifecycle_index
                            .insert(id.clone(), self.lifecycle.len());
                        self.lifecycle.push((id.clone(), event["seq"].as_u64()));
                        None
                    }
                    None => {
                        if phase == "terminal" {
                            self.lifecycle_index
                                .insert(id.clone(), self.lifecycle.len());
                            self.lifecycle.push((id.clone(), None));
                        }
                        Some(if phase == "progress" {
                            "progress_without_request"
                        } else {
                            "terminal_without_request"
                        })
                    }
                    Some((_, open)) if open.is_some() => {
                        if phase == "request" {
                            Some("duplicate_request")
                        } else {
                            if phase == "terminal" {
                                *open = None;
                            }
                            None
                        }
                    }
                    _ => Some(match phase {
                        "request" => "request_after_terminal",
                        "progress" => "progress_after_terminal",
                        _ => "second_terminal",
                    }),
                };
                if let Some(code) = finding {
                    self.diagnostics.push(format!("{code}:{id}:{seq}"));
                }
                match self.operation(&e, &id, phase) {
                    Ok(errors) => self.errors.extend(errors),
                    Err(()) => self
                        .errors
                        .push(format!("invalid_tool_operation_transition:{kind}:{seq}")),
                }
            } else {
                self.diagnostics
                    .push(format!("invalid_tool_operation_id:{kind}:{seq}"));
            }
        }
        if ek == Some(EventKind::ToolRequested) {
            if let Some(id) = p["toolCallId"].as_str().filter(|s| !s.is_empty()) {
                self.requests
                    .insert(id.into(), selected(p, &["capabilityId", "providerId"]));
            }
        }
        if ek == Some(EventKind::ApprovalRequested) {
            if let Some(id) = p["approvalId"].as_str().filter(|s| !s.is_empty()) {
                let mut request = selected(
                    p,
                    &[
                        "approvalId",
                        "scope",
                        "toolCallId",
                        "capabilityId",
                        "providerId",
                    ],
                );
                if let Some(native) = p.get("nativeRequest") {
                    request["nativeRequest"] = if truthy(native) {
                        selected(native, &["harnessId", "method"])
                    } else {
                        native.clone()
                    };
                }
                self.approvals.insert(id.into(), request);
            }
        }
        if ek.is_some_and(EventKind::decides_approval) {
            let request = p["approvalId"]
                .as_str()
                .and_then(|id| self.approvals.get(id));
            if let Some(r) = request {
                let fields_match = [
                    "approvalId",
                    "scope",
                    "toolCallId",
                    "capabilityId",
                    "providerId",
                ]
                .iter()
                .all(|k| p.get(k) == r.get(k));
                let native = !truthy(&p["nativeRequest"])
                    || (truthy(&r["nativeRequest"])
                        && ["harnessId", "method"]
                            .iter()
                            .all(|k| p["nativeRequest"].get(k) == r["nativeRequest"].get(k)));
                if !fields_match || !native {
                    self.errors.push(format!(
                        "approval_request_mismatch:{kind}:{}",
                        js_string(&p["approvalId"])
                    ));
                }
            } else {
                self.errors.push(format!(
                    "approval_without_request:{kind}:{}",
                    if truthy(&p["approvalId"]) {
                        js_string(&p["approvalId"])
                    } else {
                        String::new()
                    }
                ));
            }
        }
        if ek == Some(EventKind::EvidenceAdded) {
            let id = text(&p["toolCallId"]);
            if let Some(r) = self.requests.get(id) {
                if p.get("capabilityId") != r.get("capabilityId")
                    || p.get("providerId") != r.get("providerId")
                {
                    self.errors
                        .push(format!("evidence_tool_request_mismatch:{id}"));
                }
            } else {
                self.errors.push(format!(
                    "evidence_without_tool_request:{}",
                    if truthy(&p["toolCallId"]) {
                        js_string(&p["toolCallId"])
                    } else {
                        String::new()
                    }
                ));
            }
        }
        if ek == Some(EventKind::UserQuestionRequested) {
            let follows = self.question.as_ref().is_some_and(|(q, phase)| {
                phase == "resuming"
                    && q["toolCallId"] == p["toolCallId"]
                    && q["requestId"] != p["requestId"]
            });
            let open = self.question.as_ref().filter(|(_, phase)| phase != "settled" && !follows);
            // One turn may ask several questions at once: each under its own id, on the
            // tool call the open one is on, while that one is not carried on from yet.
            let beside = open.is_some_and(|(q, phase)| {
                phase != "resuming"
                    && q["toolCallId"] == p["toolCallId"]
                    && std::iter::once(q).chain(self.queued_questions.iter().map(|(q, _)| q)).all(|q| q["requestId"] != p["requestId"])
            });
            let occupied = open.is_some() && !beside;
            let requested = p["toolCallId"]
                .as_str()
                .and_then(|id| self.requests.get(id));
            if occupied
                || !p["requestId"].as_str().is_some_and(valid_id)
                || requested.is_none_or(|r| r.get("providerId") != p.get("providerId"))
                || array(&p["questions"]).is_empty()
            {
                self.errors
                    .push(format!("user_question_request_invalid:{seq}"));
            } else {
                let asked = (selected(p, &["requestId", "toolCallId", "providerId"]), "waiting".into());
                if beside {
                    self.queued_questions.push(asked);
                } else {
                    self.question = Some(asked);
                }
            }
        }
        if ek.is_some_and(EventKind::settles_question) {
            let queued = self.queued_questions.iter().position(|(q, _)| q["requestId"] == p["requestId"]);
            let question = match queued {
                Some(at) => self.queued_questions.get_mut(at),
                None => self.question.as_mut(),
            };
            let matches = question.as_ref().is_some_and(|(q, phase)| {
                phase != "settled"
                    && ["requestId", "toolCallId", "providerId"]
                        .iter()
                        .all(|k| p.get(k) == q.get(k))
                    && (!(ek == Some(EventKind::UserQuestionAnswered)) || phase == "waiting")
                    && (!(ek == Some(EventKind::UserQuestionResumeStarted)) || phase == "answered")
                    && (!matches!(ek, Some(EventKind::UserQuestionCancelled | EventKind::UserQuestionTimedOut))
                        || phase != "resuming")
            });
            if !matches {
                self.errors
                    .push(format!("user_question_identity_mismatch:{kind}:{seq}"));
            } else if let Some((_, phase)) = question {
                *phase = match ek {
                    Some(EventKind::UserQuestionAnswered) => "answered",
                    Some(EventKind::UserQuestionResumeStarted) => "resuming",
                    _ => "settled",
                }
                .into();
                // One that is over gives its place to the oldest of the others.
                let over = |(_, phase): &(Value, String)| phase == "resuming" || phase == "settled";
                self.queued_questions.retain(|q| !over(q));
                if !self.queued_questions.is_empty() && self.question.as_ref().is_some_and(over) {
                    self.question = Some(self.queued_questions.remove(0));
                }
            }
        }
        if ek.is_some_and(EventKind::ends_tool) {
            if let Some((q, phase)) = &mut self.question {
                if phase == "resuming" && p["toolCallId"] == q["toolCallId"] {
                    *phase = "settled".into();
                }
            }
        }
        if ek == Some(EventKind::ClaimWaived) {
            for (key, code) in [
                ("claimId", "claim"),
                ("reason", "reason"),
                ("createdAt", "created_at"),
            ] {
                if !nonempty(&p[key]) {
                    self.errors
                        .push(format!("claim_waiver_missing_{code}:{seq}"));
                }
            }
            if !nonempty(&p["actor"]["id"]) {
                self.errors
                    .push(format!("claim_waiver_missing_actor:{seq}"));
            }
            if !p["actor"].is_null()
                && !["local_user", "service_account", "remote_user"]
                    .contains(&text(&p["actor"]["kind"]))
            {
                self.errors
                    .push(format!("claim_waiver_invalid_actor:{seq}"));
            }
        }
        if ek == Some(EventKind::LeaseTakeover) {
            if !p.is_object() && !p.is_array() {
                self.errors
                    .push(format!("invalid_codevalanche_run_lease_grant:{seq}"));
            } else {
                for (key, code) in [
                    ("ownerId", "owner"),
                    ("acquiredAt", "acquired_at"),
                    ("heartbeatAt", "heartbeat_at"),
                    ("expiresAt", "expires_at"),
                ] {
                    if !nonempty(&p[key]) {
                        self.errors.push(format!("missing_lease_{code}:{seq}"));
                    }
                }
                if !["acquired", "renewed", "takeover"].contains(&text(&p["reason"])) {
                    self.errors.push(format!("invalid_lease_reason:{seq}"));
                }
                if p["reason"] == "takeover" && !nonempty(&p["previousOwnerId"]) {
                    self.errors
                        .push(format!("missing_takeover_previous_owner:{seq}"));
                }
            }
            if p["reason"] != "takeover" {
                self.errors
                    .push(format!("invalid_takeover_lease_reason:{seq}"));
            }
        }
        if ek == Some(EventKind::RunCancelRequested) {
            self.cancel_epoch += 1;
        }
        // No rule in this event's verdict reads the newly published budget.
        // Defer that fold until durable commit instead of copying its entries
        // for a proposal that will immediately roll them back.
        if ek == Some(EventKind::BudgetUpdated) && !self.trial_active {
            self.budget_seq = Some(event["seq"].clone());
            self.budget = reduce_budget(&self.budget, p);
        }
    }
    pub(crate) fn trial(&mut self, event: &Value) -> Value {
        assert!(!self.trial_active, "event validation trial already active");
        let kind = text(&event["kind"]);
        let ek = EventKind::from_wire(kind);
        let payload = &event["payload"];
        let tool_id = payload["toolCallId"]
            .as_str()
            .filter(|id| !js_trim(id).is_empty());
        let lifecycle_kind = ek.is_some_and(|k| {
            k == EventKind::ToolRequested || k.is_tool_progress() || k.ends_tool()
        });
        let tool_trial = if lifecycle_kind { tool_id } else { None };
        let run_id = event
            .get("runId")
            .map(js_string)
            .unwrap_or("undefined".into());
        let question_touched =
            ek.is_some_and(|k| k == EventKind::UserQuestionRequested || k.settles_question())
            || ek.is_some_and(EventKind::ends_tool);
        let undo = TrialUndo {
            count: self.count,
            first_started: self.first_started,
            started: self.started,
            contract: self.contract,
            cancel: self.cancel,
            terminal: self.terminal.clone(),
            errors: self.errors.len(),
            diagnostics: self.diagnostics.len(),
            run_existed: self.runs.contains(&run_id),
            run_id,
            lifecycle_len: self.lifecycle.len(),
            lifecycle: tool_trial.map(|id| LifecycleUndo {
                id: id.into(),
                previous: self
                    .lifecycle_index
                    .get(id)
                    .map(|i| (*i, self.lifecycle[*i].1)),
            }),
            request: if ek == Some(EventKind::ToolRequested) {
                payload["toolCallId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(|id| (id.into(), self.requests.get(id).cloned()))
            } else {
                None
            },
            approval: if ek == Some(EventKind::ApprovalRequested) {
                payload["approvalId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(|id| (id.into(), self.approvals.get(id).cloned()))
            } else {
                None
            },
            operation: tool_trial.map(|id| (id.into(), self.operations.get(id).cloned())),
            mode: tool_trial.map(|id| (id.into(), self.modes.get(id).copied())),
            question: if question_touched {
                Some((self.question.clone(), self.queued_questions.clone()))
            } else {
                None
            },
            operation_owner: self.operation_owner.clone(),
            cancel_epoch: self.cancel_epoch,
            budget_seq: self.budget_seq.clone(),
            project: (self.project.is_some() || self.count == 0).then(|| self.project.clone()),
        };
        self.trial_active = true;
        self.advance(event);
        let verdict = self.verdict();
        self.count = undo.count;
        self.first_started = undo.first_started;
        self.started = undo.started;
        self.contract = undo.contract;
        self.cancel = undo.cancel;
        self.terminal = undo.terminal;
        self.errors.truncate(undo.errors);
        self.diagnostics.truncate(undo.diagnostics);
        if !undo.run_existed {
            self.runs.remove(&undo.run_id);
        }
        if let Some(LifecycleUndo { id, previous }) = undo.lifecycle {
            if let Some((index, open)) = previous {
                self.lifecycle[index].1 = open;
            } else {
                self.lifecycle.truncate(undo.lifecycle_len);
                self.lifecycle_index.remove(&id);
            }
        }
        restore(&mut self.requests, undo.request);
        restore(&mut self.approvals, undo.approval);
        restore(&mut self.operations, undo.operation);
        restore(&mut self.modes, undo.mode);
        if let Some(question) = undo.question {
            (self.question, self.queued_questions) = question;
        }
        self.operation_owner = undo.operation_owner;
        self.cancel_epoch = undo.cancel_epoch;
        self.budget_seq = undo.budget_seq;
        if let Some(project) = undo.project {
            self.project = project;
        }
        self.trial_active = false;
        verdict
    }
    pub(crate) fn verdict(&self) -> Value {
        let mut errors = Vec::new();
        if self.count == 0 {
            errors.push("empty_event_log".into());
        }
        if self.runs.len() > 1 {
            errors.push("mixed_run_ids".into());
        }
        errors.extend(self.errors.clone());
        if self.project.is_none() && self.first_started == Some(false) {
            errors.push("first_event_must_be_run_started".into());
        }
        errors.extend(self.diagnostics.clone());
        if self.terminal.is_some() {
            for (id, seq) in &self.lifecycle {
                if let Some(seq) = seq {
                    errors.push(format!("missing_terminal:{id}:{seq}"));
                }
            }
        }
        json!({"ok":errors.is_empty(),"errors":errors})
    }
    fn operation(&mut self, e: &Value, id: &str, phase: &str) -> Result<Vec<String>, ()> {
        let kind = text(&e["kind"]);
        let ek = EventKind::from_wire(kind);
        let seq = js_string(&e["seq"]);
        let p = &e["payload"];
        let mut errors = Vec::new();
        let Some(o) = p.get("operation") else {
            if self.contract || self.modes.get(id) == Some(&true) {
                errors.push(format!("missing_tool_operation_envelope:{kind}:{seq}"));
            } else {
                self.modes.entry(id.into()).or_insert(false);
            }
            return Ok(errors);
        };
        if !valid_operation(o) {
            return Ok(vec![format!(
                "invalid_tool_operation_envelope:{kind}:{seq}"
            )]);
        }
        let previous = self.operations.insert(id.into(), o.clone());
        self.modes.insert(id.into(), true);
        if self.operation_owner.is_none() {
            self.operation_owner = Some(text(&o["ownerId"]).into());
        }
        let c = &o["payload"];
        if c["operationId"] != id {
            errors.push(format!("tool_operation_id_mismatch:{id}:{seq}"));
        }
        if o["occurredAt"] != e["ts"] {
            errors.push(format!("tool_operation_timestamp_mismatch:{id}:{seq}"));
        }
        if self.operation_owner.as_deref() != o["ownerId"].as_str() {
            errors.push(format!("tool_operation_owner_mismatch:{id}:{seq}"));
        }
        let expected_epoch = self.cancel_epoch.to_string();
        if c["cancelEpoch"].as_str() != Some(expected_epoch.as_str()) {
            errors.push(format!("tool_operation_cancel_epoch_mismatch:{id}:{seq}"));
        }
        let expected_budget = self
            .budget_seq
            .as_ref()
            .map(|v| json!(js_string(v)))
            .unwrap_or(Value::Null);
        if c["budget"]["snapshotEventSeq"] != expected_budget
            || c["budget"]["exhausted"] != self.budget["exhausted"]
        {
            errors.push(format!("tool_operation_budget_mismatch:{id}:{seq}"));
        }
        if phase == "request" {
            if previous.is_some()
                || o["seq"] != "0"
                || o["generation"] != "0"
                || c["outcome"] != "pending"
            {
                errors.push(format!(
                    "invalid_tool_operation_request_envelope:{id}:{seq}"
                ));
            }
        } else if let Some(prior) = &previous {
            if o["seq"] != increment(text(&prior["seq"]))? {
                errors.push(format!("tool_operation_sequence_mismatch:{id}:{seq}"));
            }
            let generation = if o["runtimeInstanceId"] == prior["runtimeInstanceId"] {
                text(&prior["generation"]).into()
            } else {
                increment(text(&prior["generation"]))?
            };
            if o["generation"] != generation {
                errors.push(format!("tool_operation_generation_mismatch:{id}:{seq}"));
            }
            if o["ownerId"] != prior["ownerId"] || c["deadlineAt"] != prior["payload"]["deadlineAt"]
            {
                errors.push(format!("tool_operation_lineage_mismatch:{id}:{seq}"));
            }
            let a = &prior["payload"]["authority"];
            let b = &c["authority"];
            let valid = match text(&a["state"]) {
                "not_required" => b["state"] == "not_required",
                "granted" => b["state"] == "granted" && a["grantRef"] == b["grantRef"],
                "denied" => b["state"] == "denied",
                _ => b["state"] != "not_required",
            };
            if !valid {
                errors.push(format!(
                    "tool_operation_authority_transition_invalid:{id}:{seq}"
                ));
            }
        } else {
            errors.push(format!(
                "tool_operation_envelope_without_request:{id}:{seq}"
            ));
        }
        let required = ["fs.write_file", "fs.edit_file", "terminal.exec", "mcp.call"]
            .contains(&text(&p["capabilityId"]));
        if required == (c["authority"]["state"] == "not_required") {
            errors.push(format!(
                "tool_operation_authority_requirement_mismatch:{id}:{seq}"
            ));
        }
        let code = text(&p["error"]["code"]);
        if c["outcome"] != outcome(ek, code) {
            errors.push(format!("tool_operation_outcome_mismatch:{id}:{seq}"));
        }
        if phase == "terminal" {
            let a = &c["authority"];
            let prior = previous.as_ref().map(|p| &p["payload"]["authority"]);
            let expected = if !required {
                json!({"state":"not_required","grantRef":null})
            } else if p["authorityGrant"].is_object() {
                let backing = &p["authorityGrant"]["backing"];
                let mut reference = format!(
                    "{}:{}",
                    backing
                        .get("kind")
                        .map(js_string)
                        .unwrap_or("undefined".into()),
                    backing
                        .get("ref")
                        .map(js_string)
                        .unwrap_or("undefined".into())
                );
                if backing["eventSeq"].is_number() {
                    reference.push(':');
                    reference.push_str(&js_string(&backing["eventSeq"]));
                }
                if !valid_ref(&reference) {
                    return Err(());
                }
                json!({"state":"granted","grantRef":reference})
            } else if ["authority.denied", "permission_not_granted"].contains(&code) {
                json!({"state":"denied","grantRef":null})
            } else if prior.is_some_and(|a| a["state"] == "granted" || a["state"] == "denied") {
                prior.unwrap().clone()
            } else {
                json!({"state":"not_evaluated","grantRef":null})
            };
            if a != &expected {
                errors.push(format!(
                    "tool_operation_terminal_authority_mismatch:{id}:{seq}"
                ));
            }
        }
        Ok(errors)
    }
}
fn selected(payload: &Value, keys: &[&str]) -> Value {
    let mut value = json!({});
    copy(&mut value, payload, keys);
    value
}
fn restore<T>(map: &mut HashMap<String, T>, entry: Option<(String, Option<T>)>) {
    if let Some((key, previous)) = entry {
        if let Some(value) = previous {
            map.insert(key, value);
        } else {
            map.remove(&key);
        }
    }
}
pub fn validate_log(events: &[Value]) -> Value {
    let mut s = ValidationState::new();
    for e in events {
        s.advance(e);
    }
    s.verdict()
}
fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !js_trim(s).is_empty())
}
fn closed(v: &Value, keys: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|m| m.len() == keys.len() && keys.iter().all(|k| m.contains_key(*k)))
}
fn valid_ref(s: &str) -> bool {
    !s.is_empty()
        && s.encode_utf16().count() <= 512
        && !s.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}
fn outcome<'a>(ek: Option<EventKind>, code: &str) -> &'a str {
    if ek == Some(EventKind::ToolResolved) {
        return "success";
    }
    if ek != Some(EventKind::ToolFailed) {
        return "pending";
    }
    if [
        "cancelled",
        "operation_cancelled",
        "run_cancelled_before_tool_start",
        "terminal_cancelled",
    ]
    .contains(&code)
    {
        "cancelled"
    } else if [
        "first_chunk_timeout",
        "inter_token_timeout",
        "mcp_call_timed_out",
        "operation_deadline_exceeded",
        "provider_timeout",
        "terminal_timeout",
        "timed_out",
    ]
    .contains(&code)
    {
        "timed_out"
    } else if [
        "approval_rejected",
        "authority.denied",
        "permission_not_granted",
        "run_budget_exhausted",
        "workspace_budget_exhausted",
        "terminal_command_blocked",
        "terminal_command_requires_approval",
    ]
    .contains(&code)
    {
        "rejected"
    } else if [
        "external_agent_interrupted_by_runtime_restart",
        "operation_interrupted",
        "stale_generation",
        "stale_operation",
        "stale_transport",
    ]
    .contains(&code)
    {
        "interrupted"
    } else {
        "failed"
    }
}

#[cfg(test)]
mod core_validation_trials {
    use super::*;
    fn ordered<T>(map: &HashMap<String, T>) -> Vec<(&String, &T)> {
        let mut entries: Vec<_> = map.iter().collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));
        entries
    }
    fn snapshot(state: &ValidationState) -> Value {
        let mut runs: Vec<_> = state.runs.iter().collect();
        runs.sort();
        json!({"count":state.count,"first":state.first_started,"started":state.started,"contract":state.contract,"cancel":state.cancel,"terminal":state.terminal,"errors":state.errors,"diagnostics":state.diagnostics,"runs":runs,"lifecycle":state.lifecycle,"lifecycleIndex":ordered(&state.lifecycle_index),"requests":ordered(&state.requests),"approvals":ordered(&state.approvals),"operations":ordered(&state.operations),"modes":ordered(&state.modes),"question":state.question,"queued":state.queued_questions,"owner":state.operation_owner,"cancelEpoch":state.cancel_epoch,"budget":state.budget,"budgetSeq":state.budget_seq,"trial":state.trial_active})
    }
    #[test]
    fn trial_verdict_matches_whole_fold_and_restores_every_touched_collection() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/fn3-agent-runtime/core-node.json"
        ))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let mut state = ValidationState::new();
            let mut prefix = Vec::new();
            for event in case["events"].as_array().unwrap() {
                let before = snapshot(&state);
                let mut extended = prefix.clone();
                extended.push(event.clone());
                assert_eq!(
                    state.trial(event),
                    validate_log(&extended),
                    "trial {}",
                    case["name"]
                );
                assert_eq!(snapshot(&state), before, "rollback {}", case["name"]);
                assert_eq!(
                    state.trial(event),
                    validate_log(&extended),
                    "repeat {}",
                    case["name"]
                );
                state.advance(event);
                prefix = extended;
                assert_eq!(
                    state.verdict(),
                    validate_log(&prefix),
                    "commit {}",
                    case["name"]
                );
            }
            assert_eq!(state.verdict(), case["validation"], "TS {}", case["name"]);
        }
    }
    #[test]
    fn required_metadata_excludes_historical_inputs_questions_and_native_params() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/fn3-agent-runtime/core-node.json"
        ))
        .unwrap();
        let mut state = ValidationState::new();
        state.advance(&fixture["journalEvents"][0]);
        let run = fixture["journalEvents"][0]["runId"].clone();
        let tool = json!({"toolCallId":"tool_meta","capabilityId":"fixture.echo","providerId":"fixture","input":{"body":"large".repeat(10000)},"cancelPolicy":"boundary_only"});
        let event = |seq, kind, payload| json!({"v":1,"runId":run,"seq":seq,"ts":"2026-10-28T13:00:00.000Z","kind":kind,"payloadV":1,"payload":payload});
        state.advance(&event(2, "tool.requested", tool));
        assert_eq!(
            state.requests["tool_meta"],
            json!({"capabilityId":"fixture.echo","providerId":"fixture"})
        );
        state.advance(&event(3,"approval.requested",json!({"approvalId":"approval_meta","scope":"fixture.echo","toolCallId":"tool_meta","capabilityId":"fixture.echo","providerId":"fixture","nativeRequest":{"harnessId":"fixture","method":"permission","params":{"body":"large".repeat(10000)}}})));
        assert_eq!(
            state.approvals["approval_meta"]["nativeRequest"],
            json!({"harnessId":"fixture","method":"permission"})
        );
        assert_eq!(
            state.approvals["approval_meta"].as_object().unwrap().len(),
            6
        );
        state.advance(&event(4,"user_question.requested",json!({"requestId":"question_meta","toolCallId":"tool_meta","providerId":"fixture","questions":[{"text":"large".repeat(10000)}]})));
        assert_eq!(
            state.question.as_ref().unwrap().0,
            json!({"requestId":"question_meta","toolCallId":"tool_meta","providerId":"fixture"})
        );
    }

    /// Two questions a turn asked at once, then the state after them.
    fn asked_twice(fixture: &Value) -> (ValidationState, impl Fn(u64, &str, Value) -> Value) {
        let mut state = ValidationState::new();
        let run = fixture["journalEvents"][0]["runId"].clone();
        let event = move |seq: u64, kind: &str, payload: Value| json!({"v":1,"runId":run,"seq":seq,"ts":"2026-10-28T13:00:00.000Z","kind":kind,"payloadV":1,"payload":payload});
        state.advance(&fixture["journalEvents"][0]);
        for (seq, tool) in [(2, "tool_a"), (3, "tool_b")] {
            state.advance(&event(seq, "tool.requested", json!({"toolCallId":tool,"capabilityId":"fixture.echo","providerId":"fixture","input":{},"cancelPolicy":"boundary_only"})));
        }
        for (seq, id) in [(4, "q_1"), (5, "q_2")] {
            state.advance(&event(seq, "user_question.requested", question(id, "tool_a")));
        }
        (state, event)
    }
    fn question(id: &str, tool: &str) -> Value {
        json!({"requestId":id,"toolCallId":tool,"providerId":"fixture","questions":[{"id":"q"}]})
    }
    fn core_fixture() -> Value {
        serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/core-node.json")).unwrap()
    }
    #[test]
    fn several_questions_wait_only_under_their_own_ids_on_one_tool_call() {
        let (mut state, event) = asked_twice(&core_fixture());
        assert_eq!(state.errors, Vec::<String>::new());
        let question_errors = |state: &mut ValidationState, kind: &str, payload: Value| {
            let before = snapshot(state);
            let verdict = state.trial(&event(6, kind, payload));
            assert_eq!(snapshot(state), before, "a refused or tried event leaves nothing behind");
            verdict.to_string().contains("user_question_")
        };
        for (id, tool) in [("q_1", "tool_a"), ("q_2", "tool_a"), ("q_3", "tool_b"), ("bad id", "tool_a")] {
            assert!(question_errors(&mut state, "user_question.requested", question(id, tool)), "{id} on {tool}");
        }
        assert!(!question_errors(&mut state, "user_question.requested", question("q_3", "tool_a")));
        assert!(question_errors(&mut state, "user_question.answered", question("q_9", "tool_a")), "an id nobody asked");
        assert!(question_errors(&mut state, "user_question.answered", question("q_2", "tool_b")), "another tool call");
        assert!(question_errors(&mut state, "user_question.resume_started", question("q_2", "tool_a")), "before its answer");
        state.advance(&event(6, "user_question.answered", question("q_2", "tool_a")));
        state.advance(&event(7, "user_question.resume_started", question("q_2", "tool_a")));
        assert!(question_errors(&mut state, "user_question.answered", question("q_2", "tool_a")), "answered once");
        state.advance(&event(8, "user_question.cancelled", question("q_1", "tool_a")));
        assert_eq!(state.errors, Vec::<String>::new());
    }
    #[test]
    fn a_saved_cursor_keeps_the_second_question_and_an_older_one_still_loads() {
        let (state, event) = asked_twice(&core_fixture());
        let saved = state.snapshot_value().unwrap();
        let mut read = ValidationState::from_snapshot(&mut saved.clone(), 5).unwrap();
        assert_eq!(snapshot(&read), snapshot(&state));
        read.advance(&event(6, "user_question.answered", question("q_2", "tool_a")));
        assert_eq!(read.errors, Vec::<String>::new());
        let mut older = saved;
        older.as_object_mut().unwrap().remove("queued_questions");
        assert!(ValidationState::from_snapshot(&mut older, 5).unwrap().queued_questions.is_empty());
    }
}

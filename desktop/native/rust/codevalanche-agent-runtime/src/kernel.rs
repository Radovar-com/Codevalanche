//! Retained chat kernel slice: legacy upcasting, exact projections, and degradation.
use crate::projection::*;
use crate::projection_legacy_strings::ShadowStrings;
pub use crate::projection_legacy_strings::WireEvent;
pub use crate::projection_wire::WireProjection;
use crate::projection_wire::{tool_key, OutputUnits};
use crate::{AgentError, AgentResult};
use serde_json::{json, Value};

pub(crate) fn remove_private_studio_send(event: &mut Value) {
    if EventKind::of(event) == Some(EventKind::RunStarted) {
        if let Some(payload) = event.get_mut("payload").and_then(Value::as_object_mut) {
            payload.shift_remove("studioSendV1");
        }
    }
}
#[path = "kernel_validation.rs"]
mod validation;
#[path = "kernel_projects.rs"]
mod projects;
#[path = "kernel_run_status.rs"]
mod run_status;
#[path = "kernel_event_kind.rs"]
mod event_kind;
pub use projects::is_project_stream;
pub(crate) use run_status::{RunStatus, StudioStatus};
pub use validation::validate_log;
pub(crate) use validation::ValidationState;
pub use event_kind::KINDS;
pub(crate) use event_kind::{EventKind, QuestionStatus, ToolStatus};
/// P10: the wire statuses a run in `status` may move to next (`None` for an unknown status).
pub fn allowed_next_statuses(status: &str) -> Option<Vec<&'static str>> {
    RunStatus::from_wire(&json!(status)).map(|status| status.allowed_next().iter().map(|next| next.wire()).collect())
}
pub fn empty_state() -> Value {
    json!({"runId":null,"parentRunId":null,"correlationId":null,"status":RunStatus::Idle,"startedAt":null,"actor":null,"workspace":null,"goal":null,"engine":null,"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null,"retryOfRunId":null,"effectivePermissions":[],"toolCalls":[],"planProposals":[],"evidence":[],"claimWaivers":[],"budget":{"entries":[],"exhausted":false,"blockingReasons":[]},"externalDiffDecisions":[],"pendingUserQuestion":null,"pendingApprovalIds":[],"cancelRequested":false,"finishedAt":null,"failedReason":null,"recovery":null,"degradedEvents":[]})
}
pub fn upcast(event: &Value) -> std::borrow::Cow<'_, Value> {
    if EventKind::of(event) == Some(EventKind::ToolResolved) && event["payloadV"] == 0 {
        let p = &event["payload"];
        let mut e = event.clone();
        e["payloadV"] = json!(1);
        let mut payload = json!({"capabilityId":if truthy(&p["capabilityId"]){p["capabilityId"].clone()}else{json!("unknown")},"providerId":if truthy(&p["providerId"]){p["providerId"].clone()}else{json!("unknown")}});
        copy(&mut payload, p, &["toolCallId"]);
        if let Some(result) = p.get("result") {
            payload["output"] = result.clone();
        }
        e["payload"] = payload;
        std::borrow::Cow::Owned(e)
    } else {
        std::borrow::Cow::Borrowed(event)
    }
}
pub fn replay(events: &[Value]) -> AgentResult<Value> {
    replay_for_wire(events)?.try_value()
}
pub fn replay_for_wire(events: &[Value]) -> AgentResult<WireProjection> {
    let mut s = WireProjection::empty();
    for e in events {
        apply_projection(&mut s, e)?;
    }
    Ok(s)
}
pub fn replay_wire_events(events: &[WireEvent]) -> AgentResult<WireProjection> {
    let Some(first) = events.first() else {
        return Ok(WireProjection::empty());
    };
    if events
        .iter()
        .all(|e| std::sync::Arc::ptr_eq(&e.shadows, &first.shadows))
    {
        let mut state = WireProjection::with_shadows(first.shadows.clone());
        for event in events {
            apply_projection(&mut state, &event.value)?;
        }
        return Ok(state);
    }
    // Reopened/paged histories can carry different per-open handles for the
    // same exact JS string. Re-intern wire strings once before ID comparisons.
    let mut table = crate::projection_legacy_strings::StringTable::default();
    let values = events
        .iter()
        .map(|e| table.decode(&e.json_stringify()))
        .collect::<AgentResult<Vec<_>>>()?;
    let mut state = WireProjection::with_shadows(table.snapshot());
    for value in values {
        apply_projection(&mut state, &value)?;
    }
    Ok(state)
}
pub(crate) fn projection_with_shadows(shadows: std::sync::Arc<ShadowStrings>) -> WireProjection {
    WireProjection::with_shadows(shadows)
}
pub(crate) fn empty_projection() -> WireProjection {
    WireProjection::empty()
}
pub(crate) fn apply_projection(state: &mut WireProjection, event: &Value) -> AgentResult<()> {
    let event = upcast(event);
    apply(std::sync::Arc::make_mut(&mut state.state), &event, &mut state.outputs, &state.shadows)?;
    if EventKind::of(&event) == Some(EventKind::RunStarted) {
        state.scalars.remove("retryOfRunId");
        if let Some(raw) = event["payload"]["retryOfRunId"]
            .as_str()
            .filter(|s| crate::projection_legacy_strings::contains_handle(s, &state.shadows))
        {
            let units = crate::projection_legacy_strings::trim_units(
                &crate::projection_legacy_strings::resolve_units(raw, &state.shadows),
            );
            if units.is_empty() {
                std::sync::Arc::make_mut(&mut state.state)["retryOfRunId"] = Value::Null;
            } else {
                state.scalars.insert("retryOfRunId".into(), units);
            }
        }
    }
    Ok(())
}
pub fn assert_mutation_allowed(state: &Value) -> AgentResult<()> {
    let entries = array(&state["degradedEvents"]);
    if entries.is_empty() {
        return Ok(());
    }
    let details = entries
        .iter()
        .map(|e| {
            format!(
                "{}:{}:{}",
                text(&e["reason"]),
                text(&e["kind"]),
                js_string(&e["payloadV"])
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    Err(AgentError::new(
        409,
        "run_state_degraded",
        format!("run_state_degraded:{details}"),
    ))
}
/// Appends to one of the state's lists; the initial state creates every one as an array.
fn push_to(list: &mut Value, item: Value) {
    if let Some(list) = list.as_array_mut() {
        list.push(item);
    }
}
/// The questions a run still waits on or has not carried on from, the one on the owner's
/// screen first: `pendingUserQuestion`, then `queuedUserQuestions` (a turn may ask several at
/// once; the field is there only while it does).
pub fn open_questions(s: &Value) -> Vec<Value> {
    Some(&s["pendingUserQuestion"])
        .filter(|q| QuestionStatus::open(&q["status"]))
        .into_iter()
        .chain(array(&s["queuedUserQuestions"]))
        .cloned()
        .collect()
}
/// `pendingUserQuestion` is the oldest question that waits for its answer; without one it
/// stays the last asked. Settled ones leave the queue.
fn show_waiting_question(s: &mut Value) {
    let mut open = open_questions(s);
    open.retain(|q| QuestionStatus::open(&q["status"]));
    if !open.is_empty() {
        let first = open.iter().position(|q| QuestionStatus::Waiting.is(&q["status"])).unwrap_or(0);
        s["pendingUserQuestion"] = open.remove(first);
    }
    if !open.is_empty() {
        s["queuedUserQuestions"] = Value::Array(open);
    } else if let Some(state) = s.as_object_mut() {
        state.remove("queuedUserQuestions");
    }
}
fn lineage(p: &Value, key: &str, code: &str) -> AgentResult<Value> {
    let Some(v) = p.get(key) else {
        return Ok(Value::Null);
    };
    if v.is_null() || v == "" {
        return Ok(Value::Null);
    }
    v.as_str()
        .map(js_trim)
        .filter(|s| valid_id(s))
        .map(|s| json!(s))
        .ok_or_else(|| AgentError::new(400, code, code))
}
fn started_fields(payload: &Value) -> AgentResult<(Value, Value)> {
    let parent = lineage(payload, "parentRunId", "run_parent_id_invalid")?;
    let correlation = lineage(payload, "correlationId", "run_correlation_id_invalid")?;
    if !payload["permissionSnapshot"].is_array() {
        return Err(AgentError::new(
            400,
            "run_permission_snapshot_invalid",
            "run_permission_snapshot_invalid",
        ));
    }
    Ok((parent, correlation))
}
/// Check the only fallible projection fields without copying accumulated state.
pub(crate) fn validate_projection_event(event: &Value) -> AgentResult<()> {
    if event["payloadV"] == 1 && EventKind::of(event) == Some(EventKind::RunStarted) {
        started_fields(&event["payload"])?;
    }
    Ok(())
}
/// P10: a terminal status absorbs every later event (its allowed-next list is
/// empty, as in the client reducer). The event's other facts are still folded.
fn apply(
    s: &mut Value,
    e: &Value,
    outputs: &mut OutputUnits,
    shadows: &ShadowStrings,
) -> AgentResult<()> {
    let before = RunStatus::read(s).filter(|status| status.is_terminal());
    apply_facts(s, e, outputs, shadows)?;
    if let Some(before) = before.filter(|before| RunStatus::read(s) != Some(*before)) {
        before.write(s);
    }
    Ok(())
}
fn apply_facts(
    s: &mut Value,
    e: &Value,
    outputs: &mut OutputUnits,
    shadows: &ShadowStrings,
) -> AgentResult<()> {
    let p = &e["payload"];
    let known = EventKind::of(e);
    let kind = match known {
        Some(kind) if e["payloadV"] == 1 => kind,
        _ => {
            let reason = if e["payloadV"] != 1 {
                "unsupported_payload_version"
            } else {
                "unknown_event_kind"
            };
            let mut d = json!({});
        copy(&mut d, e, &["seq", "kind", "payloadV"]);
            d["reason"] = json!(reason);
            push_to(&mut s["degradedEvents"], d);
            return Ok(());
        }
    };
    match kind {
        EventKind::RunStarted => {
            let (parent, correlation) = started_fields(p)?;
            s["runId"] = e["runId"].clone();
            s["parentRunId"] = parent;
            s["correlationId"] = correlation;
            RunStatus::Running.write(s);
            s["startedAt"] = e["ts"].clone();
            copy(s, p, &["actor", "workspace"]);
            for key in ["goal", "engine"] {
                s[key] = if truthy(&p[key]) {
                    p[key].clone()
                } else {
                    Value::Null
                };
            }
            s["permissionMode"] = if ["edit", "plan", "full"].contains(&text(&p["permissionMode"]))
            {
                p["permissionMode"].clone()
            } else {
                json!("ask")
            };
            // started_fields above refused a snapshot that is not an array.
            let permissions = p["permissionSnapshot"].clone();
            s["permissionSnapshot"] = permissions.clone();
            s["effectivePermissions"] = permissions;
            s["fullAccessAuthority"] = if truthy(&p["fullAccessAuthority"]) {
                p["fullAccessAuthority"].clone()
            } else {
                Value::Null
            };
            s["retryOfRunId"] = p["retryOfRunId"]
                .as_str()
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .map(|s| json!(s))
                .unwrap_or(Value::Null);
        }
        EventKind::ApprovalRequested => {
            // P10: any request reaching the journal after a Stop, the engine's own too.
            let status = if s["cancelRequested"] == true {
                RunStatus::CancelRequested
            } else {
                RunStatus::WaitingApproval
            };
            status.write(s);
            if !array(&s["pendingApprovalIds"]).contains(&p["approvalId"]) {
                push_to(&mut s["pendingApprovalIds"], p["approvalId"].clone());
            }
        }
        EventKind::ApprovalGranted | EventKind::ApprovalBatched | EventKind::ApprovalRejected => {
            let reject = kind == EventKind::ApprovalRejected;
            let native = truthy(&p["nativeRequest"]);
            if !reject || !native {
                let mut permission = json!({});
                copy(&mut permission, p, &["scope"]);
                if reject {
                    permission["grant"] = json!("deny");
                } else {
                    copy(&mut permission, p, &["grant"]);
                }
                copy(&mut permission, p, &["boundary"]);
                if let Some(list) = s["effectivePermissions"].as_array_mut() {
                    list.retain(|x| {
                        x.get("scope") != permission.get("scope")
                            || x.get("boundary") != permission.get("boundary")
                    });
                    list.push(permission);
                }
            }
            if let Some(pending) = s["pendingApprovalIds"].as_array_mut() {
                pending.retain(|id| id != &p["approvalId"]);
            }
            if reject && !native {
                RunStatus::Failed.write(s);
                s["failedReason"] = json!(format!(
                    "approval_rejected:{}",
                    p.get("scope").map(js_string).unwrap_or("undefined".into())
                ));
                set_failed_detail(s, None);
            } else {
                approval_status(s);
            }
        }
        EventKind::ToolRequested
        | EventKind::ToolStarted
        | EventKind::ToolProviderEntered
        | EventKind::ToolStdout
        | EventKind::ToolStderr
        | EventKind::ToolExited
        | EventKind::ToolResolved
        | EventKind::ToolFailed
        | EventKind::AuthorityDenied => apply_tool(s, e, kind, outputs, shadows),
        EventKind::RunRecoveryDecision => {
            if !s["recovery"].is_null()
                && s["recovery"]["uncertainToolCallId"] == p["uncertainToolCallId"]
            {
                copy(&mut s["recovery"], p, &["verification"]);
                if let Some(d) = p.get("decision") {
                    s["recovery"]["lastDecision"] = d.clone();
                } else if let Some(recovery) = s["recovery"].as_object_mut() {
                    recovery.shift_remove("lastDecision");
                }
                if truthy(&p["finding"]) {
                    s["recovery"]["finding"] = p["finding"].clone();
                }
                if p["handoffRunId"].as_str().is_some_and(|x| !x.is_empty()) {
                    s["recovery"]["handoffRunId"] = p["handoffRunId"].clone();
                }
                if (p["decision"] == "continue" || p["decision"] == "repeat")
                    && !truthy(&p["handoffRunId"])
                {
                    // P10: a choice read after Stop does not undo the Stop.
                    let status = if s["cancelRequested"] == true {
                        RunStatus::CancelRequested
                    } else {
                        RunStatus::Running
                    };
                    status.write(s);
                }
            }
        }
        EventKind::UserQuestionRequested => {
            let mut q = object(p);
            q["status"] = json!(QuestionStatus::Waiting);
            q["requestedAt"] = e["ts"].clone();
            q["answers"] = Value::Null;
            if QuestionStatus::open(&s["pendingUserQuestion"]["status"]) {
                let mut queued = array(&s["queuedUserQuestions"]).to_vec();
                queued.push(q);
                s["queuedUserQuestions"] = Value::Array(queued);
                show_waiting_question(s);
            } else {
                s["pendingUserQuestion"] = q;
            }
            let status = if s["cancelRequested"] == true {
                RunStatus::CancelRequested
            } else {
                RunStatus::WaitingUserInput
            };
            status.write(s);
        }
        EventKind::UserQuestionAnswered
        | EventKind::UserQuestionResumeStarted
        | EventKind::UserQuestionCancelled
        | EventKind::UserQuestionTimedOut => {
            let on_screen = !s["pendingUserQuestion"].is_null() && s["pendingUserQuestion"]["requestId"] == p["requestId"];
            let question = if on_screen {
                Some(&mut s["pendingUserQuestion"])
            } else {
                s.get_mut("queuedUserQuestions").and_then(Value::as_array_mut)
                    .and_then(|queued| queued.iter_mut().find(|q| q["requestId"] == p["requestId"]))
            };
            if let Some(question) = question {
                question["status"] = json!(QuestionStatus::after(kind));
                if kind == EventKind::UserQuestionAnswered {
                    copy(question, p, &["answers"]);
                }
                show_waiting_question(s);
                // While another question waits, the run stays as it was.
                if !QuestionStatus::Waiting.is(&s["pendingUserQuestion"]["status"])
                    && (kind == EventKind::UserQuestionAnswered
                        || kind == EventKind::UserQuestionResumeStarted
                        || RunStatus::read(s) == Some(RunStatus::WaitingUserInput))
                {
                    let status = if s["cancelRequested"] == true {
                        RunStatus::CancelRequested
                    } else {
                        RunStatus::Running
                    };
                    status.write(s);
                }
            }
        }
        EventKind::PlanProposed => push_to(&mut s["planProposals"], object(p)),
        EventKind::EvidenceAdded => push_to(&mut s["evidence"], object(p)),
        EventKind::ClaimWaived => replace_last(&mut s["claimWaivers"], "claimId", object(p)),
        EventKind::BudgetUpdated => s["budget"] = reduce_budget(&s["budget"], p),
        EventKind::ExternalDiffDecisionRequested | EventKind::ExternalDiffDecided => {
            let mut next = object(p);
            let requested = kind == EventKind::ExternalDiffDecisionRequested;
            let prior = array(&s["externalDiffDecisions"])
                .iter()
                .find(|x| x["approvalId"] == p["approvalId"])
                .cloned()
                .unwrap_or(Value::Null);
            next["status"] = json!(if requested { "requested" } else { "decided" });
            next["requestedAt"] = if requested {
                e["ts"].clone()
            } else if truthy(&prior["requestedAt"]) {
                prior["requestedAt"].clone()
            } else {
                Value::Null
            };
            next["decidedAt"] = if requested {
                Value::Null
            } else {
                e["ts"].clone()
            };
            if requested {
                next["result"] = Value::Null;
                next["applied"] = json!(false);
                next["disposedSandbox"] = json!(false);
            } else {
                copy(
                    &mut next,
                    p,
                    &["result", "applied", "disposedSandbox", "error"],
                );
            }
            replace_last(&mut s["externalDiffDecisions"], "approvalId", next);
        }
        EventKind::RunCancelRequested => {
            // The first request owns the cause, including after a reconnect
            // that only receives the tail of the event journal.
            if s["cancelRequested"] != true
                && !RunStatus::read(s).is_some_and(|status| status.is_terminal())
                && p["reason"] == "stopped_when_codevalanche_closed"
            {
                s["stoppedWhenClosed"] = json!(true);
            }
            s["cancelRequested"] = json!(true);
            RunStatus::CancelRequested.write(s);
        }
        EventKind::RunCancelled | EventKind::RunFinished | EventKind::RunFailed => {
            let status = match kind {
                EventKind::RunCancelled => RunStatus::Cancelled,
                EventKind::RunFinished => RunStatus::Finished,
                _ => RunStatus::Failed,
            };
            status.write(s);
            s["finishedAt"] = e["ts"].clone();
            s["pendingApprovalIds"] = json!([]);
            s["pendingUserQuestion"] = Value::Null;
            if let Some(state) = s.as_object_mut() {
                state.remove("queuedUserQuestions");
            }
            if kind == EventKind::RunCancelled {
                s["cancelRequested"] = json!(false);
            }
            if kind == EventKind::RunFailed {
                let reason = json!(if truthy(&p["reason"]) {
                    js_string(&p["reason"])
                } else {
                    "run_failed".into()
                });
                // The detail belongs to the tool failure it came with; another reason does not carry it.
                if s.get("failedReason") != Some(&reason) {
                    set_failed_detail(s, None);
                }
                s["failedReason"] = reason;
            }
        }
        _ => {}
    }
    Ok(())
}
fn approval_status(s: &mut Value) {
    let status = if s["cancelRequested"] == true {
        RunStatus::CancelRequested
    } else if !array(&s["pendingApprovalIds"]).is_empty() {
        RunStatus::WaitingApproval
    } else {
        RunStatus::Running
    };
    status.write(s);
}
fn apply_tool(
    s: &mut Value,
    e: &Value,
    kind: EventKind,
    outputs: &mut OutputUnits,
    shadows: &ShadowStrings,
) {
    let p = &e["payload"];
    let old = array(&s["toolCalls"])
        .iter()
        .find(|x| x.get("toolCallId") == p.get("toolCallId"))
        .unwrap_or(&Value::Null);
    let mut n = json!({});
    copy(&mut n, p, &["toolCallId", "capabilityId", "providerId"]);
    let interrupted = kind == EventKind::ToolFailed
        && p["error"]["code"] == "external_agent_interrupted_by_runtime_restart";
    n["status"] = match kind {
        EventKind::ToolRequested => json!(ToolStatus::Requested),
        EventKind::ToolStarted => json!(ToolStatus::Running),
        EventKind::ToolResolved => json!(ToolStatus::Resolved),
        EventKind::ToolFailed => json!(if interrupted {
            ToolStatus::NeedsVerification
        } else {
            ToolStatus::Failed
        }),
        _ => {
            if truthy(&old["status"]) {
                old["status"].clone()
            } else {
                json!(if kind == EventKind::AuthorityDenied {
                    ToolStatus::Requested
                } else {
                    ToolStatus::Running
                })
            }
        }
    };
    if kind == EventKind::ToolRequested {
        let key = tool_key(p);
        outputs.remove(&(key.clone(), "stdout".into()));
        outputs.remove(&(key, "stderr".into()));
        copy(&mut n, p, &["cancelPolicy", "input", "operation"]);
        n["stdout"] = json!([]);
        n["stderr"] = json!([]);
    } else {
        n["cancelPolicy"] = if truthy(&old["cancelPolicy"]) {
            old["cancelPolicy"].clone()
        } else {
            json!("boundary_only")
        };
        for channel in ["stdout", "stderr"] {
            n[channel] = if old[channel].is_array() {
                old[channel].clone()
            } else {
                json!([])
            };
        }
        if kind == EventKind::ToolStdout || kind == EventKind::ToolStderr {
            let channel = if kind == EventKind::ToolStdout {
                "stdout"
            } else {
                "stderr"
            };
            n[channel] = crate::projection_wire::bound_output(
                &n[channel],
                p.get("chunk"),
                &tool_key(p),
                channel,
                outputs,
                shadows,
            );
        }
        if kind != EventKind::AuthorityDenied {
            if truthy(&p["operation"]) {
                n["operation"] = p["operation"].clone();
            } else {
                copy(&mut n, old, &["operation"]);
            }
        }
        match kind {
            EventKind::ToolStarted => copy(&mut n, p, &["startedAt"]),
            EventKind::ToolProviderEntered => copy(&mut n, old, &["startedAt"]),
            EventKind::ToolExited => copy(&mut n, p, &["exitCode"]),
            EventKind::ToolResolved => copy(&mut n, p, &["output", "workerBoundary", "authorityGrant"]),
            EventKind::ToolFailed => copy(&mut n, p, &["output", "authorityGrant", "error"]),
            _ => {}
        }
    }
    // TS object spreads overwrite a present old field with `undefined` too.
    // Track assigned keys separately so JSON omission does not accidentally retain it.
    let mut assigned = vec![
        "toolCallId",
        "capabilityId",
        "providerId",
        "status",
        "cancelPolicy",
        "stdout",
        "stderr",
    ];
    if kind == EventKind::ToolRequested {
        assigned.extend(["input", "operation"]);
    } else if kind != EventKind::AuthorityDenied {
        assigned.push("operation");
    }
    match kind {
        EventKind::ToolStarted | EventKind::ToolProviderEntered => assigned.push("startedAt"),
        EventKind::ToolExited => assigned.push("exitCode"),
        EventKind::ToolResolved => assigned.extend(["output", "workerBoundary", "authorityGrant"]),
        EventKind::ToolFailed => assigned.extend(["output", "authorityGrant", "error"]),
        _ => {}
    }
    upsert_tool(&mut s["toolCalls"], n, &assigned);
    if kind == EventKind::ToolResolved
        && s["pendingUserQuestion"]["toolCallId"] == p["toolCallId"]
        && QuestionStatus::Resuming.is(&s["pendingUserQuestion"]["status"])
    {
        s["pendingUserQuestion"]["status"] = json!(QuestionStatus::Resumed);
    }
    if kind == EventKind::ToolFailed {
        if interrupted {
            let confirmed = array(&s["toolCalls"])
                .iter()
                .rev()
                .find(|t| t["toolCallId"] != p["toolCallId"] && ToolStatus::Resolved.is(&t["status"]))
                .map(|t| t["toolCallId"].clone())
                .unwrap_or(Value::Null);
            RunStatus::Interrupted.write(s);
            s["failedReason"] = Value::Null;
            set_failed_detail(s, None);
            s["recovery"] = json!({"interruptedAt":e["ts"],"uncertainToolCallId":p["toolCallId"],"lastConfirmedToolCallId":confirmed,"verification":"required","lastDecision":null});
        } else {
            // P10: a tool cut off by a landed Stop leaves the run cancelling,
            // never `failed` first (a terminal status nothing moves out of).
            let status = if s["cancelRequested"] == true {
                RunStatus::CancelRequested
            } else {
                RunStatus::Failed
            };
            status.write(s);
            if let Some(code) = p["error"].get("code") {
                s["failedReason"] = code.clone();
            } else {
                s.as_object_mut().unwrap().shift_remove("failedReason");
            }
            set_failed_detail(s, failure_detail(&p["error"]["detail"]));
        }
    }
}
/// P04: `readFailureDetail` -- the non-empty text fields of a failure's
/// `error.detail` (a Codex MCP server's name), which the screen names to the
/// owner. The client reducer kept them and the engine dropped them.
fn failure_detail(detail: &Value) -> Option<Value> {
    let fields: serde_json::Map<String, Value> = detail
        .as_object()?
        .iter()
        .filter(|(_, value)| value.as_str().is_some_and(|text| !text.is_empty()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    (!fields.is_empty()).then_some(Value::Object(fields))
}
/// Writes `failedDetail`, or removes it (the client's `delete`): never `null`.
fn set_failed_detail(s: &mut Value, detail: Option<Value>) {
    if let Some(state) = s.as_object_mut() {
        match detail {
            Some(detail) => {
                state.insert("failedDetail".into(), detail);
            }
            None => {
                state.shift_remove("failedDetail");
            }
        }
    }
}
#[cfg(test)]
mod p04_tests {
    use super::*;

    fn event(seq: u64, kind: &str, payload: Value) -> Value {
        json!({"v":1,"runId":"run_p04","seq":seq,"ts":format!("2026-12-06T10:00:0{seq}.000Z"),"kind":kind,"payloadV":1,"payload":payload})
    }

    fn failed_tool(detail: Value) -> Vec<Value> {
        vec![
            event(1, "run.started", json!({"permissionSnapshot":[]})),
            event(2, "tool.requested", json!({"toolCallId":"t1","capabilityId":"mcp.call","providerId":"codex"})),
            event(3, "tool.failed", json!({"toolCallId":"t1","capabilityId":"mcp.call","providerId":"codex","error":{"code":"mcp_server_failed","detail":detail}})),
        ]
    }

    #[test]
    fn a_tool_failure_keeps_the_text_fields_of_its_detail_like_the_client() {
        let state = replay(&failed_tool(json!({"server":"github","attempts":3,"empty":""}))).unwrap();
        assert_eq!(state["status"], "failed");
        assert_eq!(state["failedReason"], "mcp_server_failed");
        assert_eq!(state["failedDetail"], json!({"server":"github"}));
        assert_eq!(state["toolCalls"][0]["status"], "failed");

        let none = replay(&failed_tool(json!({"attempts":3}))).unwrap();
        assert!(none.get("failedDetail").is_none(), "no text field: no detail, never null");
    }

    #[test]
    fn the_detail_leaves_with_its_reason() {
        let mut same = failed_tool(json!({"server":"github"}));
        same.push(event(4, "run.failed", json!({"reason":"mcp_server_failed"})));
        assert_eq!(replay(&same).unwrap()["failedDetail"], json!({"server":"github"}));

        let mut other = failed_tool(json!({"server":"github"}));
        other.push(event(4, "run.failed", json!({"reason":"provider_crashed"})));
        let state = replay(&other).unwrap();
        assert!(state.get("failedDetail").is_none());
        assert_eq!(state["failedReason"], "provider_crashed");
    }

    #[test]
    fn the_kernel_classifies_every_catalogued_kind_and_degrades_the_rest() {
        for kind in KINDS {
            assert!(EventKind::from_wire(kind).is_some(), "{kind}");
        }
        let state = replay(&[
            event(1, "run.started", json!({"permissionSnapshot":[]})),
            event(2, "run.teleported", json!({})),
        ])
        .unwrap();
        assert_eq!(state["degradedEvents"], json!([{"seq":2,"kind":"run.teleported","payloadV":1,"reason":"unknown_event_kind"}]));
        assert_eq!(state["status"], "running");
    }
}

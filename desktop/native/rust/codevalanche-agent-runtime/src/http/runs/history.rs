//! One run's history row, ported from the shared Node presentation owner
//! `buildCodevalancheAgentStudioRunHistoryRow`, and the running-work rows.
//!
//! The row reads only the status ladder, the diff preview's changed paths and
//! the proof card's claim statuses; every value is derived by the same rules
//! the Node helpers use. Text redaction does not change any row field except
//! the de-duplication of redacted diff paths (see `diff_preview`).
use crate::{
    kernel::{self, RunStatus, StudioStatus},
    projection::{array, js_trim, text},
    AgentResult,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
pub use super::history_running::{
    compose as compose_running, locale_compare, running, running_etag, running_with, STALE_AFTER_MS,
};
use super::history_running::run_tasks;
use super::redaction::projection_text;

const EXTERNAL: &str = "external_agent.run";

pub fn running_from_candidates(
    candidates: Vec<(String, Vec<Value>)>,
    total_runs: usize,
    now_ms: i64,
    stale_after_ms: i64,
    worker_active: &dyn Fn(&str) -> bool,
) -> AgentResult<Value> {
    let mut candidates: Vec<_> = candidates
        .into_iter()
        .map(|(id, events)| (id, super::running_read::RunRead::whole(&events)))
        .collect();
    super::history_running::running_from_candidates(
        &mut candidates, total_runs, now_ms, stale_after_ms, worker_active, false,
    )
}

/// The journal gives a run's events in order already: only a list out of order is copied.
pub(super) fn by_seq(events: &[Value]) -> std::borrow::Cow<'_, [Value]> {
    let seq = |event: &Value| event["seq"].as_f64().unwrap_or(0.0);
    if events.is_sorted_by_key(seq) {
        return events.into();
    }
    let mut sorted = events.to_vec();
    sorted.sort_by(|a, b| seq(a).partial_cmp(&seq(b)).unwrap_or(std::cmp::Ordering::Equal));
    sorted.into()
}

#[cfg(test)]
#[test]
fn events_in_order_are_not_copied_and_others_are_sorted() {
    let event = |seq: u64, kind: &str| json!({"seq": seq, "kind": kind});
    let ordered = [event(1, "a"), event(2, "b"), event(2, "c")];
    assert!(matches!(by_seq(&ordered), std::borrow::Cow::Borrowed(_)));
    let mixed = [event(2, "b"), event(1, "a"), event(2, "c")];
    assert_eq!(by_seq(&mixed).as_ref(), ordered);
}

pub(super) fn latest_external(state: &Value) -> Option<&Value> {
    array(&state["toolCalls"])
        .iter()
        .rev()
        .find(|t| t["capabilityId"] == EXTERNAL)
}

pub(super) struct Diff {
    pub approval_id: String,
    pub tool_call_id: String,
    pub worktree_path: String,
    pub changed_paths: Vec<String>,
    pub evidence_count: f64,
}

/// JS `String(value || "")`.
fn js_or_empty(value: &Value) -> String {
    if crate::projection::truthy(value) {
        crate::projection::js_string(value)
    } else {
        String::new()
    }
}

fn dedupe(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for value in values {
        if !out.contains(&value) {
            out.push(value);
        }
    }
    out
}

pub(super) fn diff_paths(content: &str) -> Vec<String> {
    array(&crate::runtime::diffs::parse_paths(content)["paths"])
        .iter()
        .filter_map(|p| p.as_str().map(str::to_owned))
        .collect()
}

/// `buildExternalDiffPreview`, limited to the fields history and proof read:
/// the diff and the omitted paths are redacted before paths are extracted.
pub(super) fn diff_preview(tool: &Value, state: &Value) -> Option<Diff> {
    if tool["status"] != "resolved" {
        return None;
    }
    let output = &tool["output"];
    let artifact = &output["diffArtifact"];
    if !output.is_object() || artifact["format"] != "unified_diff" {
        return None;
    }
    let content = projection_text(&js_or_empty(&artifact["content"]));
    let omitted: Vec<String> = array(&artifact["omittedCreatedPaths"])
        .iter()
        .filter_map(|p| p.as_str().map(projection_text))
        .collect();
    if js_trim(&content).is_empty() && omitted.is_empty() {
        return None;
    }
    let id = text(&tool["toolCallId"]).to_owned();
    let evidence_count = output["evidenceCount"].as_f64().unwrap_or_else(|| {
        array(&state["evidence"])
            .iter()
            .filter(|e| e["toolCallId"] == tool["toolCallId"])
            .count() as f64
    });
    Some(Diff {
        approval_id: format!("external_diff_{id}"),
        changed_paths: dedupe(diff_paths(&content).into_iter().chain(omitted)),
        tool_call_id: id,
        worktree_path: js_or_empty(&output["worktreePath"]),
        evidence_count,
    })
}

pub(super) fn latest_decision<'a>(state: &'a Value, diff: &Diff) -> Option<&'a Value> {
    array(&state["externalDiffDecisions"]).iter().rev().find(|d| {
        d["approvalId"] == json!(diff.approval_id) || d["toolCallId"] == json!(diff.tool_call_id)
    })
}

pub(super) fn pending_remote_approval(state: &Value, events: &[Value]) -> Option<String> {
    let pending: Vec<&str> = array(&state["pendingApprovalIds"])
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for event in events.iter().rev() {
        if event["kind"] != "approval.requested" || event["payload"]["scope"] != "remote.execute" {
            continue;
        }
        let id = event["payload"]["approvalId"].as_str().unwrap_or("");
        if pending.contains(&id) {
            return Some(id.into());
        }
    }
    pending
        .iter()
        .find(|id| id.contains("remote_execute"))
        .map(|id| (*id).to_owned())
}

pub(super) fn studio_status(
    state: &Value,
    remote: bool,
    diff: bool,
    decision: Option<&Value>,
    running_external: bool,
) -> StudioStatus {
    let status = RunStatus::read(state);
    match status {
        Some(RunStatus::Failed) => return StudioStatus::Failed,
        Some(RunStatus::Interrupted) => return StudioStatus::Interrupted,
        Some(RunStatus::Cancelled) => return StudioStatus::Cancelled,
        Some(RunStatus::CancelRequested) => return StudioStatus::CancelRequested,
        _ => {}
    }
    if remote {
        return StudioStatus::WaitingRemoteApproval;
    }
    if status == Some(RunStatus::WaitingUserInput) {
        return StudioStatus::WaitingUserInput;
    }
    if running_external {
        return StudioStatus::RunningExternalAgent;
    }
    if decision.is_some_and(|d| crate::projection::truthy(&d["result"])) {
        return StudioStatus::ExternalDiffDecided;
    }
    if diff {
        return StudioStatus::ExternalDiffReady;
    }
    if status == Some(RunStatus::Finished) {
        return StudioStatus::Finished;
    }
    if !crate::projection::truthy(&state["runId"]) || status == Some(RunStatus::Idle) {
        return StudioStatus::Idle;
    }
    StudioStatus::Running
}

pub(super) struct Proof {
    pub status: &'static str,
    pub claims: Vec<(&'static str, bool)>,
}

pub(super) fn summarize(
    status: StudioStatus,
    diff: Option<&Diff>,
    proof: &Proof,
    decision: Option<&Value>,
    stopped_when_closed: bool,
) -> String {
    if status == StudioStatus::Cancelled && stopped_when_closed {
        return "Stopped when Codevalanche closed.".into();
    }
    match status {
        StudioStatus::WaitingRemoteApproval => "Codevalanche needs permission to continue.".into(),
        StudioStatus::WaitingUserInput => "Codevalanche needs your answer to continue.".into(),
        StudioStatus::Interrupted => {
            "Run interrupted. The last action needs verification before it is repeated.".into()
        }
        StudioStatus::ExternalDiffReady => {
            let count = diff.map_or(0, |d| d.changed_paths.len());
            if count == 1 {
                "Codevalanche proposed 1 file change. Verify first.".into()
            } else {
                format!("Codevalanche proposed {count} file changes. Verify first.")
            }
        }
        StudioStatus::ExternalDiffDecided => match decision {
            Some(d) => decision_summary(d).into(),
            None => "Change review decision was recorded.".into(),
        },
        StudioStatus::Failed => "Run failed.".into(),
        StudioStatus::Cancelled => "Run was cancelled.".into(),
        StudioStatus::CancelRequested => "Run is cancelling.".into(),
        StudioStatus::Finished => match proof.status {
            "verified" => "Run finished with verified proof.".into(),
            "failed" => "Run finished but proof failed.".into(),
            _ => "Run finished; proof is incomplete.".into(),
        },
        StudioStatus::Idle => "No run is active.".into(),
        StudioStatus::Running | StudioStatus::RunningExternalAgent => "Run is active.".into(),
    }
}

fn decision_summary(d: &Value) -> &'static str {
    let disposed = crate::projection::truthy(&d["disposedSandbox"]);
    match text(&d["result"]) {
        "applied" => "Proposed changes were applied to the workspace.",
        "rejected" if disposed => "Proposed changes were rejected and the sandbox was discarded.",
        "rejected" => "Proposed changes were rejected.",
        "cancelled" if disposed => "Change review was cancelled and the sandbox was discarded.",
        "cancelled" => "Change review was cancelled.",
        "blocked" => "Applying proposed changes was blocked.",
        "failed" => "Change review failed.",
        _ => "Change review decision was recorded.",
    }
}

pub(super) fn stopped_when_closed(events: &[Value]) -> bool {
    events
        .iter()
        .find(|e| e["kind"] == "run.cancel.requested")
        .is_some_and(|e| e["payload"]["reason"] == "stopped_when_codevalanche_closed")
}

fn parse_ms(ts: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(ts.as_str()?)
        .ok()
        .map(|t| t.timestamp_millis())
}

fn duration_ms(events: &[Value]) -> Value {
    let Some(started) = events.iter().find(|e| e["kind"] == "run.started") else {
        return Value::Null;
    };
    let Some(terminal) = events.iter().rev().find(|e| {
        matches!(
            text(&e["kind"]),
            "run.finished" | "run.failed" | "run.cancelled"
        )
    }) else {
        return Value::Null;
    };
    let terminal_seq = terminal["seq"].as_f64().unwrap_or(0.0);
    if events.iter().any(|e| {
        e["seq"].as_f64().unwrap_or(0.0) < terminal_seq
            && e["kind"] == "tool.failed"
            && e["payload"]["error"]["code"] == "external_agent_interrupted_by_runtime_restart"
    }) {
        return Value::Null;
    }
    match (parse_ms(&started["ts"]), parse_ms(&terminal["ts"])) {
        (Some(a), Some(b)) if b >= a => json!(b - a),
        _ => Value::Null,
    }
}

pub(super) fn engine_posture(engine: &Value) -> Option<String> {
    if !engine.is_object() {
        return None;
    }
    let mut parts = vec![];
    let push = |parts: &mut Vec<String>, v: Option<String>| {
        if let Some(v) = v.filter(|v| !v.is_empty()) {
            parts.push(v)
        }
    };
    push(&mut parts, engine["source"].as_str().map(str::to_owned));
    push(
        &mut parts,
        engine["reasoningEffort"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|e| format!("effort:{e}")),
    );
    push(
        &mut parts,
        engine["engineKind"].as_str().map(|k| {
            if k == "auto" {
                "auto route".to_owned()
            } else {
                k.to_owned()
            }
        }),
    );
    push(
        &mut parts,
        engine["costPosture"].as_str().map(|p| match p {
            "provider_billing" => "provider billing".to_owned(),
            "local_runtime" => "local runtime".to_owned(),
            other => other.to_owned(),
        }),
    );
    push(
        &mut parts,
        engine["privacyPosture"].as_str().map(|p| match p {
            "local_private" => "local private".to_owned(),
            "remote_api" => "remote API".to_owned(),
            other => other.to_owned(),
        }),
    );
    (!parts.is_empty()).then(|| parts.join(" | "))
}

fn comparable(value: &str) -> String {
    let mut v = js_trim(value).to_owned();
    if let Some(s) = v.strip_prefix('"') {
        v = s.to_owned();
    }
    if let Some(s) = v.strip_suffix('"') {
        v = s.to_owned();
    }
    let v = v.replace('\\', "/");
    v.trim_end_matches('/').to_lowercase()
}

fn exit_code(tool: &Value) -> Option<f64> {
    tool["exitCode"]
        .as_f64()
        .or_else(|| tool["output"]["exitCode"].as_f64())
}

fn derivation_outcome(tool: &Value) -> Option<&str> {
    tool["output"]["derivation"]["outcome"]
        .as_str()
        .or_else(|| tool["input"]["externalDiffVerification"]["derivation"]["outcome"].as_str())
}

fn latest_verification<'a>(state: &'a Value, diff: Option<&Diff>) -> Option<&'a Value> {
    let mut candidates = vec![];
    for tool in array(&state["toolCalls"]).iter().rev() {
        let capability = text(&tool["capabilityId"]);
        if capability == "terminal.exec" {
            if diff.is_none_or(|d| {
                comparable(tool["input"]["cwd"].as_str().unwrap_or("")) == comparable(&d.worktree_path)
            }) {
                candidates.push(tool);
            }
            continue;
        }
        if diff.is_none() && (capability == "preview" || capability == "browser") {
            candidates.push(tool);
        }
    }
    if diff.is_none() {
        return candidates.first().copied();
    }
    candidates
        .iter()
        .find(|t| t["status"] == "resolved" || exit_code(t).is_some())
        .or(candidates.first())
        .copied()
}

fn identity_claim(tool: Option<&Value>) -> Option<&'static str> {
    let manifest = &tool?["output"]["capabilityManifest"];
    if !tool?["output"].is_object() || !manifest.is_object() {
        return None;
    }
    let read = |field: &str| {
        manifest[field]
            .as_str()
            .map(js_trim)
            .filter(|s| !s.is_empty())
    };
    let selected = read("selectedModelId").or_else(|| read("modelId"));
    let executed = read("executedModelId");
    if selected.is_none() && executed.is_none() {
        return None;
    }
    Some(if executed.is_some() { "verified" } else { "unknown" })
}

/// `buildCodevalancheAgentStudioProofCard`, reduced to claim statuses and
/// waiver presence (all a history or running row reads).
pub(super) fn proof(state: &Value, diff: Option<&Diff>, decision: Option<&Value>) -> Proof {
    let external = latest_external(state);
    let mut claims: Vec<(&'static str, &'static str)> = vec![];
    if crate::projection::truthy(&state["engine"]["selectedModelId"]) {
        claims.push(("engine_selected", "verified"));
    }
    if let Some(status) = identity_claim(external) {
        claims.push(("external_agent_model_identity", status));
    }
    if let Some(d) = diff {
        claims.push(("external_diff_artifact", "verified"));
        claims.push((
            "external_diff_paths",
            if d.changed_paths.is_empty() { "unverified" } else { "verified" },
        ));
        claims.push((
            "external_agent_evidence",
            if d.evidence_count > 0.0 { "verified" } else { "unverified" },
        ));
    }
    if let Some(boundary) = external.map(|t| &t["workerBoundary"]) {
        if boundary.is_object() && !crate::projection::truthy(&boundary["clean"]) {
            claims.push(("worker_boundary", "unverified"));
        }
    }
    let verification = latest_verification(state, diff);
    let native_verified = diff.is_some_and(|d| super::history_verification::native_verified(state, d));
    if let Some(v) = verification {
        let code = exit_code(v);
        let failed = v["status"] == "failed" || code.is_some_and(|c| c != 0.0);
        claims.push((
            "verification_command",
            if failed {
                "failed"
            } else if derivation_outcome(v) == Some("unavailable") {
                "unknown"
            } else if v["status"] == "resolved" {
                "verified"
            } else {
                "unverified"
            },
        ));
    } else if native_verified && diff.is_some() {
        claims.push(("verification_command", "verified"));
    } else if diff.is_none()
        && super::history_verification::native_command_evidence(state, external)
    {
        claims.push(("verification_command", "unknown"));
    } else if diff.is_some() || crate::projection::truthy(&state["runId"]) {
        claims.push(("verification_command", "unverified"));
    }
    if RunStatus::read(state) == Some(RunStatus::Failed) {
        claims.push(("run_failed", "failed"));
    }
    if let Some(d) = decision {
        let failed = matches!(text(&d["result"]), "blocked" | "failed");
        claims.push((
            "external_diff_decision",
            if failed {
                "failed"
            } else if crate::projection::truthy(&d["result"]) {
                "verified"
            } else {
                "unverified"
            },
        ));
    }
    // applyProofClaimWaivers: the last waiver per claim id wins.
    let waivers = array(&state["claimWaivers"]);
    let claims: Vec<(&'static str, bool)> = claims
        .into_iter()
        .map(|(id, status)| {
            let waived = waivers.iter().any(|w| w["claimId"] == id) && status != "failed";
            (if waived { "verified" } else { status }, waived)
        })
        .collect();
    let status = if claims.is_empty() {
        "empty"
    } else if claims.iter().any(|(s, _)| *s == "failed") {
        "failed"
    } else if claims.iter().all(|(s, _)| *s == "verified") {
        if claims.iter().any(|(_, w)| *w) {
            "verified-with-waiver"
        } else {
            "verified"
        }
    } else {
        "partial"
    };
    Proof { status, claims }
}

/// The shared core facts both history and running rows read.
pub(super) struct Core {
    pub state: Value,
    pub status: StudioStatus,
    pub summary: String,
    pub proof: Proof,
    pub changed_paths: usize,
    pub decision_result: Value,
}

pub(super) fn core(sorted: &[Value]) -> AgentResult<Core> {
    core_of(kernel::replay(sorted)?, sorted)
}

/// `core` over a state already folded. `events` may leave out tool output and evidence.
fn core_of(state: Value, events: &[Value]) -> AgentResult<Core> {
    let external = latest_external(&state);
    let diff = external.and_then(|t| diff_preview(t, &state));
    let decision = diff.as_ref().and_then(|d| latest_decision(&state, d));
    let remote = pending_remote_approval(&state, events).is_some();
    let running_external = external.is_some_and(|t| matches!(text(&t["status"]), "requested" | "running"));
    let status = studio_status(&state, remote, diff.is_some(), decision, running_external);
    let proof = proof(&state, diff.as_ref(), decision);
    let summary = summarize(
        status,
        diff.as_ref(),
        &proof,
        decision,
        status == StudioStatus::Cancelled && stopped_when_closed(events),
    );
    let decision_paths = decision.map(|d| array(&d["changedPaths"]).len()).unwrap_or(0);
    let changed_paths = if decision_paths > 0 {
        decision_paths
    } else {
        diff.as_ref().map_or(0, |d| d.changed_paths.len())
    };
    let decision_result = decision
        .map(|d| d["result"].clone())
        .filter(crate::projection::truthy)
        .unwrap_or(Value::Null);
    Ok(Core {
        state,
        status,
        summary,
        proof,
        changed_paths,
        decision_result,
    })
}

pub(super) fn workspace_root_from_ref(root_ref: Option<&str>) -> Value {
    match root_ref.and_then(|r| r.strip_prefix("local:")).map(js_trim) {
        Some(root) if !root.is_empty() => json!(root),
        _ => Value::Null,
    }
}

fn non_empty(value: &Value) -> Value {
    if crate::projection::truthy(value) {
        value.clone()
    } else {
        Value::Null
    }
}

/// `buildCodevalancheAgentStudioRunHistoryRow`: `{item, capabilityIds}` or null.
pub fn row(events: &[Value]) -> AgentResult<Value> {
    let sorted = by_seq(events);
    let Some(first) = sorted.first() else {
        return Ok(Value::Null);
    };
    let core = core(&sorted)?;
    let state = &core.state;
    let root_ref = non_empty(&state["workspace"]["rootRef"]);
    let selected = js_trim(text(&state["engine"]["selectedModelId"]));
    // The agent's own choice of model reads the same as in the open conversation.
    let engine_label = if state["engine"]["modelChoice"]["kind"] == "agent_default" {
        json!("Automatic")
    } else if selected.is_empty() {
        Value::Null
    } else {
        match engine_posture(&state["engine"]) {
            Some(posture) => json!(format!("{selected} ({posture})")),
            None => json!(selected),
        }
    };
    let mut counts = json!({"verified":0,"unverified":0,"unknown":0,"failed":0,"waived":0});
    for (status, waived) in &core.proof.claims {
        counts[*status] = json!(counts[*status].as_u64().unwrap_or(0) + 1);
        if *waived {
            counts["waived"] = json!(counts["waived"].as_u64().unwrap_or(0) + 1);
        }
    }
    let last = sorted.last().unwrap();
    let tasks = run_tasks(&sorted);
    let mut row = json!({
        "capabilityIds": array(&state["toolCalls"]).iter().map(|t| t["capabilityId"].clone()).collect::<Vec<_>>(),
        "item": {
            "runId": first["runId"],
            "status": core.status,
            "summary": core.summary,
            "durationMs": duration_ms(&sorted),
            "workspaceId": non_empty(&state["workspace"]["id"]),
            "conversationId": non_empty(&state["workspace"]["conversationId"]),
            "workspaceRoot": workspace_root_from_ref(root_ref.as_str()),
            "workspaceRootRef": root_ref,
            "engineLabel": engine_label,
            "proofCardStatus": core.proof.status,
            "proofVerified": matches!(core.proof.status, "verified" | "verified-with-waiver"),
            "proofClaimCounts": counts,
            "changedPathCount": core.changed_paths,
            "diffDecisionResult": core.decision_result,
            "eventCount": sorted.len(),
            "lastSeq": if crate::projection::truthy(&last["seq"]) { last["seq"].clone() } else { json!(0) },
            "lastTs": if crate::projection::truthy(&last["ts"]) { last["ts"].clone() } else { json!("") },
        }
    });
    // f64: present only when the run published a task list, as the TS row.
    if !tasks.is_null() {
        row["item"]["tasks"] = tasks;
    }
    if let Some(status) = RunStatus::read(state).filter(|_| is_native_run_start(first)) {
        row["item"]["nativeRunStatus"] = json!(status);
    }
    Ok(row)
}

fn is_native_run_start(event: &Value) -> bool {
    event["kind"] == "run.started"
        && event["seq"] == 1
        && event["payload"]["runtimeContractVersion"] == 1
        && event["runId"].as_str().is_some_and(|id| event["payload"]["nativeRunBinding"]["runId"] == id)
}

pub(super) fn running_work_core(state: Value, events: &[Value], journal_verified: bool) -> AgentResult<(Core, &'static str)> {
    let core = core_of(state, events)?;
    // The diff is visible before run.finished; the engine still owns the turn.
    let status = if journal_verified && core.status == StudioStatus::ExternalDiffDecided
        && events.first().is_some_and(is_native_run_start)
    {
        match RunStatus::read(&core.state) {
            Some(status @ (RunStatus::Running | RunStatus::WaitingApproval)) => status.wire(),
            _ => core.status.wire(),
        }
    } else {
        core.status.wire()
    };
    Ok((core, status))
}

pub(super) fn native_approval_revision(events: &[Value], requested_at: usize) -> Option<u64> {
    let start = events.first().filter(|event| is_native_run_start(event))?;
    let (request, later) = events.get(requested_at..)?.split_first()?;
    // Older displayable cards can still supply an attention ID. Their sequence
    // cannot stand for a newer occurrence which the display did not recognize.
    let replaced = later.iter().any(|event| {
        event["kind"] == "approval.requested"
            && event["payload"]["approvalId"] == request["payload"]["approvalId"]
    });
    if request["runId"] != start["runId"] || replaced {
        return None;
    }
    request["seq"].as_u64().filter(|&seq| seq > 0)
}

/// `normalizeCodevalancheAgentStudioWorkspaceRoot`.
pub fn normalize_root(root: Option<&str>) -> Option<String> {
    let value = js_trim(root?);
    if value.is_empty() {
        return None;
    }
    let value = value.replace('\\', "/");
    Some(value.trim_end_matches('/').to_lowercase())
}

/// `matchesCodevalancheAgentStudioRunHistoryFilters`.
pub fn matches_filters(row: &Value, workspace_root: Option<&str>, capability: Option<&str>) -> bool {
    let root_filter = normalize_root(workspace_root);
    let capability = capability.map(js_trim).unwrap_or("");
    root_filter
        .as_ref()
        .is_none_or(|f| normalize_root(row["item"]["workspaceRoot"].as_str()).as_ref() == Some(f))
        && (capability.is_empty()
            || array(&row["capabilityIds"]).iter().any(|c| c == capability))
}

/// `compareCodevalancheAgentStudioRunHistoryItems`: newest committed event first.
pub fn compare(left: &Value, right: &Value) -> std::cmp::Ordering {
    locale_compare(text(&right["lastTs"]), text(&left["lastTs"])).then_with(|| {
        right["lastSeq"]
            .as_f64()
            .unwrap_or(0.0)
            .partial_cmp(&left["lastSeq"].as_f64().unwrap_or(0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
    })
}

pub(super) fn sha256_hex(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

//! FN-7 L7a: automation runs execute as native FN-3 runs.
//!
//! The automation domain (`codevalanche-automations-domain`) owns schedules,
//! catch-up, the delivery authority, run history and its routes. What it asks
//! of a native agent-run owner is [`AgentExecution`]: start a delivery's run,
//! observe it, cancel it. This is that owner over the composed run runtime,
//! ported from Node's automation executor and runner
//! (`app/api/codevalanche-desktop/automations/_agentRunExecutor.ts`,
//! `_runner.ts`):
//!
//! - the run's conversation, `Automation: <name>` with its automation
//!   ownership (`createConversation` in `executeCodevalancheDesktopAutomationRun`);
//! - the model's words: the saved instructions plus the wake trailer, unless
//!   `wakeTool` is remotely off (`buildCodevalancheDesktopAutomationModelPrompt`);
//! - the exact binding and its refusals (`buildCodevalancheDesktopAutomationStartRunPayload`);
//! - `start_run`, `request_tool(external_agent.run)` and one quota-held turn,
//!   in process ([`NativeRuntime::start_hosted_run`]);
//! - the settled run projected as Node projects it (`projectHostedRunResult`,
//!   `buildTerminalAutomationRunRow`) and the fallback thread a run without a
//!   transcript still gets (`persistAutomationRunConversation`);
//! - Cancel: the cooperative `request_cancel`, then the hard abort after the
//!   runner's grace (`armCodevalancheDesktopAutomationCancelEscalation`).
//!
//! The vectors in `tests/fixtures/fn7-automations/automation-executor-node.json`
//! are Node's own answers (`scripts/fn7/automation-executor-oracle.mts`).
use codevalanche_agent_runtime::{runtime::{hosted_runs::HostedStartError, NativeRuntime}, AgentContext};
use codevalanche_desktop_domain_api::automations::{
    self as domain, delivery::CompletionOutcomeV1, delivery::DeliveryLeaseV1, AdmittedContext,
    AgentExecution, DomainError, ExecutionAccepted, ExecutionObservation, ExecutionRequest,
    ExecutionTerminal, Workspace,
};
use super::agents_automations_retention::Retained;
use codevalanche_projects::ProjectsContext;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

// ---------------------------------------------------------------- Node's words

/// ECMAScript `String.prototype.trim`.
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

/// `text.slice(0, 2_000)` over UTF-16 code units. A pair the cut would split
/// is left out whole (JavaScript keeps its lone high half).
pub fn js_slice_2000(value: &str) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in value.chars() {
        units += c.len_utf16();
        if units > 2_000 {
            break;
        }
        out.push(c);
    }
    out
}

/// `redactCodevalancheAgentUserFacingErrorText`.
pub use codevalanche_agent_process::redaction::diagnostic as redact;

/// `formatCodevalancheAutomationWakeTrailer`.
pub fn wake_trailer(wake: &Value) -> String {
    let mut parts = vec![format!("Wake reason: {}", wake["triggerFired"].as_str().unwrap_or(""))];
    if let Some(at) = wake["scheduledForIso"].as_str().filter(|s| !s.is_empty()) {
        parts.push(format!("scheduled for {at}"));
    }
    parts.push(format!("fired at {}", wake["firedAtIso"].as_str().unwrap_or("")));
    let truthy = |v: &Value| v.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan());
    if truthy(&wake["attempt"]) && truthy(&wake["maxAttempts"]) {
        parts.push(format!("attempt {} of {}", wake["attempt"], wake["maxAttempts"]));
    }
    format!("\n\n[Codevalanche automation: {}]", parts.join("; "))
}

/// `buildCodevalancheDesktopAutomationModelPrompt`.
pub fn model_prompt(instructions: &str, wake: Option<&Value>, wake_tool_disabled: bool) -> String {
    match wake {
        Some(wake) if !wake_tool_disabled => format!("{instructions}{}", wake_trailer(wake)),
        _ => instructions.to_owned(),
    }
}

/// The accepted binding of `buildCodevalancheDesktopAutomationStartRunPayload`.
#[derive(Clone, Debug, PartialEq)]
pub struct Binding {
    pub native_permission: Option<Value>,
    pub harness_id: String,
    pub reasoning_effort: Option<String>,
    pub payload: Value,
}

/// `resolveCodevalancheDesktopAutomationHarnessBinding` then the permission
/// rule: the `start_run` payload, or Node's refusal code and sentence.
pub fn start_binding(input: &Value, prompt: &str, workspace: &Value) -> Result<Binding, (&'static str, String)> {
    use codevalanche_agent_runtime::workspace::queue_transport::{classify_selection, Selection};
    let model_id = input["modelId"].as_str().unwrap_or("");
    let Selection::Qualified { driver_id, model_id: model } = classify_selection(model_id) else {
        return Err((
            "automation_model_unqualified",
            format!("Automation model {} does not name a qualified driver.", Value::from(model_id)),
        ));
    };
    let trimmed = |key: &str| input[key].as_str().map(js_trim).unwrap_or("").to_owned();
    let (connection, stored, reasoning) = (trimmed("connectionId"), trimmed("harnessId"), trimmed("reasoningEffort"));
    // 1.1.19 (LOT2 0010, as Node): an older automation saved only the model
    // id. It binds by that id: the driver names the connection and, when no
    // harness was saved, the driver's first supported harness runs it.
    let connection = if connection.is_empty() { driver_id.clone() } else { connection };
    let stored = if stored.is_empty() {
        codevalanche_ai_connections::harness::selectable_for_driver(&driver_id, None).first().map(|id| (*id).to_owned()).unwrap_or_default()
    } else {
        stored
    };
    if stored.is_empty() || !codevalanche_agent_runtime::workspace::queue_dispatch::selectable(&driver_id, &stored) {
        return Err((
            "automation_harness_binding_unavailable",
            "This automation does not name an exact supported native harness. Edit it and reselect the model.".into(),
        ));
    }
    if input.get("reasoningEffort").is_some_and(|v| !v.is_null()) && reasoning.is_empty() {
        return Err((
            "automation_reasoning_binding_unavailable",
            "This automation has an invalid reasoning binding. Edit it and reselect the model.".into(),
        ));
    }
    let permission = domain::normalize_permission(Some(&stored), input.get("nativePermission"));
    if !domain::permission_valid(Some(&stored), permission.as_ref()) {
        return Err((
            "automation_native_permission_required",
            "Select and save a native permission profile, then start a new run. Retries retain the original run's profile.".into(),
        ));
    }
    let mut engine = json!({"selectedModelId": model_id, "source": "manual"});
    if !reasoning.is_empty() {
        engine["reasoningEffort"] = json!(reasoning);
    }
    engine["modelChoice"] = json!({"connectionId": connection, "driverId": driver_id, "modelId": model, "harnessId": stored});
    Ok(Binding {
        native_permission: permission,
        reasoning_effort: (!reasoning.is_empty()).then_some(reasoning),
        payload: json!({"action": "start_run", "acceptedPrompt": prompt, "workspace": workspace, "goal": null, "engine": engine}),
        harness_id: stored,
    })
}

/// The `request_tool` payload of Node's executor.
pub fn tool_request(binding: &Binding, input: &Value, workspace_root: &str, model_prompt: &str, prompt: &str, run_id: &str) -> Value {
    let mut tool_input = json!({
        "nativePermission": binding.native_permission,
        "workspaceRoot": workspace_root,
        "selectedModelId": input["modelId"],
        "prompt": model_prompt,
        "displayPrompt": prompt,
        "modelChoice": binding.payload["engine"]["modelChoice"],
    });
    if let Some(effort) = input["reasoningEffort"].as_str().filter(|s| !s.is_empty()) {
        tool_input["reasoningEffort"] = json!(effort);
    }
    json!({
        "capabilityId": "external_agent.run",
        "providerId": "external-agent",
        "toolCallId": format!("automation_external_{run_id}"),
        "toolInput": tool_input,
    })
}

/// `projectHostedRunResult` (without the state), one iteration.
pub fn project_settled(state: &Value, run_id: &str, turn_error: Option<&str>) -> Value {
    let call = state["toolCalls"]
        .as_array()
        .and_then(|calls| calls.iter().rev().find(|c| c["capabilityId"] == "external_agent.run"));
    let output = call.filter(|c| c["status"] == "resolved").map(|c| &c["output"]).filter(|o| o.is_object());
    let field = |value: Option<&Value>| value.and_then(Value::as_str).unwrap_or("").to_owned();
    let answer = field(output.map(|o| &o["assistantMessage"]));
    let diff = output.map(|o| &o["diffArtifact"]).filter(|d| d.is_object());
    let status = state["status"].as_str().unwrap_or("");
    let base = |ok: bool, status: &str| json!({"runId": run_id, "iterations": 1, "finalText": answer, "ok": ok, "status": status, "pendingDiff": null});
    if matches!(status, "cancel_requested" | "cancelled") {
        return base(false, "cancelled");
    }
    if status == "failed" {
        let nonempty = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
        let code = nonempty(&state["failedReason"])
            .or_else(|| turn_error.filter(|s| !s.is_empty()).map(str::to_owned))
            .unwrap_or_else(|| "automation_hosted_run_failed".into());
        let detail = call
            .filter(|c| c["status"] == "failed")
            .and_then(|c| nonempty(&c["error"]["message"]))
            .map(|m| redact(&m))
            .unwrap_or_default();
        let mut result = base(false, "failed");
        result["error"] = json!(js_slice_2000(&redact(&if detail.is_empty() { code } else { format!("{code}: {detail}") })));
        return result;
    }
    let decisions = state["externalDiffDecisions"].as_array().map_or(0, Vec::len);
    if let (Some(call), Some(diff)) = (call, diff) {
        if !js_trim(diff["content"].as_str().unwrap_or("")).is_empty() && decisions == 0 {
            let id = call["toolCallId"].as_str().unwrap_or("");
            let mut result = base(true, "pending_diff");
            result["pendingDiff"] = json!({
                "toolCallId": id,
                "approvalId": format!("external_diff_{id}"),
                "artifactId": field(Some(&diff["artifactId"])),
                "worktreePath": field(output.map(|o| &o["worktreePath"])),
                "capabilityId": "external_agent.run",
            });
            return result;
        }
    }
    if status == "finished" {
        return base(true, "completed");
    }
    if matches!(status, "waiting_approval" | "waiting_remote_approval" | "waiting_user_input") {
        return base(false, "waiting_approval");
    }
    let mut result = base(false, "failed");
    result["error"] = json!(format!("automation_hosted_run_unsettled:{status}"));
    result
}

/// Whether a hosted run is still its owner's to finish: an executor holds it,
/// or it is parked on a subscription usage limit, which the shell's beat
/// resumes in place once the limit resets (the same predicate the resume
/// uses). Settling a parked run would report a failure the resumed run then
/// contradicts, and would free the delivery for a second execution.
pub fn hosted_run_in_custody(running: bool, state: &Value) -> bool {
    running || codevalanche_agent_runtime::runtime::background_resume::resume_eligible(state)
}

/// The terminal row's own fields (`buildTerminalAutomationRunRow`).
#[derive(Clone, Debug, PartialEq)]
pub struct Settled {
    pub outcome: CompletionOutcomeV1,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub pending_diff_approval_id: Option<String>,
    pub worktree_path: Option<String>,
}

pub fn settle(result: &Value) -> Settled {
    let text = result["finalText"].as_str().unwrap_or("");
    let summary = (!js_trim(text).is_empty()).then(|| text.to_owned());
    let mut settled = Settled { outcome: CompletionOutcomeV1::Failed, summary, error: None, pending_diff_approval_id: None, worktree_path: None };
    match result["status"].as_str().unwrap_or("") {
        "completed" => {
            settled.outcome = if settled.summary.is_some() { CompletionOutcomeV1::Success } else { CompletionOutcomeV1::NoFindings };
        }
        "pending_diff" | "waiting_approval" => {
            settled.outcome = CompletionOutcomeV1::WaitingReview;
            if let Some(diff) = result["pendingDiff"].as_object() {
                settled.pending_diff_approval_id = diff["approvalId"].as_str().map(str::to_owned);
                settled.worktree_path = diff["worktreePath"].as_str().map(str::to_owned);
            }
            settled.summary.get_or_insert_with(|| "Proposed a change. The diff is waiting for your review.".into());
        }
        "max_iterations" => settled.error = Some("agent_loop_max_iterations".into()),
        "cancelled" => {
            settled.outcome = CompletionOutcomeV1::Canceled;
            settled.summary = Some("Canceled before the run finished.".into());
        }
        _ => {
            let error = result["error"].as_str().filter(|s| !s.is_empty()).unwrap_or("agent_loop_failed");
            settled.error = Some(js_slice_2000(&redact(error)));
        }
    }
    settled
}

/// The runner's catch: a run refused before its executor returned.
pub fn settle_thrown(message: &str) -> Settled {
    Settled {
        outcome: CompletionOutcomeV1::Failed,
        summary: None,
        error: Some(js_slice_2000(&redact(message))),
        pending_diff_approval_id: None,
        worktree_path: None,
    }
}

/// `buildAutomationRunFallbackBody`.
pub fn fallback_body(settled: &Settled) -> String {
    if let Some(summary) = settled.summary.as_deref().filter(|s| !s.is_empty()) {
        return summary.to_owned();
    }
    if settled.outcome == CompletionOutcomeV1::Failed {
        return format!("The automation run failed: {}.", settled.error.as_deref().filter(|s| !s.is_empty()).unwrap_or("unknown error"));
    }
    if settled.pending_diff_approval_id.is_some() {
        return "The automation proposed a change. The diff is waiting for your review.".into();
    }
    "The automation run finished without findings.".into()
}

/// `CodevalancheDesktopAutomationHostedRunError`'s message.
pub fn hosted_error(code: &str, detail: &str) -> String {
    if detail.is_empty() {
        format!("codevalanche_desktop_automation_hosted_run_{code}")
    } else {
        format!("codevalanche_desktop_automation_hosted_run_{code}:{detail}")
    }
}

/// The native run a delivery owns: one id per delivery, so a start replayed
/// after a lost answer (or a restart) finds the same run.
pub fn delivery_run_id(delivery_id: &str) -> String {
    let digest = Sha256::digest(delivery_id.as_bytes());
    let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    format!("run_automation_{hex}")
}

// ---------------------------------------------------------------- the owner

/// `RequestLease` of an in-process start: nothing to expire.
struct InProcess;
impl codevalanche_agent_runtime::http::RequestLease for InProcess {
    fn assert_current(&self) -> codevalanche_agent_runtime::AgentResult<()> {
        Ok(())
    }
}

pub fn now_iso() -> String {
    use codevalanche_agent_runtime::clock::RuntimeClock;
    codevalanche_agent_runtime::clock::RealClock.now()
}

/// The admitted principal as the runtime's context.
pub fn agent_context(base: &ProjectsContext, context: &AdmittedContext, prefix: &str) -> AgentContext {
    let now = now_iso();
    let mut projects = base.clone();
    projects.tenant_id = context.tenant_id.clone();
    projects.owner_id = if context.user_id.is_empty() {
        codevalanche_agent_runtime::runtime::background_resume::SCHEDULER_USER.into()
    } else {
        context.user_id.clone()
    };
    projects.now = now.clone();
    AgentContext { projects, request_id: format!("{prefix}_{}", uuid::Uuid::new_v4().simple()), now }
}

/// A delivery that never reached the runtime, settled as Node's runner
/// settles a thrown executor.
#[derive(Clone)]
struct Refused {
    message: String,
    model_id: String,
    conversation_id: Option<String>,
    prompt: String,
    workspace_id: String,
}

/// Node's cancel escalation grace (`CODEVALANCHE_DESKTOP_AUTOMATION_CANCEL_GRACE_MS`).
pub const CANCEL_GRACE: Duration = Duration::from_millis(5_000);

pub struct NativeExecution {
    runtime: Arc<NativeRuntime>,
    base: ProjectsContext,
    user_data: Option<PathBuf>,
    retained: super::agents_automations_retention::Sweeps,
    refused: Mutex<HashMap<String, Refused>>,
    turn_errors: Mutex<HashMap<String, String>>,
    threads: Mutex<HashSet<String>>,
    pub(super) answers: super::agents_automations_answers::Answers,
    grace: Duration,
}

impl NativeExecution {
    pub fn new(runtime: Arc<NativeRuntime>, base: ProjectsContext, user_data: Option<PathBuf>) -> Self {
        Self::with_grace(runtime, base, user_data, CANCEL_GRACE)
    }
    pub fn with_grace(runtime: Arc<NativeRuntime>, base: ProjectsContext, user_data: Option<PathBuf>, grace: Duration) -> Self {
        Self {
            runtime,
            base,
            user_data,
            retained: Arc::default(),
            refused: Mutex::default(),
            turn_errors: Mutex::default(),
            threads: Mutex::default(),
            answers: super::agents_automations_answers::Answers::new(),
            grace,
        }
    }
    fn wake_tool_disabled(&self) -> bool {
        self.user_data
            .as_deref()
            .is_some_and(|dir| crate::remote_features::is_codevalanche_feature_remotely_disabled(dir, "wakeTool"))
    }
    fn conversations(&self, ctx: &AgentContext) -> codevalanche_conversations::Context {
        codevalanche_conversations::Context::new(ctx.projects.clone())
    }
    /// `deps.createConversation`, keyed by the delivery so a replayed start
    /// finds the same row. A failure leaves the run without one, as in Node.
    fn conversation(&self, ctx: &AgentContext, workspace: &Workspace, request: &ExecutionRequest) -> Option<String> {
        let definition = &request.definition;
        let input = json!({
            "title": format!("Automation: {}", definition["name"].as_str().unwrap_or("")),
            "automationOwnership": {"automationId": request.run["automationId"], "kind": if definition["kind"] == "thread_retention" { "heartbeat" } else { "standalone" }},
            // A message sent after the run goes to the model that did the work.
            "modelId": definition["modelId"],
            "reasoningEffort": definition["reasoningEffort"],
            "idempotencyKey": format!("automation-run:{}", request.lease.delivery_id),
        });
        codevalanche_conversations::conversations::create(&self.conversations(ctx), &workspace.id, &input)
            .ok()
            .and_then(|row| row["id"].as_str().map(str::to_owned))
    }
    /// A retention automation's run: the sweep over the project's conversations
    /// (`runCodevalancheWorkspaceThreadRetentionJob`), started once per delivery
    /// and settled by the poll that finds it done. Its row carries the delivery's
    /// run id as `agentRunId` (the domain needs one; Node writes none).
    fn start_retention(&self, request: &ExecutionRequest, ctx: AgentContext, conversation_id: Option<String>, prompt: String) -> ExecutionAccepted {
        let run_id = delivery_run_id(&request.lease.delivery_id);
        let accepted = ExecutionAccepted { conversation_id: conversation_id.clone(), agent_run_id: run_id, run_metadata: Map::new() };
        let key = request.lease.delivery_id.clone();
        let workspace_id = request.workspace.id.clone();
        {
            let Ok(mut retained) = self.retained.lock() else { return accepted };
            // A replayed start finds the sweep it already began.
            if retained.contains_key(&key) {
                return accepted;
            }
            retained.insert(
                key.clone(),
                Retained {
                    model_id: request.definition["modelId"].as_str().unwrap_or("").into(),
                    conversation_id,
                    prompt,
                    workspace_id: workspace_id.clone(),
                    settlement: None,
                },
            );
        }
        let conversations = self.conversations(&ctx);
        super::agents_automations_retention::begin(self.retained.clone(), key, workspace_id, conversations, self.user_data.clone(), now_ms());
        accepted
    }
    fn refuse(&self, request: &ExecutionRequest, conversation_id: Option<String>, prompt: &str, message: String) -> ExecutionAccepted {
        let run_id = delivery_run_id(&request.lease.delivery_id);
        if let Ok(mut refused) = self.refused.lock() {
            refused.insert(
                request.lease.delivery_id.clone(),
                Refused {
                    message,
                    model_id: request.definition["modelId"].as_str().unwrap_or("").into(),
                    conversation_id: conversation_id.clone(),
                    prompt: prompt.into(),
                    workspace_id: request.workspace.id.clone(),
                },
            );
        }
        ExecutionAccepted { conversation_id, agent_run_id: run_id, run_metadata: Map::new() }
    }
    fn terminal(&self, lease: &DeliveryLeaseV1, settled: &Settled, model_id: String, proof: String) -> ExecutionObservation {
        self.terminal_with(lease, settled, model_id, proof, Map::new())
    }
    /// The terminal observation, with the row fields the run kept besides its
    /// outcome (a retention run's undo receipt).
    fn terminal_with(&self, lease: &DeliveryLeaseV1, settled: &Settled, model_id: String, proof: String, mut metadata: Map<String, Value>) -> ExecutionObservation {
        if let Some(error) = &settled.error {
            metadata.insert("error".into(), json!(error));
        }
        if let Some(path) = settled.worktree_path.as_deref().filter(|s| !s.is_empty()) {
            metadata.insert("worktreePath".into(), json!(path));
        }
        ExecutionObservation::Terminal(Box::new(ExecutionTerminal {
            run_id: lease.run_id.clone(),
            delivery_id: lease.delivery_id.clone(),
            outcome: settled.outcome.clone(),
            effect_proof_id: proof,
            selected_model_id: model_id,
            run_metadata: metadata,
            summary: settled.summary.clone(),
            findings: Vec::new(),
            changed_paths: Vec::new(),
            pending_diff_approval_id: settled.pending_diff_approval_id.clone(),
        }))
    }
    /// `persistAutomationRunConversation`: a run whose transcript the runtime
    /// did not write still gets its thread, then the row is touched. Messages
    /// the runtime wrote are never written twice. Best effort, once per run.
    fn persist_thread(&self, ctx: &AgentContext, workspace_id: &str, conversation_id: &str, run_id: &str, prompt: &str, model_id: &str, settled: &Settled) {
        if !self.threads.lock().map(|mut done| done.insert(run_id.to_owned())).unwrap_or(false) {
            return;
        }
        use codevalanche_conversations::messages::{self, AppendAuthority, Message};
        let conversations = self.conversations(ctx);
        let existing: HashSet<String> = messages::list(&conversations, workspace_id, conversation_id)
            .map(|rows| rows.into_iter().map(|m| m.id).collect())
            .unwrap_or_default();
        let created = now_iso();
        let message = |id: String, role: &str, title: &str, body: String| -> Option<Message> {
            serde_json::from_value(json!({
                "id": id, "conversationId": conversation_id, "role": role, "title": title, "body": body,
                "createdAt": created, "modelId": model_id, "runId": run_id,
            }))
            .ok()
        };
        let mut rows = Vec::new();
        if !existing.contains(&format!("desktop-run-user:{run_id}")) {
            rows.extend(message(format!("automation-run-user:{run_id}"), "user", "Prompt", prompt.to_owned()));
        }
        if !existing.contains(&format!("desktop-run-assistant:{run_id}")) {
            rows.extend(message(format!("automation-run-assistant:{run_id}"), "assistant", model_id, fallback_body(settled)));
        }
        rows.retain(|m| !existing.contains(&m.id));
        if !rows.is_empty() {
            let _ = messages::append(&conversations, workspace_id, conversation_id, &rows, AppendAuthority::Client);
        }
        if let Some(touch) = message(format!("automation-run-assistant:{run_id}"), "assistant", model_id, String::new()) {
            let _ = codevalanche_conversations::conversations::touch(&conversations, workspace_id, conversation_id, &touch);
        }
    }
}

fn unavailable(code: &str) -> DomainError {
    DomainError::new(503, code)
}

impl AgentExecution for NativeExecution {
    fn routines_held(&self, workspace: &Workspace) -> bool { super::missions::engine().is_some_and(|m| m.starts_nothing(&workspace.id)) }
    fn waits_outside(&self, _: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1) -> domain::Result<bool> {
        let view = self.runtime.hosted_run_view(&delivery_run_id(&lease.delivery_id)).map_err(|error| unavailable(&error.code))?;
        Ok(view.is_some_and(|view| super::agents_automations_waiting::waits_outside(view.running, &view.state)))
    }
    fn answer_fate(&self, context: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1) -> domain::Result<domain::AnswerFate> {
        self.answers.fate(&self.runtime, || agent_context(&self.base, context, "req_automation_answer"), lease)
    }
    fn give_answer(&self, context: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1, answer: &domain::delivery::UndeliveredAnswerV1, fate: domain::AnswerFate) -> domain::Result<bool> {
        self.answers.give(&self.runtime, agent_context(&self.base, context, "req_automation_answer"), lease, answer, fate)
    }
    fn pending_admission(&self, _: &AdmittedContext, workspace: &Workspace, lease: &DeliveryLeaseV1) -> domain::Result<Option<String>> {
        if !domain::is_mission_routine_id(lease.authority_id.as_str().rsplit(':').next().unwrap_or_default()) { return Ok(None); }
        self.runtime.store.last_committed_head().map_err(|e|unavailable(&e.code))?;
        let id=delivery_run_id(&lease.delivery_id);
        // SQL unavailability is an error, but no receipt plus native absence
        // is the recoverable crash between the durable claim and preparation.
        if let Some(saved)=super::missions_routines::saved_execution(workspace,lease)? {
            super::missions_routines::receipt_selected_model(&saved)?;
        }
        if !self.refused.lock().map_err(|_|unavailable("automation_state_poisoned"))?.contains_key(&lease.delivery_id)
            && self.runtime.hosted_run_view(&id).map_err(|e|unavailable(&e.code))?.is_none() {
            return Ok(Some(format!("native-never-admitted:{id}")));
        }
        Ok(None)
    }
    fn mission_selected_model(&self, workspace: &Workspace, lease: &DeliveryLeaseV1) -> domain::Result<Option<String>> {
        if !domain::is_mission_routine_id(lease.authority_id.as_str().rsplit(':').next().unwrap_or_default()) { return Ok(None); }
        let saved=super::missions_routines::saved_execution(workspace,lease)?
            .ok_or_else(||unavailable("mission_routine_receipt_missing"))?;
        super::missions_routines::receipt_selected_model(&saved).map(Some)
    }
    fn start(&self, request: &ExecutionRequest) -> domain::Result<ExecutionAccepted> {
        // The domain retains an unavailable delivery for retry. Do not create
        // its conversation/retention effects or manufacture an accepted refusal
        // merely because the journal's full verification is still running.
        self.runtime.store.last_committed_head().map_err(|error| unavailable(&error.code))?;
        if domain::is_mission_routine_id(request.definition["automationId"].as_str().unwrap_or_default()) {
            let run_id=delivery_run_id(&request.lease.delivery_id);
            let prepared=super::missions_routines::execution(request,&run_id)?;
            // Admission's gate also protects an owner turn still preparing.
            // Busy leaves the saved exact delivery pending for the existing beat.
            let mut effective=request.clone();
            effective.definition["modelId"]=prepared.start["engine"]["selectedModelId"].clone();
            match self.runtime.start_hosted_run_if_idle(&prepared.context,&prepared.start,&prepared.tool) {
                Ok(_)=>{},
                Err(HostedStartError::Start(error)) if error.code=="conversation_run_already_running"=>{},
                Err(HostedStartError::Start(error))=>return Ok(self.refuse(&effective,Some(prepared.conversation_id),request.definition["instructions"].as_str().unwrap_or_default(),hosted_error("start_refused",&error.code))),
                Err(HostedStartError::Dispatch{error,..})=>return Ok(self.refuse(&effective,Some(prepared.conversation_id),request.definition["instructions"].as_str().unwrap_or_default(),hosted_error("dispatch_refused",&error.code))),
                Err(HostedStartError::Turn{error,..})=>{
                    if let Ok(mut errors)=self.turn_errors.lock(){errors.insert(run_id.clone(),error.code);}
                }
            }
            return Ok(ExecutionAccepted{conversation_id:Some(prepared.conversation_id),agent_run_id:run_id,run_metadata:Map::new()});
        }
        let ctx = agent_context(&self.base, &request.context, "req_automation_start");
        let definition = &request.definition;
        let conversation_id = self.conversation(&ctx, &request.workspace, request);
        let prompt = definition["instructions"].as_str().unwrap_or("").to_owned();
        if definition["kind"] == "thread_retention" {
            return Ok(self.start_retention(request, ctx, conversation_id, prompt));
        }
        let mut wake = json!({"triggerFired": request.run["triggerFired"], "firedAtIso": request.run["startedAt"]});
        if let Some(at) = request.run["scheduledFor"].as_str() {
            wake["scheduledForIso"] = json!(at);
        }
        wake["attempt"] = request.run["attempt"].clone();
        wake["maxAttempts"] = definition["retryPolicy"]["maxAttempts"].clone();
        let mut words = model_prompt(&prompt, Some(&wake), self.wake_tool_disabled());
        domain::append_automation_stop_instructions(&mut words, definition);
        let workspace = json!({
            "id": if request.workspace.id.is_empty() { None } else { Some(request.workspace.id.as_str()) }, // the project, never a placeholder (ui-1141)
            "rootRef": format!("local:{}", request.workspace.root),
            "conversationId": conversation_id,
        });
        let binding = match start_binding(definition, &prompt, &workspace) {
            Ok(binding) => binding,
            Err((code, message)) => return Ok(self.refuse(request, conversation_id, &prompt, hosted_error(code, &message))),
        };
        // 23 Nov 2026 (Google's consumer terms, switch on): no schedule drives Antigravity.
        if codevalanche_agent_runtime::acp_connections::restricted_antigravity_choice(&self.base.profile_dir, &binding.payload["engine"]["modelChoice"]) {
            let code = codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_REFUSED;
            return Ok(self.refuse(request, conversation_id, &prompt, hosted_error(code, "")));
        }
        let run_id = delivery_run_id(&request.lease.delivery_id);
        let mut start = binding.payload.clone();
        start["admissionKey"] = json!(format!("automation:{}", request.lease.delivery_id));
        start["serverRunId"] = json!(run_id);
        let mut tool = tool_request(&binding, definition, &request.workspace.root, &words, &prompt, &run_id);
        // An account the owner chose is the only one it may run on: once deleted, no other takes its place.
        tool["toolInput"]["exactConnection"] = json!(definition["connectionId"].as_str().is_some_and(|id| !js_trim(id).is_empty()));
        match self.runtime.start_hosted_run(&ctx, &start, &tool) {
            Ok(_) => {}
            Err(HostedStartError::Start(error)) => return Ok(self.refuse(request, conversation_id, &prompt, hosted_error("start_refused", &error.code))),
            Err(HostedStartError::Dispatch { error, .. }) => return Ok(self.refuse(request, conversation_id, &prompt, hosted_error("dispatch_refused", &error.code))),
            Err(HostedStartError::Turn { error, .. }) => { let _ = self.turn_errors.lock().map(|mut errors| errors.insert(run_id.clone(), error.code)); }
        }
        Ok(ExecutionAccepted { conversation_id, agent_run_id: run_id, run_metadata: Map::new() })
    }

    fn cancel(&self, context: &AdmittedContext, _workspace: &Workspace, run: &Value) -> domain::Result<()> {
        self.runtime.store.last_committed_head().map_err(|error| unavailable(&error.code))?;
        let Some(delivery) = run["nativeDelivery"]["deliveryId"].as_str() else {
            return Err(unavailable("native_agent_cancel_identity_mismatch"));
        };
        let id = delivery_run_id(delivery);
        let running = match self.runtime.hosted_run_view(&id) {
            Ok(Some(view)) => view.running,
            // Never admitted, so nothing to stop: the observation settles it.
            Ok(None) => return Ok(()),
            Err(error) => return Err(unavailable(&error.code)),
        };
        let ctx = agent_context(&self.base, context, "req_automation_cancel");
        let _ = self.runtime.api_action(
            &ctx,
            &id,
            &json!({"action": "request_cancel", "autoCancelIfSafe": true, "reason": "automation_cancel_requested"}),
        );
        if running {
            let runtime = self.runtime.clone();
            let grace = self.grace;
            let _ = std::thread::Builder::new().name("automation-cancel-escalation".into()).spawn(move || {
                std::thread::sleep(grace);
                if runtime.hosted_run_view(&id).ok().flatten().is_some_and(|view| view.running) {
                    runtime.abort_active_run(&id);
                }
            });
        }
        Ok(())
    }

    fn observe(&self, context: &AdmittedContext, _workspace: &Workspace, lease: &DeliveryLeaseV1) -> domain::Result<ExecutionObservation> {
        self.runtime.store.last_committed_head().map_err(|error| unavailable(&error.code))?;
        let id = delivery_run_id(&lease.delivery_id);
        let retained = self.retained.lock().map_err(|_| unavailable("automation_state_poisoned"))?.get(&lease.delivery_id).cloned();
        if let Some(retained) = retained {
            let Some(settlement) = retained.settlement else {
                return Ok(ExecutionObservation::Running { agent_run_id: id, conversation_id: None });
            };
            if let Some(conversation) = &retained.conversation_id {
                let ctx = agent_context(&self.base, context, "req_automation_thread");
                self.persist_thread(&ctx, &retained.workspace_id, conversation, &id, &retained.prompt, &retained.model_id, &settlement.settled);
            }
            return Ok(self.terminal_with(lease, &settlement.settled, retained.model_id, format!("native-retention:{id}"), settlement.metadata));
        }
        let refused = self.refused.lock().map_err(|_| unavailable("automation_state_poisoned"))?.get(&lease.delivery_id).cloned();
        if let Some(refused) = refused {
            let settled = settle_thrown(&refused.message);
            if let Some(conversation) = &refused.conversation_id {
                let ctx = agent_context(&self.base, context, "req_automation_thread");
                self.persist_thread(&ctx, &refused.workspace_id, conversation, &id, &refused.prompt, &refused.model_id, &settled);
            }
            return Ok(self.terminal(lease, &settled, refused.model_id, format!("native-refusal:{id}")));
        }
        let Some(view) = super::agents_automations_restart::observed(&self.runtime, || agent_context(&self.base, context, "req_automation_observe"), &id).map_err(|error| unavailable(&error.code))? else {
            return Ok(ExecutionObservation::Absent { proof_id: format!("native-run-absent:{id}") });
        };
        if hosted_run_in_custody(view.running, &view.state) {
            return Ok(ExecutionObservation::Running { agent_run_id: id, conversation_id: None });
        }
        let turn_error = self.turn_errors.lock().ok().and_then(|errors| errors.get(&id).cloned());
        let mut settled = settle(&project_settled(&view.state, &id, turn_error.as_deref()));
        let row = super::agents_automations_restart::row_fields(&mut settled, &view.state);
        let model_id = view.state["engine"]["selectedModelId"].as_str().unwrap_or("").to_owned();
        let workspace = &view.state["workspace"];
        if let (false, Some(wid), Some(conversation)) = (super::agents_automations_restart::left_interrupted(&view.state), workspace["id"].as_str(), workspace["conversationId"].as_str()) {
            let ctx = agent_context(&self.base, context, "req_automation_thread");
            let prompt = view.state["goal"].as_str().or(view.state["acceptedPrompt"].as_str()).unwrap_or("").to_owned();
            self.persist_thread(&ctx, wid, conversation, &id, &prompt, &model_id, &settled);
        }
        let status = view.state["status"].as_str().unwrap_or("unknown").to_owned();
        Ok(self.terminal_with(lease, &settled, model_id, format!("native-run:{id}:{status}"), row))
    }

    /// The delivery's project is no longer registered. Nothing is persisted
    /// for it (its thread and rows went with the project); this only answers
    /// whether an execution of the delivery can still be alive.
    fn observe_unregistered(&self, _context: &AdmittedContext, lease: &DeliveryLeaseV1) -> domain::Result<ExecutionObservation> {
        self.runtime.store.last_committed_head().map_err(|error| unavailable(&error.code))?;
        let id = delivery_run_id(&lease.delivery_id);
        let retained = self
            .retained
            .lock()
            .map_err(|_| unavailable("automation_state_poisoned"))?
            .get(&lease.delivery_id)
            .map(|retained| retained.settlement.is_some());
        let refused = self.refused.lock().map_err(|_| unavailable("automation_state_poisoned"))?.contains_key(&lease.delivery_id);
        let view = if retained.is_some() || refused {
            None
        } else {
            self.runtime.hosted_run_view(&id).map_err(|error| unavailable(&error.code))?
        };
        Ok(match unregistered_observation(retained, refused, view.as_ref().map(|view| (view.running, &view.state))) {
            UnregisteredRun::Alive => ExecutionObservation::Running { agent_run_id: id, conversation_id: None },
            UnregisteredRun::Gone(why) => ExecutionObservation::Absent { proof_id: format!("native-{why}:{id}") },
            UnregisteredRun::Undetermined => ExecutionObservation::Unknown,
        })
    }
}

/// What survives of a delivery whose project is gone.
#[derive(Debug, PartialEq, Eq)]
pub enum UnregisteredRun {
    Alive,
    /// No execution survives; the reason names the proof.
    Gone(&'static str),
    /// Ended with its effects possibly done: kept, never released as absent.
    Undetermined,
}

/// `retained`: a retention delivery, and whether it settled. `refused`: the
/// start was refused, so nothing was admitted. `view`: the hosted run.
pub fn unregistered_observation(retained: Option<bool>, refused: bool, view: Option<(bool, &Value)>) -> UnregisteredRun {
    match (retained, refused, view) {
        (Some(false), _, _) => UnregisteredRun::Alive,
        (Some(true), _, _) => UnregisteredRun::Gone("retention-settled"),
        (None, true, _) => UnregisteredRun::Gone("refusal"),
        (None, false, None) => UnregisteredRun::Gone("run-absent"),
        (None, false, Some((running, state))) if hosted_run_in_custody(running, state) => UnregisteredRun::Alive,
        (None, false, Some((_, state))) => match settle(&project_settled(state, "", None)).outcome {
            CompletionOutcomeV1::Failed | CompletionOutcomeV1::Canceled => UnregisteredRun::Gone("run-ended"),
            _ => UnregisteredRun::Undetermined,
        },
    }
}

// ---------------------------------------------------------------- Projects

/// The workspaces the domain schedules in: Projects' registry for the
/// admitted tenant, each with its `.creator` metadata folder (where Node's
/// ledgers live) and the machine's time zone
/// (`Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"`).
pub struct NativeProjects {
    base: ProjectsContext,
}
impl NativeProjects {
    pub fn new(base: ProjectsContext) -> Self {
        Self { base }
    }
    fn projects(&self, context: &AdmittedContext) -> ProjectsContext {
        agent_context(&self.base, context, "req_automation_projects").projects
    }
}
pub fn local_time_zone() -> String {
    iana_time_zone::get_timezone().ok().filter(|zone| !zone.is_empty()).unwrap_or_else(|| "UTC".into())
}
fn workspace_of(projects: &ProjectsContext, id: &str, root: &str, manifest: &Value) -> Option<Workspace> {
    let metadata = codevalanche_projects::registry::metadata_root(projects, manifest).ok()?;
    Some(Workspace { id: id.into(), root: root.into(), metadata_root: metadata.join(".creator"), time_zone: local_time_zone() })
}
/// The project a tool call is bound to, as the domain addresses it.
pub fn tool_workspace(projects: &ProjectsContext, workspace_id: &str) -> Option<Workspace> {
    let manifest = codevalanche_projects::registry::get(projects, workspace_id).ok()?;
    projects.authorize_workspace(&manifest, "agent.run").ok()?;
    let root = projects.root(&manifest).ok()?;
    workspace_of(projects, workspace_id, &root.to_string_lossy(), &manifest)
}
impl domain::ProjectsAuthority for NativeProjects {
    /// `resolveCodevalancheDesktopAgentWorkspaceAuthorization(root, "agent.run")`; every refusal is its code, answered as 403.
    fn resolve(&self, context: &AdmittedContext, requested_root: &str) -> domain::Result<Workspace> { self.resolve_named(context, requested_root, None) }
    /// The named project is the key on a folder several projects share (ui-1141); one registered elsewhere is refused.
    fn resolve_named(&self, context: &AdmittedContext, requested_root: &str, workspace_id: Option<&str>) -> domain::Result<Workspace> {
        let ctx = agent_context(&self.base, context, "req_automation_projects");
        let found = codevalanche_agent_runtime::http::runs::authorized_root::resolve(&ctx, requested_root, workspace_id, &InProcess).map_err(|code| DomainError::new(403, code))?;
        workspace_of(&ctx.projects, &found.workspace_id, &found.workspace_root, &found.manifest)
            .ok_or_else(|| DomainError::new(403, "workspace_root_not_authorized"))
    }
    /// `listCodevalancheWorkspaces()`: every registered project with a folder.
    fn enumerate(&self, context: &AdmittedContext) -> domain::Result<Vec<Workspace>> {
        let projects = self.projects(context);
        let manifests = codevalanche_projects::registry::list(&projects).map_err(|error| unavailable(&error.code))?;
        Ok(manifests
            .iter()
            .filter_map(|manifest| {
                let id = manifest["id"].as_str()?;
                let root = manifest["rootDir"].as_str().filter(|root| !root.is_empty())?;
                workspace_of(&projects, id, root, manifest)
            })
            .collect())
    }
}

// ---------------------------------------------------------------- the beat

/// `CODEVALANCHE_DESKTOP_BACKGROUND_COALESCE_WINDOW_MS`.
pub const COALESCE_WINDOW_MS: i64 = 45_000;
/// The domain's lease heartbeat cadence (`MAX_HEARTBEAT_INTERVAL_MS`).
pub const POLL_INTERVAL: Duration = Duration::from_secs(20);
/// Told to the sidecar: Node's scheduler, its automation clock and its
/// archive pass stand down while this process owns automations.
pub const OWNER_ENV: &str = "CODEVALANCHE_NATIVE_AUTOMATIONS_OWNER";

/// What the beat did last, for the tick route's `backgroundScheduler`.
#[derive(Default)]
struct BeatHealth {
    last_tick: Option<Value>,
    running: Option<String>,
}

/// `BeatCollaborator`: housekeeping, the archive pass and the scheduler's
/// health as Node's `readCodevalancheDesktopBackgroundSchedulerHealth` shapes it.
pub struct NativeBeat {
    enabled: bool,
    refusal: Option<&'static str>,
    health: Mutex<BeatHealth>,
    archive: Box<dyn Fn(&AdmittedContext, i64) -> domain::Result<Value> + Send + Sync>,
    housekeeping: Option<Arc<super::agents_automations_housekeeping::Housekeeping>>,
}
impl NativeBeat {
    pub fn new(
        enabled: bool,
        refusal: Option<&'static str>,
        archive: Box<dyn Fn(&AdmittedContext, i64) -> domain::Result<Value> + Send + Sync>,
    ) -> Self {
        Self { enabled, refusal, health: Mutex::default(), archive, housekeeping: None }
    }
    /// The housekeeping the beat starts: the expiry of unsent chat
    /// attachments and the retirement of scheduler entries without a definition.
    pub fn with_housekeeping(mut self, housekeeping: Arc<super::agents_automations_housekeeping::Housekeeping>) -> Self {
        self.housekeeping = Some(housekeeping);
        self
    }
}
impl domain::BeatCollaborator for NativeBeat {
    fn housekeeping(&self, context: &AdmittedContext) -> domain::Result<()> {
        if let Some(housekeeping) = &self.housekeeping {
            housekeeping.start(context);
        }
        Ok(())
    }
    fn reconcile_archive(&self, context: &AdmittedContext, now_ms: i64) -> domain::Result<Value> {
        (self.archive)(context, now_ms)
    }
    fn background_health(&self) -> Value {
        let health = self.health.lock().unwrap_or_else(|p| p.into_inner());
        json!({
            "started": self.enabled,
            "notStartedReason": if self.enabled { Value::Null } else { json!("disabled_by_env") },
            "identityRefusal": self.refusal,
            "state": null,
            "lastTick": health.last_tick,
            "lastResume": null,
            "lastVoiceEngineIdleSweep": null,
            "lastUnpublishedRecovery": null,
            "lastPromptQueueWake": null,
            "recentEvents": [],
            "owner": "rust",
        })
    }
}

#[path = "agents_automations_beat_gate.rs"]
mod beat_gate;
pub use beat_gate::{beat_skip, identity_refusal};
pub use super::agents_automations_notifications::publish_state_notification;

/// The scheduler identity of one tenant (`runCodevalancheDesktopSchedulerTask`).
pub fn scheduler_context(tenant: &str) -> AdmittedContext {
    AdmittedContext {
        tenant_id: tenant.into(),
        session_id: "native-scheduler".into(),
        user_id: codevalanche_agent_runtime::runtime::background_resume::SCHEDULER_USER.into(),
    }
}

pub struct Owner {
    pub domain: Arc<domain::AutomationDomain>,
    answers: super::agents_automations_answers::Answers,
    runtime: Arc<NativeRuntime>,
    beat: Arc<NativeBeat>,
    storage_root: PathBuf,
    user_data: Option<PathBuf>,
    created: std::time::Instant,
}
static OWNER: std::sync::OnceLock<Owner> = std::sync::OnceLock::new();

/// The process's automation domain, once composed.
pub fn domain() -> Option<Arc<domain::AutomationDomain>> {
    OWNER.get().map(|owner| owner.domain.clone())
}
/// Whether this process owns automations (Node's clock stands down).
pub fn owned() -> bool {
    OWNER.get().is_some()
}

impl Owner {
    pub fn open(
        profile: PathBuf,
        runtime: Arc<NativeRuntime>,
        base: ProjectsContext,
        values: &std::collections::BTreeMap<String, String>,
        archive: Box<dyn Fn(&AdmittedContext, i64) -> domain::Result<Value> + Send + Sync>,
    ) -> Result<Self, &'static str> {
        let user_data = super::agents_owners_quota::user_data(values);
        let enabled = values.get("CODEVALANCHE_DESKTOP_BACKGROUND_SCHEDULER").map(|v| v.trim()) != Some("0");
        let housekeeping = Arc::new(super::agents_automations_housekeeping::Housekeeping::new(base.clone(), user_data.as_deref()));
        let beat = Arc::new(NativeBeat::new(enabled, identity_refusal(values), archive).with_housekeeping(housekeeping.clone()));
        let agent = Arc::new(NativeExecution::new(runtime.clone(), base.clone(), user_data.clone()));
        let domain = domain::AutomationDomain::open(profile, Arc::new(NativeProjects::new(base.clone())), agent.clone(), beat.clone())
            .map_err(|_| "fn7_automation_store_unavailable")?;
        let domain = Arc::new(domain);
        agent.answers.bind(&domain, &runtime);
        housekeeping.bind(&domain);
        Ok(Self {
            domain,
            answers: agent.answers.clone(),
            runtime,
            beat,
            storage_root: base.storage_root,
            user_data,
            created: std::time::Instant::now(),
        })
    }
    /// Where an answer goes on when the app closed under its agent.
    pub fn bind_runs(&self, runs: &Arc<codevalanche_agent_runtime::http::runs::service::RunsService>) {
        self.answers.bind_runs(runs);
    }
    fn tenants(&self) -> Vec<String> {
        codevalanche_agent_runtime::runtime::background_resume::scheduler_tenants(&self.storage_root)
    }
    /// The automation half of one shell beat: a tick and the archive pass per
    /// tenant with registry entries (`runAutomationTick`), unless coalesced,
    /// refused or inside the boot window. Returns the tenants ticked.
    pub fn beat(&self, now_ms: i64) -> Vec<String> {
        crate::bootstrap::verified_effects::with_verified_journal(&self.runtime.store, || {
            self.beat_verified(now_ms)
        }).unwrap_or_default()
    }
    fn beat_verified(&self, now_ms: i64) -> Vec<String> {
        if !self.beat.enabled {
            return Vec::new();
        }
        let health = self.domain.scheduler_health().unwrap_or(Value::Null);
        let skip = beat_skip(
            health["lastTickAt"].as_str(),
            now_ms,
            self.beat.refusal,
            self.created.elapsed() < codevalanche_agent_runtime::runtime::background_resume::STARTUP_WINDOW,
        );
        let mut ticked = Vec::new();
        if skip.is_none() {
            let tenants = self.tenants();
            // `runCodevalancheDesktopSchedulerTenantTicks`: every tenant, the
            // first failure reported.
            let mut failed: Option<(String, u16)> = None;
            let mut first_error = None;
            for tenant in &tenants {
                match self.domain.run_beat(&scheduler_context(tenant), now_ms) {
                    Ok(_) => ticked.push(tenant.clone()),
                    Err(error) => {
                        failed.get_or_insert((tenant.clone(), error.status));
                        first_error.get_or_insert(error);
                    }
                }
            }
            // A later tenant's good tick clears the health; the page must
            // still show that this beat failed, and why (D-R11-1).
            if let Some(error) = &first_error {
                self.domain.record_tick_error(error, now_ms);
            }
            if let Ok(mut beat) = self.beat.health.lock() {
                beat.last_tick = Some(json!({
                    "ok": failed.is_none(),
                    "status": failed.as_ref().map_or(200, |(_, status)| *status),
                    "tenantCount": tenants.len(),
                    "at": domain::iso(now_ms).unwrap_or_default(),
                }));
            }
        }
        self.publish_notifications();
        ticked
    }
    /// The lease heartbeat and settlement of an admitted run, every 20 s.
    pub fn poll(&self, now_ms: i64) {
        crate::bootstrap::verified_effects::with_verified_journal(&self.runtime.store, || {
            for tenant in self.tenants() {
                let _ = self.domain.poll(&scheduler_context(&tenant), now_ms);
            }
        });
    }
    /// `publishAutomationStateNotifications`: the health source on every
    /// beat, the runs source when the running set changed.
    fn publish_notifications(&self) {
        let Some(profile) = self.user_data.as_deref() else { return };
        let running = self.domain.scheduler_health().map(|h| h["runningRunIds"].to_string()).unwrap_or_default();
        let changed = self
            .beat
            .health
            .lock()
            .map(|mut health| health.running.replace(running.clone()).as_deref() != Some(running.as_str()))
            .unwrap_or(false);
        let directory = profile.join(".state-notifications");
        let _ = publish_state_notification(&directory, "automation-health");
        if changed {
            let _ = publish_state_notification(&directory, "automations");
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The shell beat's automation step (`agents_upkeep::start_beat`).
pub fn beat_once() -> Vec<String> {
    OWNER.get().map(|owner| owner.beat(now_ms())).unwrap_or_default()
}

/// Composes the owner when FN-3's runtime composed and FN-7's flag is on.
/// Returns whether this process owns automations; the sidecar is told so.
pub fn compose(values: &mut std::collections::BTreeMap<String, String>, composed: &super::agents::ComposedRuntime) -> bool {
    if values.get(super::fn7::FLAG).map(String::as_str) != Some("1") || OWNER.get().is_some() {
        return OWNER.get().is_some();
    }
    let env: std::collections::HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let Some(mut base) = crate::native_route_extensions::agents::base_context(&env) else { return false };
    base.authorization = Some(super::agents::runtime_tier(composed).authorization);
    let Some(profile) = super::agents_owners_quota::user_data(values) else { return false };
    let archive = super::agents_automations_archive::reconciler(values, base.clone());
    let owner = match Owner::open(profile, composed.runtime.clone(), base, values, archive) {
        Ok(owner) => owner,
        Err(code) => {
            crate::logging::boot_event("native.fn7-automations", "unavailable", Some(json!({"errorCode": code})));
            return false;
        }
    };
    owner.bind_runs(&composed.runs);
    if OWNER.set(owner).is_err() {
        return true;
    }
    let _ = std::thread::Builder::new().name("automation-poll".into()).spawn(|| loop {
        std::thread::sleep(POLL_INTERVAL);
        if let Some(owner) = OWNER.get() {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| owner.poll(now_ms())));
        }
    });
    values.insert(OWNER_ENV.into(), "rust".into());
    crate::logging::boot_event("native.fn7-automations", "ok", None);
    true
}

#[cfg(test)]
#[path = "agents_automations_tests.rs"]
mod tests;

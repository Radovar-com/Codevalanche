//! `POST /api/codevalanche-desktop/agent/runs`: the call that starts every
//! turn, ported from the retained route (`runs/route.ts` POST) and the owners
//! it composes: the authorized-root resolver, the prompt-queue run binding,
//! the first-prompt conversation (`_runStartConversation.ts`), the retry
//! lineage, the recovery-attempt fence, the shared direct admission
//! (`_directRunAdmission.ts`, whose queue-claim contention is the native
//! `RunQueue` owner's) and the accepted prompt's persist (the native admission
//! persists it; a start that committed and then could not persist it is
//! closed and refused exactly as the route does).
//!
//! The client selects work, never the identity performing it: the actor is the
//! caller, the workspace is the one the root resolves to, and the run binds
//! the conversation the server attests.
use super::{
    authorized_root, edge,
    completion::generated_request_id,
    recovery_attempts as attempts,
    service::{encoded, reply, RunsService},
};
use crate::{
    http::{response::AgentResponse, AgentRequest, RequestLease},
    kernel::{self, RunStatus},
    projection::{js_string, js_trim, text, truthy},
    runtime::{admission_identity, hosted_runs::SendDispatch, NativeRuntime},
    workspace::{ports::QueueRunOwner, queue_authority::QueueRunBinding},
    AgentContext, AgentResult,
};
use serde_json::{json, Map, Value};
use std::{collections::BTreeSet, sync::Arc};

pub const QUEUE_CLAIM_ACTIVE: &str = "codevalanche_desktop_conversation_queue_claim_active";
/// The runtime's refusal of a start while a turn of the conversation executes.
pub const BUSY: &str = "conversation_run_already_running";
pub const BINDING_MISMATCH: &str = "workspace_prompt_queue_run_binding_mismatch";
pub const PROMPT_NOT_PERSISTED: &str = "codevalanche_desktop_accepted_prompt_not_persisted";
const LINEAGE_INVALID: &str = "codevalanche_native_coordination_retry_lineage_invalid";
const LINEAGE_MISSING: &str = "codevalanche_native_coordination_retry_lineage_missing";
const LINEAGE_SCOPE: &str = "codevalanche_native_coordination_retry_lineage_scope_mismatch";

/// FN4's conversation store: `createWorkspaceConversation` for a first prompt.
pub trait RunStartConversations: Send + Sync {
    /// A NEW conversation in the workspace (titled as "New conversation"
    /// makes it). With an idempotency key the incumbent derives its id
    /// (`deriveWorkspaceConversationId`), so a retried start lands in the
    /// same conversation. Returns the conversation id.
    fn create(&self, ctx: &AgentContext, workspace_id: &str, idempotency_key: Option<&str>) -> AgentResult<String>;
}

/// The owners only this route needs. Without them the route still answers
/// every start that does not reach them, and declines (no native answer) the
/// rest rather than invent one.
pub struct StartOwners {
    pub conversations: Option<Arc<dyn RunStartConversations>>,
    pub queue_binding: Option<Arc<dyn QueueRunBinding>>,
    pub queue_owner: Option<Arc<dyn QueueRunOwner>>,
}

fn valid_run_id(id: &str) -> bool {
    (1..=160).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `resolveCodevalancheDesktopRetryLineage`: the root of a retry chain, or why not.
pub fn retry_lineage(
    store: &crate::RuntimeStore,
    requested: Option<&Value>,
    workspace: &Value,
) -> AgentResult<Result<Option<String>, &'static str>> {
    let requested = match requested {
        None | Some(Value::Null) => return Ok(Ok(None)),
        Some(Value::String(s)) => js_trim(s).to_owned(),
        Some(_) => return Ok(Err(LINEAGE_INVALID)),
    };
    if requested.is_empty() {
        return Ok(Ok(None));
    }
    if !valid_run_id(&requested) {
        return Ok(Err(LINEAGE_INVALID));
    }
    let mut visited = BTreeSet::new();
    let mut root = requested;
    loop {
        if visited.contains(&root) || visited.len() >= 64 {
            return Ok(Err(LINEAGE_INVALID));
        }
        visited.insert(root.clone());
        let events = store.read_run_for_wire(&root)?;
        let Some(prior) = (!events.is_empty())
            .then(|| kernel::replay_wire_events(&events).ok())
            .flatten()
            .filter(|p| p.logic_view()["degradedEvents"].as_array().is_none_or(|d| d.is_empty()))
        else {
            return Ok(Err(LINEAGE_MISSING));
        };
        let prior = prior.logic_view();
        let conversation = |w: &Value| w.get("conversationId").cloned().unwrap_or(Value::Null);
        if prior["workspace"].is_null()
            || prior["workspace"]["id"] != workspace["id"]
            || prior["workspace"]["rootRef"] != workspace["rootRef"]
            || conversation(&prior["workspace"]) != conversation(workspace)
        {
            return Ok(Err(LINEAGE_SCOPE));
        }
        let parent = prior["retryOfRunId"].as_str().map(js_trim).unwrap_or("");
        if parent.is_empty() {
            return Ok(Ok(Some(root)));
        }
        if !valid_run_id(parent) {
            return Ok(Err(LINEAGE_INVALID));
        }
        root = parent.to_owned();
    }
}

/// `extractCodevalancheDesktopWorkspaceRootFromRootRef`.
fn root_from_ref(root_ref: &Value) -> Option<String> {
    let root = js_trim(root_ref.as_str()?.strip_prefix("local:")?);
    (!root.is_empty()).then(|| root.to_owned())
}

fn no_store(status: u16, body: Value) -> AgentResponse {
    reply(status, body, true)
}

/// A start that failed after it began: a failure past the durable receipt
/// answers with the receipt it carries, any other one as a plain 500.
pub fn start_failure(error: crate::AgentError) -> AgentResponse {
    match error.details {
        Some(details) if details["receipt"]["received"] == true => no_store(error.status, details),
        _ => no_store(500, json!({"ok":false,"error":error.message})),
    }
}

impl RunsService {
    /// Admits the command before its SSE observer is created.
    pub fn admit_send_stream(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
    ) -> Option<AgentResponse> {
        match self.start(ctx, request, lease) {
            Ok(answer) => answer,
            Err(error) => Some(start_failure(error)),
        }
    }

    /// The shell has already selected Send. Keep the route guard here as
    /// dispatch_send_stream can also be called directly by an in-process owner.
    pub fn start(&self, ctx: &AgentContext, request: &AgentRequest, lease: &dyn RequestLease) -> AgentResult<Option<AgentResponse>> {
        let path = super::listing::RUNS_PATH;
        if request.method != "POST" || request.path != path
            || !crate::http::routes::route_for(path)
                .is_some_and(|route| route.definition.action("POST").is_some())
        {
            return Ok(self.dispatch(ctx, request, lease));
        }
        lease.assert_current()?;
        // n10 H3.1: the start's clock runs from the request.
        let _start_clock = crate::runtime::turn_start_trace::open();
        if authorized_root::browser_policy(request) {
            return Ok(None);
        }
        // `readCodevalancheRouteJsonObjectBody`: its refusals carry no cache header.
        let read = edge::object(&request.body, false);
        if read["ok"] != true {
            return Ok(Some(reply(read["status"].as_u64().unwrap_or(400) as u16, read["body"].clone(), false)));
        }
        let body = read["body"].clone();
        let parsed = edge::schema("StartRunBodySchema", &body, "Invalid request body", None, &[]);
        if parsed["ok"] != true {
            return Ok(Some(no_store(400, parsed["body"].clone())));
        }
        let Some(requested_root) = root_from_ref(&body["workspace"]["rootRef"]) else {
            return Ok(Some(no_store(403, json!({"ok":false,"error":"codevalanche_agent_run_workspace_root_required"}))));
        };
        let hint = body["workspace"]["id"].as_str();
        let registered = match authorized_root::resolve(ctx, &requested_root, hint, lease) {
            Ok(registered) => registered,
            Err(error) => return Ok(Some(no_store(403, json!({"ok":false,"error":error})))),
        };
        let mut workspace: Map<String, Value> = body["workspace"].as_object().cloned().unwrap_or_default();
        workspace.insert("id".into(), json!(registered.workspace_id));
        workspace.insert("rootRef".into(), json!(format!("local:{}", registered.workspace_root)));
        if body.get("send").is_some() && !valid_send(&body, &requested_root) {
            return Ok(Some(no_store(400,json!({"ok":false,"error":"send_command_invalid"}))));
        }
        let admission_key = body["admissionKey"].as_str();
        if workspace.contains_key("queueClaim") {
            return self.queued_start(ctx, &body, workspace, &registered, lease);
        }
        // A direct start that names no conversation is a first prompt: a NEW one.
        let named = workspace.get("conversationId").and_then(Value::as_str).map(js_trim).unwrap_or("").to_owned();
        let key = admission_key.map(js_trim).unwrap_or("");
        let continues = body["retryOfRunId"].as_str().is_some_and(|s| !js_trim(s).is_empty()) || key.starts_with("recovery-");
        if !named.is_empty() {
            workspace.insert("conversationId".into(), json!(named));
        } else if !continues {
            let Some(conversations) = self.start.as_ref().and_then(|o| o.conversations.clone()) else {
                return Ok(None);
            };
            let idempotency = (!key.is_empty()).then(|| format!("run-start:{key}"));
            let created = conversations.create(ctx, &registered.workspace_id, idempotency.as_deref())?;
            workspace.insert("conversationId".into(), json!(created));
        }
        let workspace = Value::Object(workspace);
        let lineage = match retry_lineage(&self.runtime.store, body.get("retryOfRunId"), &workspace)? {
            Ok(lineage) => lineage,
            Err(error) => return Ok(Some(no_store(409, json!({"ok":false,"error":error})))),
        };
        let mut context = ctx.clone();
        context.request_id = if truthy(&body["id"]) { js_string(&body["id"]) } else { generated_request_id("req_start") };
        let ctx = &context;
        if ctx.projects.owner_id.is_empty() {
            return Ok(Some(no_store(403, json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}))));
        }
        let payload = start_payload(&body, &workspace, &ctx.projects.owner_id, lineage.as_deref());
        if self.recovery_blocked(ctx, &payload, &registered.workspace_id, &requested_root)? {
            return Ok(Some(no_store(409, json!({"requestId":ctx.request_id,"ok":false,"runId":null,"error":"recovery_attempt_cancelled"}))));
        }
        crate::runtime::turn_start_trace::step("request_checked");
        let send = body.get("send");
        let run_id = match self.admit_direct(ctx, &payload)? {
            Ok(run_id) => run_id,
            Err(refusal) => return Ok(Some(self.refusal_answer(ctx, refusal, send))),
        };
        // 1.1.70 review #18: messages held after a failed run go after this turn.
        let conversation = payload["workspace"]["conversationId"].as_str().unwrap_or("");
        crate::workspace::queue_tick::release_held_after(&registered.workspace_id, conversation, &run_id);
        self.stop_replaced_interrupted_runs(ctx, &run_id, &payload);
        crate::runtime::turn_start_trace::run_step(&run_id, "replaced_runs_stopped");
        let (state, state_sequence) = self.runtime.state_with_sequence(ctx, &run_id)?;
        let run = text(&state.logic_view()["runId"]).to_owned();
        let mut response = json!({"requestId":ctx.request_id,"ok":true,"runId":run});
        if let Some(send) = send {
            // The durable receipt precedes execution. Replays already have
            // delivery facts and must never start a second worker.
            let (receipt, command) = self.runtime.received_send_with_receipt(ctx, &run)?;
            let delivered = match self.runtime.prepare_admitted_send(ctx, &run, &command) {
                Ok(SendDispatch::Execute) => {
                    let started = self.runtime.execute_cycle(ctx, &run, None);
                    NativeRuntime::delivery_after_start(started)
                }
                Ok(SendDispatch::Replay) => Ok(()),
                Err(error) => Err(error),
            };
            self.attach_delivery(ctx, &run, &mut response, state_sequence.filter(|_| send["voiceTurn"] == false), receipt, delivered)?;
        } else if let Some(incident_id) = self.runtime.run_incident_id(&run) {
            response["incidentId"] = json!(incident_id);
        }
        encoded(200, response, Some(&state), &[], true).map(Some)
    }

    /// The shared direct admission; the run id, or the refusal to answer.
    fn admit_direct(&self, ctx: &AgentContext, payload: &Value) -> AgentResult<Result<String, StartRefusal>> {
        match self.runtime.admit_owner(ctx, payload) {
            Ok(admission) => Ok(Ok(admission.run_id)),
            Err(error) => {
                if error.code == PROMPT_NOT_PERSISTED {
                    if let Some(run) = error.details.as_ref().and_then(|d| d["runId"].as_str()) {
                        return Ok(Err(StartRefusal::PromptNotPersisted(run.to_owned())));
                    }
                }
                if error.code == "start_request_conflict" {
                    if let Some(run) = error.details.as_ref().and_then(|d| d["historicalRunId"].as_str()) {
                        self.runtime.authorize_run(ctx, run)?;
                        return Ok(Err(StartRefusal::Conflict(Some(run.to_owned()))));
                    }
                }
                if error.message == "start_request_conflict" && !payload["send"].is_object() {
                    return Ok(Err(StartRefusal::Conflict(self.admitted_run(ctx, payload)?)));
                }
                if error.message == BUSY {
                    let run = error.details.as_ref().and_then(|d| d["runId"].as_str()).map(str::to_owned);
                    return Ok(Err(StartRefusal::Busy(run)));
                }
                if payload.get("send").is_some() {
                    return Ok(Err(StartRefusal::Send(error.status,error.message)));
                }
                Ok(Err(StartRefusal::Error(error.message)))
            }
        }
    }

    /// The run an admission identity already started (`start_request_conflict`).
    fn admitted_run(&self, ctx: &AgentContext, payload: &Value) -> AgentResult<Option<String>> {
        let identity = admission_identity(&ctx.request_id, payload);
        // 28 Nov 2026: only the ids are needed here; no projection is copied.
        for id in self.runtime.store.listed_run_ids()? {
            if let Some(window) = self.runtime.store.read_window_for_wire(&id, 0, 1)? {
                if window.events.first().is_some_and(|f| f.value["payload"]["admissionRequestId"] == identity.as_str()) {
                    return Ok(Some(id));
                }
            }
        }
        Ok(None)
    }

    /// The answer to a refused direct start. It answers; it never goes on to
    /// the next step of the start.
    fn refusal_answer(&self, ctx: &AgentContext, refusal: StartRefusal, send: Option<&Value>) -> AgentResponse {
        match refusal {
            StartRefusal::Send(status, error) => no_store(status,json!({"ok":false,"error":error,"requestId":ctx.request_id})),
            StartRefusal::PromptNotPersisted(run) if send.is_some() => no_store(500,json!({"ok":false,"error":PROMPT_NOT_PERSISTED,"runId":run})),
            StartRefusal::PromptNotPersisted(run_id) => {
                // The run was minted and `run.started` appended: close it with a
                // typed terminal transition before refusing; a failure to close
                // it must not replace the refusal.
                let mut reap = ctx.clone();
                reap.request_id = format!("{}:reap", ctx.request_id);
                let _ = self.runtime.api_action(&reap, &run_id, &json!({"action":"finish_run","reason":PROMPT_NOT_PERSISTED,"failed":true}));
                no_store(500, json!({"ok":false,"runId":run_id,"error":PROMPT_NOT_PERSISTED}))
            }
            StartRefusal::Error(error) if error == QUEUE_CLAIM_ACTIVE || error == BINDING_MISMATCH => {
                no_store(409, json!({"requestId":ctx.request_id,"ok":false,"error":error}))
            }
            // Maintainer, 14 Nov 2026 (1.1.69.2): the owner's message while the
            // coordinator was busy with an announcement turn ended as a
            // "Blocked" run. RETIRED HERE: the conversation is busy, so the
            // start is answered as a busy queue; the composer (a0276e2f6)
            // puts the message in the conversation's queue behind that turn.
            StartRefusal::Error(error) if error == BUSY => {
                no_store(409, json!({"requestId":ctx.request_id,"ok":false,"error":QUEUE_CLAIM_ACTIVE,"reason":BUSY}))
            }
            // n10-NATIV T6: the same busy queue, naming the run that holds the conversation.
            // Not `runId`: every client reads that as the run THIS start made, and none was made.
            StartRefusal::Busy(run) => {
                let mut body = json!({"requestId":ctx.request_id,"ok":false,"error":QUEUE_CLAIM_ACTIVE,"reason":BUSY});
                if let Some(run) = run {
                    body["holdingRunId"] = json!(run);
                }
                no_store(409, body)
            }
            StartRefusal::Error(error) => {
                no_store(200, json!({"requestId":ctx.request_id,"ok":false,"runId":null,"error":error}))
            }
            StartRefusal::Conflict(existing) => {
                let status = if send.is_some() { 409 } else { 200 };
                no_store(status, json!({"requestId":ctx.request_id,"ok":false,"runId":existing,"error":"start_request_conflict"}))
            }
        }
    }

    pub(super) fn attach_delivery(
        &self, ctx: &AgentContext, run: &str, response: &mut Value, state_sequence: Option<u64>,
        mut receipt: Value, delivered: AgentResult<()>,
    ) -> AgentResult<()> {
        delivered
            .and_then(|()| self.runtime.attach_send_facts(ctx, &mut receipt, run))
            .map_err(|mut error| {
                let last_receipt = self.runtime.send_receipt(ctx, run).ok().flatten().unwrap_or_else(|| receipt.clone());
                error.details = Some(json!({"ok":false, "requestId":ctx.request_id, "runId":run,
                    "incidentId":receipt["incidentId"], "error":error.message, "receipt":last_receipt}));
                error
            })?;
        if let Some(id) = receipt.get("incidentId") { response["incidentId"] = id.clone(); }
        response["receipt"] = receipt;
        if let Some(sequence) = state_sequence {
            response["stateSeq"] = json!(sequence);
        }
        Ok(())
    }

    /// The recovery-attempt fence of a recovery admission: the start is refused
    /// unless the old run's ledger holds exactly the attempt this key names
    /// and no Stop was asked of it.
    pub(super) fn recovery_blocked(&self, ctx: &AgentContext, payload: &Value, workspace_id: &str, requested_root: &str) -> AgentResult<bool> {
        let key = text(&payload["admissionKey"]);
        if !key.starts_with("recovery-") {
            return Ok(false);
        }
        let Some(old_run) = attempts::admission_run_id(&payload["admissionKey"]) else {
            return Ok(false);
        };
        let scope = attempts::AttemptScope {
            tenant_id: ctx.projects.tenant_id.clone(),
            workspace_id: workspace_id.to_owned(),
            old_run_id: old_run.clone(),
            workspace_root: requested_root.to_owned(),
            metadata_root: attempts::metadata_root_for(ctx, workspace_id, requested_root),
        };
        Ok(match attempts::read(ctx, &scope)? {
            attempts::AttemptRead::Found(attempt) => {
                !attempt["stopRequestedAt"].is_null()
                    || key != attempts::admission_key(text(&attempt["decision"]), &old_run, text(&attempt["attemptKey"]))
            }
            _ => true,
        })
    }

    /// `stopCodevalancheDesktopInterruptedRunsReplacedByNewRun`: a new run in a
    /// conversation ends the interrupted runs there that wait for a choice,
    /// except the one it carries a choice for. Never fails the start.
    pub(super) fn stop_replaced_interrupted_runs(&self, ctx: &AgentContext, new_run: &str, payload: &Value) {
        let carried = attempts::admission_run_id(&payload["admissionKey"]);
        let conversation = |w: &Value| w["conversationId"].as_str().unwrap_or("").to_owned();
        let target = conversation(&payload["workspace"]);
        // 28 Nov 2026: the runs are chosen from their states as the store lends them (every
        // start copied every run's whole projection for this). Whether a choice is in flight is
        // asked after, outside the store, in the same order as before.
        let Ok(replaced) = self.runtime.store.listed_header_ids(|state| {
            let id = text(&state["runId"]);
            !(id == new_run
                || carried.as_deref() == Some(id)
                || state["startedAt"].is_null()
                || state["workspace"]["id"] != payload["workspace"]["id"]
                || state["workspace"]["rootRef"] != payload["workspace"]["rootRef"]
                || conversation(&state["workspace"]) != target
                || RunStatus::read(state) != Some(RunStatus::Interrupted)
                || state["recovery"].is_null()
                || truthy(&state["recovery"]["handoffRunId"]))
        }) else {
            return;
        };
        for id in &replaced {
            let id = id.as_str();
            if super::recover::choice_in_flight(id) {
                continue;
            }
            let mut stop = ctx.clone();
            stop.request_id = format!("{}:replaced:{id}", ctx.request_id);
            let _ = self.runtime.api_action(&stop, id, &json!({"action":"recover_run","decision":"stop"}));
        }
    }
}

pub(super) enum StartRefusal {
    PromptNotPersisted(String),
    Send(u16, String),
    Conflict(Option<String>),
    /// n10-NATIV T6: the conversation is busy; the run holding it, when admission named it.
    Busy(Option<String>),
    Error(String),
}

fn valid_send(body: &Value, requested_root: &str) -> bool {
    let send = &body["send"];
    let input = &send["toolInput"];
    let queue = &body["workspace"]["queueRequest"];
    let display = body["acceptedPrompt"].as_str().unwrap_or("");
    if crate::runtime::turn_start_trace::incident_id(&body["admissionKey"]).is_none()
        || body.get("incidentId").is_some_and(|id| id != &body["admissionKey"])
        || body["workspace"].get("queueClaim").is_some() != body["workspace"].get("queueRequest").is_some()
        || display.trim().is_empty() || input["workspaceRoot"] != requested_root
        || input["prompt"].as_str().is_none_or(|p|p.trim().is_empty())
        || input["displayPrompt"].as_str().is_some_and(|s| s != display)
        || send["capabilityId"] != "external_agent.run" || send["providerId"] != "external-agent"
        || !send["voiceTurn"].is_boolean()
        // E3.3: a native permission belongs to exactly one agent.
        || input["nativePermission"].is_object() && input["nativePermission"]["contractId"] != input["modelChoice"]["harnessId"]
        || crate::runtime::accepted_material::normalize_identity(input).is_err() { return false; }
    let engine = &body["engine"];
    if ["selectedModelId","modelChoice","reasoningEffort"].iter().any(|k| input[*k] != engine[*k]) { return false; }
    if queue.is_null() {
        return ["nativePermission","nativeParameter","executionContext"].iter().all(|k| body.get(*k).is_none_or(|v|v == &input[*k]));
    }
    ["mode","reasoningEffort","modelChoice","nativeParameter","executionContext","attachmentBatchId","submittedAt"]
        .iter().all(|k| queue[*k] == input[*k])
        && (queue["queuePayloadVersion"] != 2 || queue.get("nativePermission") == input.get("nativePermission"))
        && queue["attachmentIds"].as_array().into_iter().flatten().eq(input["attachmentIds"].as_array().into_iter().flatten())
        && queue["displayPrompt"] == display
        && if send["voiceTurn"] == true {
            queue["prompt"].as_str().is_some_and(|prompt| input["prompt"] == crate::workspace::queue_coalesce::build_voice(prompt))
        } else {
            queue["prompt"] == input["prompt"]
        }
}

/// The `start_run` payload the route hands to admission, key for key.
pub fn start_payload(body: &Value, workspace: &Value, actor: &str, retry_of: Option<&str>) -> Value {
    let mut payload = Map::new();
    payload.insert("action".into(), json!("start_run"));
    if let Some(key) = body["admissionKey"].as_str() {
        payload.insert("admissionKey".into(), json!(js_trim(key)));
    }
    if let Some(incident_id) = crate::runtime::turn_start_trace::incident_id(&body["incidentId"]) {
        payload.insert("incidentId".into(), json!(incident_id));
    }
    if let Some(prompt) = body["acceptedPrompt"].as_str() {
        payload.insert("acceptedPrompt".into(), json!(prompt));
    }
    if let Some(send) = body.get("send") {
        payload.insert("send".into(),send.clone());
        payload.insert("incidentId".into(),body["admissionKey"].clone());
    }
    payload.insert("actor".into(), json!({"id":actor,"kind":"local_user"}));
    payload.insert("workspace".into(), workspace.clone());
    for key in ["goal", "engine"] {
        if let Some(value) = body.get(key) {
            payload.insert(key.into(), value.clone());
        }
    }
    payload.insert("retryOfRunId".into(), retry_of.map(Value::from).unwrap_or(Value::Null));
    Value::Object(payload)
}

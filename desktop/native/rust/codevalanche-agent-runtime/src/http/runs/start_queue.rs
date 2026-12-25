//! The queued half of `POST /agent/runs` (`startQueuedCodevalancheDesktopRun`
//! and `findQueuedCodevalancheDesktopRunReceipt` in `runs/route.ts`): a start
//! that presents a prompt-queue claim binds exactly the durable row it claims,
//! adopts the run another claimant already started for that row, and records
//! the claim's start through the queue's own `start_claim` CAS, whose run
//! verification is this start.
use super::{
    authorized_root::AuthorizedRoot,
    completion::generated_request_id,
    service::{reply, RunsService},
    start::{retry_lineage, start_payload, BINDING_MISMATCH},
};
use crate::{
    http::{response::AgentResponse, RequestLease},
    projection::{js_string, text, truthy},
    workspace::{
        ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope},
        queue_authority::{claim_bound_to_run, parse_run_binding},
    },
    AgentContext, AgentResult,
};
use codevalanche_agent_control::canonical_json;
use codevalanche_projects::ProjectsResult;
use serde_json::{json, Map, Value};
use std::sync::Mutex;

const REQUEST_KEYS: [&str; 15] = [
    "queuePayloadVersion",
    "nativePermission",
    "skills",
    "prompt",
    "displayPrompt",
    "submittedAt",
    "modelId",
    "modelChoice",
    "reasoningEffort",
    "nativeParameter",
    "executionContext",
    "mode",
    "attachmentBatchId",
    "attachmentIds",
    "workspaceRevision",
];

fn attachment_id(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| (1..=96).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
}

/// `WorkspacePromptQueueCanonicalRunRequestSchema` (strict) at the depth this
/// route needs: the key set, the scalar fields, the attachment ids and the
/// versioned-permission rule. The nested model choice, skills, native
/// parameter and execution context are bound by the durable row comparison
/// (`verify_run_request_against_payload`) rather than re-validated here.
pub fn parse_queue_request(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    if object.keys().any(|k| !REQUEST_KEYS.contains(&k.as_str())) {
        return None;
    }
    let non_empty = |key: &str| object.get(key).and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    let optional = |key: &str, check: &dyn Fn(&Value) -> bool| object.get(key).is_none_or(check);
    let ids = object.get("attachmentIds")?.as_array()?;
    let unique: std::collections::BTreeSet<_> = ids.iter().filter_map(Value::as_str).collect();
    let valid = non_empty("prompt")
        && non_empty("displayPrompt")
        && (non_empty("modelId") || (raw["modelChoice"]["kind"] == "agent_default"
            && !crate::workspace::queue_coalesce::payload_blocked(raw)))
        && object.get("submittedAt").is_some_and(super::recovery_attempts::datetime)
        && object.get("mode").and_then(Value::as_str).is_some_and(|m| matches!(m, "write" | "evaluate" | "plan" | "chat"))
        && ids.len() <= 12
        && ids.iter().all(attachment_id)
        && unique.len() == ids.len()
        && optional("queuePayloadVersion", &|v| v == &json!(2))
        && optional("nativePermission", &|v| v.is_null() || v.is_object())
        && optional("skills", &Value::is_object)
        && optional("modelChoice", &Value::is_object)
        && optional("reasoningEffort", &|v| v.is_null() || v.as_str().is_some_and(|s| (1..=64).contains(&s.chars().count())))
        && optional("nativeParameter", &Value::is_object)
        && optional("executionContext", &Value::is_object)
        && optional("attachmentBatchId", &attachment_id)
        && optional("workspaceRevision", &|v| v.as_str().is_some_and(|s| (1..=128).contains(&s.chars().count())))
        && (object.get("queuePayloadVersion") == Some(&json!(2))) == object.contains_key("nativePermission");
    valid.then(|| raw.clone())
}

pub enum QueuedReceipt {
    Missing,
    Matched(String),
    Conflict,
}

impl RunsService {
    /// `findQueuedCodevalancheDesktopRunReceipt`: a run started for this ROW
    /// and these exact bytes, under any claim.
    pub(super) fn queued_receipt(
        &self,
        workspace_id: &str,
        workspace_root: &str,
        conversation_id: &str,
        binding: &Value,
        request: &Value,
    ) -> AgentResult<QueuedReceipt> {
        let root_ref = format!("local:{workspace_root}");
        let mut receipts: Vec<(String, Value)> = vec![];
        // 28 Nov 2026: this conversation's runs are chosen from their states as the store lends
        // them; no projection is copied.
        let listed = self.runtime.store.listed_header_ids(|summary| {
            !(summary["startedAt"].is_null()
                || summary["workspace"]["id"] != workspace_id
                || summary["workspace"]["rootRef"] != root_ref.as_str()
                || summary["workspace"]["conversationId"] != conversation_id)
        })?;
        for id in listed {
            let Some(first) = self.runtime.store.read_window_for_wire(&id, 0, 1)?.and_then(|w| w.events.into_iter().next()) else {
                continue;
            };
            if first.value["kind"] != "run.started" {
                continue;
            }
            let claim = &first.value["payload"]["workspace"]["queueClaim"];
            if claim["rowId"] == binding["rowId"] && claim["snapshotSha256"] == binding["snapshotSha256"] {
                receipts.push((id, first.value["payload"]["workspace"]["queueRequest"].clone()));
            }
        }
        if receipts.is_empty() {
            return Ok(QueuedReceipt::Missing);
        }
        let first = receipts[0].0.clone();
        let expected = canonical_json(request);
        if receipts.iter().any(|(id, _)| *id != first) || receipts.iter().any(|(_, r)| canonical_json(r) != expected) {
            return Ok(QueuedReceipt::Conflict);
        }
        Ok(QueuedReceipt::Matched(first))
    }

    pub(super) fn queued_start(
        &self,
        ctx: &AgentContext,
        body: &Value,
        workspace: Map<String, Value>,
        registered: &AuthorizedRoot,
        lease: &dyn RequestLease,
    ) -> AgentResult<Option<AgentResponse>> {
        let mismatch = || Some(reply(409, json!({"ok":false,"error":BINDING_MISMATCH}), true));
        let binding = parse_run_binding(workspace.get("queueClaim").unwrap_or(&Value::Null));
        let request = workspace.get("queueRequest").and_then(parse_queue_request);
        let conversation = workspace.get("conversationId").and_then(Value::as_str).unwrap_or("").to_owned();
        let engine = &body["engine"];
        let (Some(binding), Some(request)) = (binding, request) else {
            return Ok(mismatch());
        };
        let effort = |v: &Value| if v.is_null() { Value::Null } else { v.clone() };
        let model_choice_matches = match request.get("modelChoice") {
            None => engine.get("modelChoice").is_none(),
            Some(expected) => engine["modelChoice"].is_object() && canonical_json(&engine["modelChoice"]) == canonical_json(expected),
        };
        if conversation.is_empty()
            || engine["selectedModelId"] != request["modelId"]
            || effort(&engine["reasoningEffort"]) != effort(&request["reasoningEffort"])
            || !model_choice_matches
        {
            return Ok(mismatch());
        }
        let owners = self.start.as_ref();
        let (Some(queue), Some(owner)) = (
            owners.and_then(|o| o.queue_binding.clone()),
            owners.and_then(|o| o.queue_owner.clone()),
        ) else {
            return Ok(None);
        };
        if !queue.verify(&ctx.projects, &registered.manifest, &conversation, &binding, &request)? {
            return Ok(mismatch());
        }
        let mut workspace = workspace;
        workspace.insert("queueClaim".into(), binding.clone());
        workspace.insert("queueRequest".into(), request.clone());
        let workspace = Value::Object(workspace);
        let lineage = match retry_lineage(&self.runtime.store, body.get("retryOfRunId"), &workspace)? {
            Ok(lineage) => lineage,
            Err(error) => return Ok(Some(reply(409, json!({"ok":false,"error":error}), true))),
        };
        let mut context = ctx.clone();
        context.request_id = if truthy(&body["id"]) { js_string(&body["id"]) } else { generated_request_id("req_start") };
        let ctx = &context;
        if ctx.projects.owner_id.is_empty() {
            return Ok(Some(reply(403, json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}), true)));
        }
        let payload = start_payload(body, &workspace, &ctx.projects.owner_id, lineage.as_deref());
        let requested_root = text(&body["workspace"]["rootRef"]).trim_start_matches("local:").trim().to_owned();
        if self.recovery_blocked(ctx, &payload, &registered.workspace_id, &requested_root)? {
            return Ok(Some(reply(409, json!({"requestId":ctx.request_id,"ok":false,"runId":null,"error":"recovery_attempt_cancelled"}), true)));
        }
        lease.assert_current()?;
        let refuse = || Some(reply(409, json!({"requestId":ctx.request_id,"ok":false,"error":BINDING_MISMATCH}), true));
        let receipt = |svc: &Self| svc.queued_receipt(&registered.workspace_id, &registered.workspace_root, &conversation, &binding, &request);
        let server_run = match receipt(self)? {
            QueuedReceipt::Conflict => return Ok(refuse()),
            QueuedReceipt::Matched(run) => {
                if payload.get("send").is_some() {
                    if let Err(error) = self.replay_queue_send(ctx,&payload,&run) {
                        return Ok(Some(reply(error.status,json!({"ok":false,"error":error.message}),true)));
                    }
                }
                run
            }
            QueuedReceipt::Missing if payload.get("send").is_some() => {
                let domain = json!(["studio-queue-send/v1",ctx.projects.tenant_id,ctx.projects.owner_id,
                    registered.workspace_id,registered.workspace_root,conversation,payload["admissionKey"]]);
                format!("run_{}",codevalanche_agent_control::sha256_text(&canonical_json(&domain)))
            }
            QueuedReceipt::Missing => self.runtime.store.allocate_id("run")?,
        };
        let verifier = StartVerifier {
            base: owner.as_ref(),
            service: self,
            ctx,
            payload: &payload,
            server_run: &server_run,
            registered,
            conversation: &conversation,
            binding: &binding,
            request: &request,
            failure: Mutex::new(None),
        };
        let outcome = queue
            .start_claim(&ctx.projects, &registered.manifest, &conversation, &binding, &server_run, &verifier)
            .ok();
        if let Some(error) = verifier.failure.lock().ok().and_then(|mut f| f.take()) {
            if body.get("send").is_some() {
                return Ok(Some(reply(error.status,json!({"ok":false,"error":error.message,"runId":error.details.as_ref().and_then(|d|d["runId"].as_str())}),true)));
            }
            return Err(error);
        }
        // Another request can win the queue lock after both validate the same
        // claim: reuse only its exact server-attested payload receipt.
        if let QueuedReceipt::Matched(winner) = receipt(self)? {
            let authoritative = match outcome.as_ref().filter(|o| o["ok"] == true) {
                Some(outcome) => outcome["snapshot"].clone(),
                None => queue.snapshot(&ctx.projects, &registered.manifest, &conversation)?,
            };
            if claim_bound_to_run(&authoritative, &binding, &winner) {
                if body.get("send").is_some() {
                    if let Err(error) = self.replay_queue_send(ctx,&payload,&winner) {
                        return Ok(Some(reply(error.status,json!({"ok":false,"error":error.message}),true)));
                    }
                } else {
                    lease.assert_current()?;
                    self.runtime.restore_unstarted_queue_reservation(ctx, &winner, &binding)?;
                }
                // SOL-24n 0017: the queued message replaces an interrupted run that only
                // waited for a choice, as a message sent directly does.
                self.stop_replaced_interrupted_runs(ctx, &winner, &payload);
                return self.queued_state(ctx, &winner, body.get("send")).map(Some);
            }
        }
        Ok(refuse())
    }

    /// `readQueuedCodevalancheDesktopRunState`: the run's `get_state` answer.
    fn replay_queue_send(&self, ctx: &AgentContext, payload: &Value, run: &str) -> AgentResult<()> {
        let receipt = self.runtime.send_admission_receipt(ctx,run)?;
        if receipt.as_ref().is_none_or(|r|r["admissionKey"] != payload["admissionKey"]) {
            return Err(crate::AgentError::new(409,"start_request_conflict","start_request_conflict"));
        }
        let mut action = payload.clone();
        action["serverRunId"] = json!(run);
        self.runtime.admit_owner_queued(ctx, &action)?;
        Ok(())
    }

    fn queued_state(&self, ctx: &AgentContext, run: &str, send: Option<&Value>) -> AgentResult<AgentResponse> {
        let (state, state_sequence) = self.runtime.state_with_sequence(ctx, run)?;
        let mut body = json!({"requestId":ctx.request_id,"ok":true,"runId":run});
        if let Some(send) = send {
            let (receipt, command) = self.runtime.received_send_with_receipt(ctx, run)?;
            let delivered = self.runtime.drive_admitted_send(ctx, run, &command);
            self.attach_delivery(ctx, run, &mut body, state_sequence.filter(|_| send["voiceTurn"] == false), receipt, delivered)?;
        }
        super::service::encoded(200, body, Some(&state), &[], true)
    }
}

/// The queue's run-start verification for a `start_claim`: the claim may bind
/// only a run whose committed `run.started` carries it, started here when no
/// other claimant has. Every other queue duty stays with the native owner.
struct StartVerifier<'a> {
    base: &'a dyn QueueRunOwner,
    service: &'a RunsService,
    ctx: &'a AgentContext,
    payload: &'a Value,
    server_run: &'a str,
    registered: &'a AuthorizedRoot,
    conversation: &'a str,
    binding: &'a Value,
    request: &'a Value,
    failure: Mutex<Option<crate::AgentError>>,
}
impl StartVerifier<'_> {
    fn verify(&self, automatic: bool) -> AgentResult<bool> {
        let current = self.service.queued_receipt(
            &self.registered.workspace_id,
            &self.registered.workspace_root,
            self.conversation,
            self.binding,
            self.request,
        )?;
        match current {
            QueuedReceipt::Conflict => Ok(false),
            QueuedReceipt::Matched(run) => {
                if run != self.server_run { return Ok(false); }
                if self.payload.get("send").is_some() { self.service.replay_queue_send(self.ctx,self.payload,&run)?; }
                Ok(self.service.runtime.state(self.ctx, &run).is_ok())
            }
            QueuedReceipt::Missing => {
                let mut payload = self.payload.clone();
                payload["serverRunId"] = json!(self.server_run);
                let admitted = if automatic {
                    self.service.runtime.admit_automatic_queued(self.ctx, &payload)
                } else {
                    self.service.runtime.admit_owner_queued(self.ctx, &payload)
                };
                Ok(match admitted {
                    Ok(admission) => admission.run_id == self.server_run,
                    Err(error) if self.payload.get("send").is_some() => return Err(error),
                    Err(_) => false,
                })
            }
        }
    }
}
impl QueueRunOwner for StartVerifier<'_> {
    fn admission_guard<'b>(&'b self, scope: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'b>> {
        self.base.admission_guard(scope)
    }
    fn occupied(&self, scope: &Scope<'_>) -> ProjectsResult<bool> {
        self.base.occupied(scope)
    }
    fn run_status(&self, scope: &Scope<'_>, run_id: &str, kind: &str) -> ProjectsResult<QueueRunStatus> {
        self.base.run_status(scope, run_id, kind)
    }
    fn recovery_evidence(&self, scope: &Scope<'_>, row: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        self.base.recovery_evidence(scope, row)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, row: &Value, run_id: &str, kind: &str) -> ProjectsResult<bool> {
        if run_id != self.server_run || kind != "desktop_agent" {
            return Ok(false);
        }
        match self.verify(crate::workspace::queue::automatic(row)) {
            Ok(verified) => Ok(verified),
            Err(error) => {
                let message = error.message.clone();
                if let Ok(mut failure) = self.failure.lock() {
                    *failure = Some(error);
                }
                Err(codevalanche_projects::ProjectsError::new(500, "", message))
            }
        }
    }
    fn wake(&self, scope: &Scope<'_>) {
        self.base.wake(scope)
    }
    fn conversation_deleted(&self, scope: &Scope<'_>) -> ProjectsResult<bool> {
        self.base.conversation_deleted(scope)
    }
    fn holds_automatic(&self, scope: &Scope<'_>) -> bool {
        self.base.holds_automatic(scope)
    }
    fn take_ended_hold(&self, scope: &Scope<'_>) -> bool {
        self.base.take_ended_hold(scope)
    }
}

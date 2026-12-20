//! Actor-scoped conversation evidence from the canonical native run journal.
use codevalanche_agent_runtime::{kernel, runtime::NativeRuntime, AgentContext, AgentError};
use codevalanche_conversations::{
    goals::{GoalEvidence, Observation, RunEvidenceRequest},
    messages::{NativeSettlement, RuntimeMessageEvidence}, Context, Error, Result,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::Arc;

pub type EvidenceOwners = (Arc<dyn RuntimeMessageEvidence>, Arc<dyn GoalEvidence>);
pub type EvidenceFactory = dyn Fn(&Context) -> Result<EvidenceOwners> + Send + Sync;
pub type RuntimeSource = dyn Fn() -> Result<Arc<NativeRuntime>> + Send + Sync;
fn agent(error: AgentError) -> Error { Error::new(error.status, &error.code, &error.message) }
fn unavailable() -> Error { Error::new(503, "native_owner_unavailable", "") }
fn mismatch() -> Error { Error::new(403, "run_evidence_scope_mismatch", "") }
fn send_projection_error(error: AgentError) -> Error {
    if error.code == "codevalanche_desktop_accepted_prompt_not_persisted" {
        Error::new(503, "send_prompt_projection_pending", "The accepted prompt is temporarily unavailable.")
    } else {
        agent(error)
    }
}

pub struct ActorRunEvidence { context: Context, runtime: Arc<RuntimeSource> }
struct Verified { values: Vec<Value>, state: Value, settlement: Option<NativeSettlement> }

pub fn for_actor(context: &Context) -> Result<EvidenceOwners> {
    if context.projects.authorization.is_none() { return Err(unavailable()); }
    let owner = Arc::new(ActorRunEvidence::new(context.clone(), Arc::new(|| {
        super::agents::composed_runtime().ok_or_else(unavailable)
    })));
    Ok((owner.clone(), owner))
}

impl ActorRunEvidence {
    pub fn new(context: Context, runtime: Arc<RuntimeSource>) -> Self { Self { context, runtime } }
    fn send_prompt_actor(&self, ctx: &Context) -> Result<Option<(Arc<NativeRuntime>, AgentContext)>> {
        if self.context.projects.authorization.is_none()
            || ctx.projects.tenant_id != self.context.projects.tenant_id
            || ctx.projects.owner_id != self.context.projects.owner_id {
            return Err(mismatch());
        }
        let Ok(runtime) = (self.runtime)() else { return Ok(None) };
        let now = ctx.now()?;
        let mut projects = self.context.projects.clone();
        projects.now = now.clone();
        let actor = AgentContext { projects, request_id: "fn4-send-prompt-projection".into(), now };
        Ok(Some((runtime, actor)))
    }
    fn verified(&self, wid: &str, cid: &str, run: &str) -> Result<Option<Verified>> {
        if self.context.projects.authorization.is_none() { return Err(unavailable()); }
        self.context.workspace(wid, "workspace.read")?;
        let runtime = (self.runtime)()?;
        if runtime.store.runtime_truth().map_err(agent)?["truthMode"] != "durable" { return Err(unavailable()); }
        let events = runtime.store.read_run_full_for_wire(run).map_err(agent)?;
        if events.is_empty() { return Ok(None); }
        let values = events.iter().map(|event| event.try_value()).collect::<std::result::Result<Vec<_>, _>>().map_err(agent)?;
        if values[0]["kind"] != "run.started" || values.iter().any(|event| event["runId"] != run)
            || kernel::validate_log(&values)["ok"] != true { return Err(unavailable()); }
        let actor = AgentContext { projects: self.context.projects.clone(), request_id: "fn4-run-evidence".into(), now: self.context.now()? };
        runtime.authorize_run(&actor, run).map_err(agent)?;
        let start = &values[0]["payload"];
        if start["actor"]["id"] != actor.projects.owner_id || start["workspace"]["id"] != wid
            || start["workspace"]["conversationId"] != cid { return Err(mismatch()); }
        let state = kernel::replay_wire_events(&events).map_err(agent)?.try_value().map_err(agent)?;
        if state["degradedEvents"].as_array().is_none_or(|events| !events.is_empty()) { return Err(unavailable()); }
        let binding = &start["nativeRunBinding"];
        let mut settlement = None;
        if !binding.is_null() {
            if !binding.is_object() || binding["tenantId"] != actor.projects.tenant_id || binding["userId"] != actor.projects.owner_id
                || binding["workspaceId"] != wid || binding["conversationId"] != cid || binding["runId"] != run
                || binding["admissionRequestId"] != start["admissionRequestId"] || binding["requestSha256"] != start["admissionRequestHash"] {
                return Err(mismatch());
            }
            let head = runtime.store.last_committed_head().map_err(agent)?;
            if binding["journalLogId"].as_str() != Some(head.log_id()) { return Err(mismatch()); }
            let terminal = values.last().unwrap();
            if matches!(terminal["kind"].as_str(), Some("run.finished" | "run.failed" | "run.cancelled")) {
                let sequence = terminal["seq"].as_u64().ok_or_else(unavailable)?;
                if sequence < 2 || sequence > head.document()["eventCount"].as_u64().ok_or_else(unavailable)? { return Err(unavailable()); }
                settlement = Some(NativeSettlement { binding: binding.clone(), terminal_sequence: sequence,
                    terminal_event_sha256: format!("{:x}", Sha256::digest(events.last().unwrap().json_stringify().as_bytes())) });
            }
        }
        Ok(Some(Verified { values, state, settlement }))
    }
}
impl RuntimeMessageEvidence for ActorRunEvidence {
    fn ensure_send_prompts(&self, ctx: &Context, wid: &str, cid: &str) -> Result<()> {
        let Some((runtime, actor)) = self.send_prompt_actor(ctx)? else { return Ok(()) };
        runtime.repair_send_prompts_for_conversation(&actor, wid, cid).map_err(send_projection_error)
    }
    fn read_send_prompts(&self, ctx: &Context, wid: &str, cid: &str) -> Result<Vec<codevalanche_conversations::messages::CommittedSendPrompt>> {
        let Some((runtime, actor)) = self.send_prompt_actor(ctx)? else { return Ok(Vec::new()) };
        runtime.read_send_prompts_for_conversation(&actor, wid, cid).map_err(send_projection_error)?
            .into_iter().map(|write| {
                let key = write.metadata["sendAdmissionKey"].as_str().ok_or_else(mismatch)?;
                let message = super::agents_owners::transcript::message(&actor, &write).map_err(agent)?;
                codevalanche_conversations::messages::CommittedSendPrompt::new(message, key)
            }).collect()
    }
    fn recover_finished_replies_on_startup(&self, ctx: &Context) {
        if self.context.projects.authorization.is_none()
            || ctx.projects.tenant_id != self.context.projects.tenant_id
            || ctx.projects.owner_id != self.context.projects.owner_id {
            return;
        }
        let (Ok(now), Ok(runtime)) = (ctx.now(), (self.runtime)()) else { return };
        let mut projects = self.context.projects.clone();
        projects.now = now.clone();
        let actor = AgentContext { projects, request_id: "fn4-run-reply-recovery".into(), now };
        runtime.recover_finished_run_replies_at_startup(&actor, None);
    }
    // An unscoped status cannot authorize a destination conversation.
    fn run_status(&self, _: &str, _: &str) -> Result<Option<String>> { Err(mismatch()) }
    fn run_status_for_conversation(&self, wid: &str, cid: &str, run: &str) -> Result<Option<String>> {
        let Some(evidence) = self.verified(wid, cid, run)? else { return Ok(None) };
        Ok(match evidence.state["status"].as_str() {
            Some("finished") => Some("completed".into()), Some("failed") => Some("failed".into()),
            Some("cancelled") => Some("cancelled".into()), _ => None,
        })
    }
    fn terminal_settlement(&self, wid: &str, cid: &str, run: &str) -> Result<Option<NativeSettlement>> {
        Ok(self.verified(wid, cid, run)?.and_then(|evidence| evidence.settlement))
    }
    /// COR-S: the run's steps as the steps route folds them, once the run is
    /// verified as this actor's run in this conversation.
    fn run_step_texts(&self, wid: &str, cid: &str, run: &str) -> Result<Option<codevalanche_conversations::search::RunStepTexts>> {
        if self.verified(wid, cid, run)?.is_none() { return Ok(None) }
        let runtime = (self.runtime)()?;
        Ok(codevalanche_agent_runtime::steps::run_steps_for_search(&runtime.store, run).map_err(agent)?
            .map(|fold| codevalanche_conversations::search::step_texts_from_fold(&fold)))
    }
}
impl GoalEvidence for ActorRunEvidence {
    fn observe_run(&self, request: &RunEvidenceRequest<'_>) -> Result<Option<Observation>> {
        let Some(evidence) = self.verified(request.workspace_id, request.conversation_id, request.run_id)? else { return Ok(None) };
        let start = &evidence.values[0];
        let goal = &start["payload"]["goal"];
        let root_matches = start["payload"]["workspace"]["rootRef"].as_str().and_then(|reference| reference.strip_prefix("local:"))
            .and_then(|root| dunce::canonicalize(root).ok())
            .zip(dunce::canonicalize(request.workspace_root).ok()).is_some_and(|(left,right)| left == right);
        if !root_matches || goal["id"] != request.goal_id
            || goal["objective"] != request.objective || goal["conversationId"] != request.conversation_id
            || goal["statusAtStart"] != "active" || goal["evidencePolicyVersion"] != 1
            || evidence.state["status"] != "finished" { return Ok(None); }
        let Some(finish) = evidence.values.iter().rfind(|event| event["kind"] == "run.finished") else { return Ok(None) };
        let mut refs = vec![format!("run:{}", request.run_id), format!("run_event:{}:{}:goal_bound", request.run_id, start["seq"])];
        let tools = evidence.values.iter().filter(|event| event["kind"] == "tool.resolved").collect::<Vec<_>>();
        for event in tools.iter().rev().take(8).rev() { refs.push(format!("run_event:{}:{}:tool_resolved", request.run_id, event["seq"])); }
        refs.push(format!("run_event:{}:{}:finished", request.run_id, finish["seq"]));
        // These are the user's/model's own words, not a hardcoded UI sentence.
        let summary = finish["payload"]["summary"].as_str().filter(|text| !text.trim().is_empty()).unwrap_or(request.objective).to_owned();
        Ok(Some(Observation { candidate_observed: true, evidence_refs: refs, summary }))
    }
}

//! Required native owner primitives; none can be constructed from HTTP JSON.
use crate::{
    actors::{ActorAuthority, ActorResources, RunningActor},
    AgentContext, AgentError, AgentResult,
};
use serde_json::Value;
use std::{path::PathBuf, sync::Arc};
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunScope {
    pub tenant_id: String,
    pub actor_id: String,
    pub workspace_id: String,
    pub workspace_root: PathBuf,
    pub conversation_id: String,
}
impl RunScope {
    pub fn workspace(&self) -> Value {
        serde_json::json!({"id":self.workspace_id,"rootRef":format!("local:{}",self.workspace_root.display()),"conversationId":self.conversation_id})
    }
}
pub struct AdmissionRequest {
    pub scope: RunScope,
    pub run_id: String,
    pub requested_run_id: Option<String>,
    pub admission_request_id: String,
    pub request_sha256: String,
    /// The start came by the owner's own route, directly or from their queued
    /// message (`OWNER_ROUTE_MARK`). A timer, another agent's message, the
    /// app's own turns and the engine's runs are never that.
    pub by_owner: bool,
}
/// A native owner may attest that its refusal preceded creation of the reservation.
/// Unclassified errors include a lost reply after the native operation committed.
pub enum SendReservationError {
    Unissued(AgentError),
    Unconfirmed(AgentError),
}

pub trait AdmissionGuard: Send {}
/// The host serializes admission with deletion, queue claims and quiescence.
pub trait NativeRunHost: Send + Sync {
    /// Checked against the live Missions store, never inferred from caller-supplied input.
    fn project_full_access(&self, _scope: &RunScope) -> bool { false }

    fn lock_admission(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>>;
    fn reserve(
        &self,
        ctx: &AgentContext,
        request: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>>;
    /// Call before_issue immediately before the first possible reservation effect.
    /// If marking fails, return Unissued without issuing a reservation.
    fn reserve_send(&self, ctx: &AgentContext, request: &AdmissionRequest, before_issue: &dyn Fn() -> AgentResult<()>)
        -> Result<Arc<dyn RunReservation>, SendReservationError> {
        before_issue().map_err(SendReservationError::Unissued)?;
        self.reserve(ctx,request).map_err(SendReservationError::Unconfirmed)
    }
    /// Reattach only if the native host still owns the exact binding.
    fn recover(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>>;
    /// Reissue process-local custody for a durably admitted, still unstarted
    /// queue run. The journal binding stays the original admission.
    fn renew_unstarted_queue_reservation(
        &self,
        _: &AgentContext,
        _: &AdmissionRequest,
        _: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Err(AgentError::new(503, "fn3_reservation_not_owned", "fn3_reservation_not_owned"))
    }
    /// Transfer only native-owned retained writer custody. The returned guard
    /// is acquired by the actor and held through the adopted input write.
    fn retained_handoff(
        &self,
        ctx: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn crate::actors::parked::RetainedHandoffAuthority>>;
    /// Whether `folder` may be this run's working folder instead of the
    /// workspace root: an agent's own Git checkout the host created for this
    /// conversation (Missions). Anything else keeps the root-mismatch refusal.
    fn admits_checkout(&self, _ctx: &AgentContext, _scope: &RunScope, _folder: &std::path::Path) -> bool {
        false
    }
    /// The checkout the host assigned to this conversation (a Missions
    /// worker's own Git copy), which every one of its runs starts in when its
    /// input names no other admitted folder. `Ok(None)`: none assigned, the
    /// workspace root stands. An error refuses the run instead of falling
    /// back to the workspace root (missing, replaced or linked checkout).
    fn assigned_checkout(&self, _ctx: &AgentContext, _scope: &RunScope) -> AgentResult<Option<std::path::PathBuf>> {
        Ok(None)
    }
}
pub enum ExecutionFolderProof {
    Project(String),
    Worker {
        digest: String,
        legacy_detached_digest: Option<String>,
    },
}
pub trait RunReservation: Send + Sync {
    fn binding(&self) -> Value;
    fn initial_policy(&self) -> AgentResult<Value>;
    fn assert_current(&self) -> AgentResult<()>;
    /// Serializes with native mutation grants; answered Stop may retain Claude work.
    fn request_stop(&self, answered_at_stop: bool) -> AgentResult<()>;
    fn revoke(&self) -> AgentResult<()>;
    fn actor_authority(&self) -> Arc<dyn ActorAuthority>;
    fn helper_runner(&self) -> Arc<dyn codevalanche_agent_process::HelperRunner>;
    /// Seal the physical working folder before the external tool is journaled.
    fn bind_execution_folder(&self, _input: &Value) -> AgentResult<Option<ExecutionFolderProof>> {
        Ok(None)
    }
    fn authorize_effect(&self, capability: &str, input: &Value) -> AgentResult<()>;
    fn settle(&self, closure_confirmed: bool, retained: bool) -> AgentResult<()>;
    /// Before a `settle` that keeps the process: `left` says at any later time
    /// whether what the turn left running can still write files.
    fn keeps_process(&self, _left: crate::actors::controls::LeftRunning) {}
    /// True once the host refused this run's process before creating one and
    /// the run owns no other process (its own or an adopted writer's). Nothing
    /// is left open, so the failed start needs no closure proof: it is filed
    /// with its own code, its turn closes and its folder is free again.
    fn never_started(&self) -> bool {
        false
    }
    /// The code a start the host refused is filed with, when the host knows
    /// more than the agent does. Read only once `never_started` is true.
    fn start_refusal(&self) -> Option<&'static str> {
        None
    }
}
#[derive(Clone, Debug)]
pub struct TranscriptWrite {
    pub scope: RunScope,
    pub run_id: String,
    pub message_id: String,
    pub role: String,
    pub text: String,
    pub created_at: String,
    pub metadata: Value,
}
pub trait ConversationOwner: Send + Sync {
    /// FN4's validated tombstone facts at the canonical authorized metadata
    /// root. Missing file may be empty; malformed/blank/unreadable is an error.
    fn archive_deletions(&self,ctx:&AgentContext,scope:&RunScope)->AgentResult<Vec<ArchiveDeletion>>;
    /// Authorizes and resolves/derives a read scope without materializing or
    /// resurrecting a conversation. Admission keys here are lookup inputs only.
    fn read_scope(
        &self,
        ctx: &AgentContext,
        workspace_id: &str,
        conversation_id: Option<&str>,
        admission_key: Option<&str>,
    ) -> AgentResult<RunScope>;
    /// n10 V1: `read_scope` for several conversations of one workspace, in
    /// one call of one request (the run list). Each answer is what
    /// `read_scope` gives for that conversation. An owner whose authorization
    /// is the workspace's opens it once for all of them; nothing may be kept
    /// after the call.
    fn read_scopes(
        &self,
        ctx: &AgentContext,
        workspace_id: &str,
        conversation_ids: &[Option<&str>],
    ) -> Vec<AgentResult<RunScope>> {
        conversation_ids.iter().map(|conversation| self.read_scope(ctx, workspace_id, *conversation, None)).collect()
    }
    /// Canonical identity/deletion check and materialization belong to FN4.
    fn resolve(
        &self,
        ctx: &AgentContext,
        workspace_id: &str,
        conversation_id: Option<&str>,
        admission_key: Option<&str>,
    ) -> AgentResult<RunScope>;
    /// Idempotent by message_id; an error must not be turned into a published success.
    fn persist(&self, ctx: &AgentContext, write: &TranscriptWrite) -> AgentResult<()>;
    /// Takes one row the runtime wrote out of the transcript: the message went
    /// back to the queue. A row that is not there is already gone.
    fn forget(&self, _: &AgentContext, _: &RunScope, _message_id: &str) -> AgentResult<()> {
        Ok(())
    }
    /// A committed answer or an intentional removal must both suppress
    /// recovery. Owners without this evidence cannot authorize a repair.
    fn recorded_run_replies(&self, _: &AgentContext, _: &RunScope, ids: &[&str]) -> AgentResult<Vec<bool>> {
        Ok(vec![true; ids.len()])
    }
    fn recorded_send_prompts(&self, _: &AgentContext, _: &RunScope, ids: &[&str]) -> AgentResult<Vec<bool>> {
        Ok(vec![false; ids.len()])
    }
    /// `readWorkspaceConversationDeletion(...) !== null` (#184): the
    /// conversation is deleted (restorable) or purged. The prompt queue
    /// refuses to dispatch a deleted conversation. An owner that cannot see
    /// FN4's index answers false, as a conversation it never heard of.
    fn conversation_gone(&self, _: &AgentContext, _: &RunScope) -> AgentResult<bool> {
        Ok(false)
    }
}
pub struct ArchiveDeletion {pub conversation_id:String,pub run_ids:Vec<String>}
pub trait RunQueue: Send + Sync {
    fn assert_admissible(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        start: &Value,
    ) -> AgentResult<()>;
    fn pause(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()>;
    fn wake(&self, scope: &RunScope);
}
/// Plans are trusted native provider configuration, not a second actor implementation.
pub enum NativeActorPlan {
    Codex(crate::actors::codex::CodexRun),
    Claude(crate::actors::claude::ClaudeRun),
    Acp(crate::actors::acp::AcpRun),
    AcpConnection(crate::actors::acp_connection::AcpConnectionRun),
    ZCode(crate::actors::zcode::ZCodeRun),
    Pi(crate::actors::pi::PiRun),
    Muse(crate::actors::muse::MuseRun),
    OpenCode(crate::actors::opencode::OpenCodeRun),
    Deepseek(crate::actors::deepseek::DeepseekRun),
    Gemini(crate::actors::gemini::GeminiRun),
}
impl NativeActorPlan {
    /// The folders the person added to the project, where a delete is judged.
    pub(super) fn added_folders(&self) -> Vec<std::path::PathBuf> {
        match self {
            Self::Codex(run) => run.added_folders(),
            Self::Claude(run) => run.added_folders(),
            _ => vec![],
        }
    }
}
pub trait ActorPlanOwner: Send + Sync {
    fn prepare(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn crate::ports::ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan>;
    fn observe_result(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        request: &NativeToolRequest,
        model: &dyn crate::ports::ModelReservation,
        result: &crate::actors::ActorResult,
    ) -> AgentResult<()>;
    /// The incumbent's native request preparers (`prepareNativeRequest`), run
    /// once before material preparation and `prepare`; total by contract.
    fn prepare_request(&self, _ctx: &AgentContext, _scope: &RunScope, _request: &mut NativeToolRequest) {}
    /// The run's turn was refused before any actor read it: what
    /// `prepare_request` took for it goes back for the person's retry, which
    /// is a new run.
    fn give_back_request(&self, _ctx: &AgentContext, _scope: &RunScope, _run_id: &str) {}
    /// #183: what the prepared run's fork announces once its session is
    /// ready (`super::fork_announcement`); taken once per run.
    fn take_fork_announcement(&self, _run_id: &str) -> Option<super::fork_announcement::ForkAnnouncement> {
        None
    }
    /// The conversation-handoff delivery receipt a completed run earned in
    /// `observe_result` (what its native session has now seen); taken once,
    /// and recorded in the run as evidence, where the next turn's history
    /// reads it (`plan_stores::handoff_history`).
    fn take_handoff_delivery(&self, _run_id: &str) -> Option<Value> {
        None
    }
}
pub trait ActorFactory: Send + Sync {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor>;
}
pub struct NativeActors;
impl ActorFactory for NativeActors {
    fn start(&self, r: ActorResources, p: NativeActorPlan) -> AgentResult<RunningActor> {
        Ok(match p {
            NativeActorPlan::Codex(p) => crate::actors::codex::spawn(r, p, 64),
            NativeActorPlan::Claude(p) => crate::actors::claude::spawn(r, p, 64),
            NativeActorPlan::Acp(p) => crate::actors::acp::spawn(r, p, 64),
            NativeActorPlan::AcpConnection(p) => crate::actors::acp_connection::spawn(r, p, 64),
            NativeActorPlan::ZCode(p) => crate::actors::zcode::spawn(r, p, 64),
            NativeActorPlan::Pi(p) => crate::actors::pi::spawn(r, p, 64),
            NativeActorPlan::Muse(p) => crate::actors::muse::spawn(r, p, 64),
            NativeActorPlan::OpenCode(p) => crate::actors::opencode::spawn(r, p, 64),
            NativeActorPlan::Deepseek(p) => crate::actors::deepseek::spawn(r, p, 64),
            NativeActorPlan::Gemini(p) => crate::actors::gemini::spawn(r, p, 64),
        })
    }
}

/// Execution primitives owned by filesystem, terminal, browser and other native FNs.
/// FN3 surrounds every invocation with canonical admission and durable lifecycle events.
#[derive(Clone)]
pub struct NativeToolRequest {
    pub run_id: String,
    pub tool_call_id: String,
    pub capability_id: String,
    pub provider_id: String,
    pub input: Value,
    pub operation: Value,
    pub policy_context: Value,
    pub user_question_resume: Option<Value>,
    pub effective_effort: Option<String>,
    pub quota_replay: Option<QuotaReplay>,
    pub accepted_material: Option<Arc<super::accepted_material::PreparedMaterial>>,
}
/// Authenticated native checkpoint facts, never parsed from a client tool input.
/// Providers must use an observed exact transport operation, not reconstruct a
/// fresh CLI prompt from the lower-level provider request.
#[derive(Clone)]
pub struct QuotaReplay {
    pub provider_request: Value,
    pub checkpoint: Value,
}
pub struct QuotaFailure {
    pub details: Value,
    pub provider_request: Value,
}
pub enum NativeEffectResult {
    Output(Value),
    QuotaPaused(QuotaFailure),
}
pub trait NativeEffectOwner: Send + Sync {
    /// A dynamic call from a live provider has the cwd and model admitted at launch.
    /// The run's project scope remains available to existing workspace-wide tools.
    fn execute_actor_call(
        &self, ctx: &AgentContext, scope: &RunScope, _cwd: &std::path::Path,
        _choice: &crate::ports::ModelChoice, request: &NativeToolRequest,
    ) -> AgentResult<NativeEffectResult> {
        self.execute(ctx, scope, request)
    }
    fn execute(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeEffectResult>;
}
/// Workspace evidence is supplied by the real native diff/write-safety session.
/// Read failures may preserve an answer, but absence is never invented as proof.
pub trait NativeRunArtifacts: Send + Sync {
    /// Only a native refusal caused by another turn, after any zone fallback.
    fn undo_blocked_by_overlap(&self, _run_id: &str) -> bool { false }
    /// The turn ran without a snapshot because the folder's could not be taken in time.
    fn undo_snapshot_missing(&self, _run_id: &str) -> bool { false }
    /// The same, while the folder's first copies go on beside the project. `Some(true)`: the
    /// first turn of the folder that ran so, the one that tells the person.
    fn undo_copies_going_on(&self, _run_id: &str) -> Option<bool> { None }
    /// The last event of this turn told it: the next turn of the folder need not.
    fn undo_copies_told(&self, _run_id: &str) {}
    /// The turn ran without a snapshot because none was begun for it: a wake, or a message to an
    /// agent process whose own turn had none.
    fn undo_snapshot_not_begun(&self, _run_id: &str) -> bool { false }
    /// Observes retained writers without closing their custody interval. None
    /// means no final write-safety observation is available, never no changes.
    fn observe_retained_write_safety(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
    ) -> AgentResult<Option<Value>>;
    fn close_write_safety(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
    ) -> AgentResult<Value>;
    /// A turn whose process is kept ended, and what it left on disk is captured.
    /// Its writers stay open, so this proves nothing about write safety.
    fn kept_turn_captured(&self, _ctx: &AgentContext, _scope: &RunScope, _run_id: &str) {}
    fn read_diff(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str) -> AgentResult<Value>;
    /// The diff of an ended run whose process was kept, read from its sealed
    /// turn also after a restart. None while it is not sealed or no longer kept.
    fn read_kept_diff(&self, _ctx: &AgentContext, _scope: &RunScope, _run_id: &str) -> Option<Value> { None }
    fn read_mutation_evidence(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
        diff: &Value,
    ) -> AgentResult<MutationEvidence>;
}
pub struct MutationEvidence {
    pub undo_preimage: Option<Value>,
    pub workspace_mutation_audit: Option<Value>,
}

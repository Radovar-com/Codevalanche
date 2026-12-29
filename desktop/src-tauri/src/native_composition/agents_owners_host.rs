//! FN-3's run host: the desktop process authority (`DesktopRunHost` over
//! FN-7's `UpdateAuthorityImpl`) with its admission, grant and run-evidence
//! owners, bound late.
//!
//! THE ORDERING. `compose_runtime` runs from `bootstrap` before
//! `register_all` creates the one `UpdateAuthorityImpl`, and the run journal
//! (`RuntimeStore`) that the evidence owner reads exists only once the runtime
//! composed. So the runtime's `host` slot is [`LateRunHost`], which refuses
//! every call exactly as an absent host would (`native_owner_unavailable`)
//! until both halves are bound: [`bind_store`] from `agents::supply_seams`
//! and [`bind_update_authority`] from `register_all`. Nothing is admitted in
//! between; nothing is ever answered from a guess.
//!
//! The owners are the incumbents' behaviour, cited per item:
//! - admission lock: `withWorkspaceConversationRunAdmissionLock` (one key per
//!   tenant, workspace and conversation, shared with permanent deletion);
//! - current check: `requireCodevalancheDesktopNativeRunConversationId` and
//!   `assertWorkspaceConversationNotPermanentlyDeleted` over FN-4's ledger;
//! - origin: `queue` for a queued start (the only start that carries a
//!   server run id), `studio` for a direct one;
//! - initial policy: the desktop start never sends a policy, so Node's
//!   `startRun` journals `permissionMode: "ask"`, `permissionSnapshot: []`,
//!   `fullAccessAuthority: null`;
//! - evidence: the runtime's own journal (`StoreRunEvidence`) plus FN-4's
//!   projection receipt and the Undo cleanup records
//!   (`readCanonicalCodevalancheNativeSettlementEvidence`).
use super::agents_owners::archive_deletions_at;
use crate::commands::authorities::update::{
    fn3::{
        DesktopRunHost, NativeAdmissionOwner, NativeRunGrant, NativeSettlementReadbacks,
        StoreRunEvidence,
    },
    UpdateAuthorityImpl,
};
use codevalanche_agent_process::SetupGuard;
use codevalanche_agent_runtime::{
    actors::parked::RetainedHandoffAuthority,
    kernel,
    workspace::undo_record,
    runtime::{lifecycle::NativeMutationGuard, AdmissionGuard, AdmissionRequest, NativeRunHost, RunReservation, RunScope},
    AgentContext, AgentError, AgentResult, RuntimeStore,
};
use codevalanche_conversations::messages::{self, NativeSettlement, RuntimeMessageEvidence, TerminalEvidence};
use codevalanche_projects::{
    files::{AgentMutationScope, MaterializedAgentMutation},
    ProjectsContext, ProjectsError, ProjectsResult,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    sync::{Arc, Condvar, Mutex, RwLock},
    thread::ThreadId,
};

fn refused(status: u16, code: &str) -> AgentError {
    AgentError::new(status, code, code)
}
fn host_unavailable() -> AgentError {
    AgentError::new(503, "native_owner_unavailable", "Native run host is unavailable.")
}
fn sha256_hex(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
/// `new Date().toISOString()`.
fn iso_now() -> String {
    let t = time::OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second(),
        t.millisecond()
    )
}

// ---- the late binding ---------------------------------------------------

static STORE: RwLock<Option<Arc<RuntimeStore>>> = RwLock::new(None);
static HOST: RwLock<Option<Arc<DesktopRunHost>>> = RwLock::new(None);

/// The composed runtime's journal, for the evidence owner. First bind wins.
pub fn bind_store(store: Arc<RuntimeStore>) {
    let mut slot = STORE.write().unwrap_or_else(|p| p.into_inner());
    if slot.is_none() {
        *slot = Some(store);
    }
}
/// The bound journal, for FN-4's archive evidence (`None` until composed).
pub fn bound_store() -> Option<Arc<RuntimeStore>> {
    STORE.read().unwrap_or_else(|p| p.into_inner()).clone()
}
/// `register_all`'s one `UpdateAuthorityImpl`: binds the host only when the
/// runtime composed (its journal is bound). Returns whether the host is live.
pub fn bind_update_authority(update: &Arc<UpdateAuthorityImpl>) -> bool {
    let Some(store) = STORE.read().unwrap_or_else(|p| p.into_inner()).clone() else {
        return false;
    };
    let mut slot = HOST.write().unwrap_or_else(|p| p.into_inner());
    if slot.is_none() {
        *slot = Some(Arc::new(desktop_run_host(update.clone(), store)));
    }
    if let Some(host) = slot.as_ref() {
        super::agents_owners_lifecycle::bind_run_host(host.clone());
    }
    true
}
/// The host over its production owners (one context registry shared by the
/// admission owner, which records each granted run's caller, and the
/// readbacks, which read FN-4 as that caller).
pub fn desktop_run_host(update: Arc<UpdateAuthorityImpl>, store: Arc<RuntimeStore>) -> DesktopRunHost {
    let contexts = Arc::new(RunContexts::default());
    DesktopRunHost::new(
        update,
        Arc::new(Fn4RunAdmission { contexts: contexts.clone() }),
        Arc::new(StoreRunEvidence::new(
            store.clone(),
            Arc::new(Fn4SettlementReadbacks { store, contexts }),
        )),
    )
}
/// The bound host, for the artifact owner (custody closure is the host's).
pub fn bound_host() -> AgentResult<Arc<DesktopRunHost>> {
    HOST.read().unwrap_or_else(|p| p.into_inner()).clone().ok_or_else(host_unavailable)
}

/// While a Safe Reset runs, nothing starts an agent: not the person, not a
/// waiting message, not the Coordinator.
static RESETTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn hold_new_runs(held: bool) {
    RESETTING.store(held, std::sync::atomic::Ordering::SeqCst);
}
pub fn new_runs_held() -> bool {
    RESETTING.load(std::sync::atomic::Ordering::SeqCst)
}
fn starting_host() -> AgentResult<Arc<DesktopRunHost>> {
    if new_runs_held() {
        return Err(host_unavailable());
    }
    bound_host()
}

/// The runtime's `host` slot: the bound `DesktopRunHost`, or the absent
/// host's refusal.
pub struct LateRunHost;
impl NativeRunHost for LateRunHost {
    fn lock_admission(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        bound_host()?.lock_admission(ctx, scope)
    }
    fn reserve(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        starting_host()?.reserve(ctx, request)
    }
    fn reserve_send(&self, ctx: &AgentContext, request: &AdmissionRequest, before_issue: &dyn Fn() -> AgentResult<()>)
        -> Result<Arc<dyn RunReservation>, codevalanche_agent_runtime::runtime::SendReservationError> {
        use codevalanche_agent_runtime::runtime::SendReservationError;
        starting_host().map_err(SendReservationError::Unissued)?.reserve_send(ctx,request,before_issue)
    }
    fn recover(&self, ctx: &AgentContext, scope: &RunScope, binding: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        starting_host()?.recover(ctx, scope, binding)
    }
    fn renew_unstarted_queue_reservation(
        &self, ctx: &AgentContext, request: &AdmissionRequest, binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        starting_host()?.renew_unstarted_queue_reservation(ctx, request, binding)
    }
    fn retained_handoff(
        &self,
        ctx: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn RetainedHandoffAuthority>> {
        bound_host()?.retained_handoff(ctx, previous, next)
    }
    fn project_full_access(&self, scope: &RunScope) -> bool {
        super::missions::project_full_access(scope)
    }
    /// Missions v2: an agent's own Git checkout as its run's folder.
    fn admits_checkout(&self, _ctx: &AgentContext, scope: &RunScope, folder: &std::path::Path) -> bool {
        super::missions::admits_checkout(scope, folder)
    }
    /// A Missions worker's persisted checkout: every run of its conversation,
    /// the owner's direct messages included, starts there.
    fn assigned_checkout(&self, _ctx: &AgentContext, scope: &RunScope) -> AgentResult<Option<std::path::PathBuf>> {
        super::missions::assigned_work_folder(scope)
    }
}
pub fn late_run_host() -> Arc<dyn NativeRunHost> {
    Arc::new(LateRunHost)
}

// ---- the admission lock ---------------------------------------------------

/// `withWorkspaceConversationRunAdmissionLock`: one holder per key. Re-entry
/// from the holding thread nests (the runtime takes admission again inside a
/// held step); another thread waits.
#[derive(Default)]
pub struct ConversationRunAdmission {
    held: Mutex<BTreeMap<String, (ThreadId, usize)>>,
    changed: Condvar,
}
pub struct ConversationRunAdmissionGuard {
    lock: Arc<ConversationRunAdmission>,
    key: String,
}
impl AdmissionGuard for ConversationRunAdmissionGuard {}
impl Drop for ConversationRunAdmissionGuard {
    fn drop(&mut self) {
        let mut held = self.lock.held.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((_, depth)) = held.get_mut(&self.key) {
            *depth -= 1;
            if *depth == 0 {
                held.remove(&self.key);
            }
        }
        self.lock.changed.notify_all();
    }
}
impl ConversationRunAdmission {
    pub fn shared() -> Arc<Self> {
        static LOCK: std::sync::OnceLock<Arc<ConversationRunAdmission>> = std::sync::OnceLock::new();
        LOCK.get_or_init(|| Arc::new(Self::default())).clone()
    }
    /// The incumbent's key: `[tenantId, workspaceId, conversationId.trim()]`;
    /// a run without a chat id has the blank slot (there is no General).
    pub fn key(tenant_id: &str, workspace_id: &str, conversation_id: &str) -> String {
        let conversation = conversation_id.trim();
        format!(
            "conversation-run-admission:{}",
            json!([tenant_id, workspace_id, conversation])
        )
    }
    pub fn acquire(self: &Arc<Self>, key: String) -> AgentResult<ConversationRunAdmissionGuard> {
        let me = std::thread::current().id();
        let mut held = self.held.lock().map_err(|_| refused(409, "fn3_admission_lock_unavailable"))?;
        loop {
            match held.get_mut(&key) {
                None => {
                    held.insert(key.clone(), (me, 1));
                    break;
                }
                Some((owner, depth)) if *owner == me => {
                    *depth += 1;
                    break;
                }
                Some(_) => {
                    held = self
                        .changed
                        .wait(held)
                        .map_err(|_| refused(409, "fn3_admission_lock_unavailable"))?;
                }
            }
        }
        Ok(ConversationRunAdmissionGuard { lock: self.clone(), key })
    }

    /// Archive holds the Missions lock. Never wait here for an admission which
    /// can call Missions while it holds this conversation's gate.
    pub(crate) fn try_acquire_for_archive(self: &Arc<Self>, key: String) -> Option<ConversationRunAdmissionGuard> {
        let mut held = self.held.lock().ok()?;
        if held.contains_key(&key) { return None; }
        held.insert(key.clone(), (std::thread::current().id(), 1));
        Some(ConversationRunAdmissionGuard { lock: self.clone(), key })
    }
}

// ---- the admission owner -------------------------------------------------

/// Each granted run's caller, by admission request id: the readbacks read
/// FN-4 as the caller who started the run, never as an ambient identity.
#[derive(Default)]
pub struct RunContexts {
    by_admission: Mutex<BTreeMap<String, ProjectsContext>>,
}
impl RunContexts {
    fn record(&self, admission_request_id: &str, ctx: &ProjectsContext) -> AgentResult<()> {
        self.by_admission
            .lock()
            .map_err(|_| refused(409, "fn3_run_context_unavailable"))?
            .insert(admission_request_id.to_owned(), ctx.clone());
        Ok(())
    }
    fn caller(&self, binding: &Value) -> AgentResult<ProjectsContext> {
        let id = binding["admissionRequestId"].as_str().unwrap_or("");
        let ctx = self
            .by_admission
            .lock()
            .map_err(|_| refused(409, "fn3_run_context_unavailable"))?
            .get(id)
            .cloned()
            .ok_or_else(|| refused(409, "native_settlement_caller_mismatch"))?;
        // `readCanonicalCodevalancheNativeSettlementEvidence`'s caller check.
        if binding["tenantId"] != ctx.tenant_id.as_str() || binding["userId"] != ctx.owner_id.as_str() {
            return Err(refused(409, "native_settlement_caller_mismatch"));
        }
        Ok(ctx)
    }
    fn forget(&self, binding: &Value) {
        if let (Ok(mut map), Some(id)) = (self.by_admission.lock(), binding["admissionRequestId"].as_str()) {
            map.remove(id);
        }
    }
}

/// `requireCodevalancheDesktopNativeRunConversationId`.
fn required_conversation(conversation_id: &str) -> AgentResult<&str> {
    match conversation_id.trim() {
        "" => Err(refused(409, "backend_admission_conversation_required")),
        named => Ok(named),
    }
}
/// `assertWorkspaceConversationNotPermanentlyDeleted` at the authorized
/// metadata root of the registered workspace.
fn assert_not_purged(ctx: &ProjectsContext, workspace_id: &str, conversation_id: &str) -> AgentResult<()> {
    let manifest = codevalanche_projects::registry::read_manifest_for_run(ctx, workspace_id)?;
    ctx.authorize_workspace(&manifest, "agent.run")?;
    let purged = archive_deletions_at(&ctx.metadata_root(&manifest)?)?;
    if purged.iter().any(|row| row.conversation_id == conversation_id) {
        return Err(AgentError::new(404, "not_found", "Conversation not found."));
    }
    Ok(())
}

pub struct Fn4RunAdmission {
    contexts: Arc<RunContexts>,
}
impl NativeAdmissionOwner for Fn4RunAdmission {
    fn lock(&self, _: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        let conversation = required_conversation(&scope.conversation_id)?;
        let key = ConversationRunAdmission::key(&scope.tenant_id, &scope.workspace_id, conversation);
        Ok(Box::new(ConversationRunAdmission::shared().acquire(key)?))
    }
    fn assert_current(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()> {
        let conversation = required_conversation(&scope.conversation_id)?;
        assert_not_purged(&ctx.projects, &scope.workspace_id, conversation)
    }
    fn grant(&self, ctx: &AgentContext, request: &AdmissionRequest) -> AgentResult<Arc<dyn NativeRunGrant>> {
        let scope = &request.scope;
        if ctx.projects.tenant_id != scope.tenant_id || ctx.projects.owner_id != scope.actor_id {
            return Err(refused(409, "backend_admission_durable_context_required"));
        }
        let engine = super::missions::engine();
        codevalanche_missions::mission_finish::check_archive_admission(
            engine.as_ref().map(|e| &e.store), &super::missions::database_path(&ctx.projects.profile_dir),
            &scope.tenant_id, &scope.workspace_id, &scope.conversation_id, request.by_owner,
        ).map_err(|e| AgentError::new(e.status, e.code, e.message))?;
        self.contexts.record(&request.admission_request_id, &ctx.projects)?;
        Ok(Arc::new(SessionRunGrant {
            browser: Arc::default(),
            ctx: ctx.projects.clone(),
            scope: scope.clone(),
            state: Arc::new((Mutex::new(GrantState::default()), Condvar::new())),
        }))
    }
    /// `reserveCodevalancheDesktopAuthenticatedNativeRun`'s origin: only the
    /// queued start (`start_queue`) carries a server run id.
    fn origin(&self, _: &AgentContext, request: &AdmissionRequest) -> AgentResult<String> {
        Ok(if request.requested_run_id.is_some() { "queue" } else { "studio" }.into())
    }
}

// ---- the run grant --------------------------------------------------------

#[derive(Default)]
struct GrantState {
    stopped: bool,
    revoked: bool,
}
/// The admitted caller's grant for one run: the session identity and the
/// workspace authorization it was admitted under, rechecked on every use,
/// with Stop withdrawing foreground rights and revocation ending them.
pub struct SessionRunGrant {
    browser: Arc<std::sync::OnceLock<super::agents_tools::real_browser::Grant>>,
    ctx: ProjectsContext,
    scope: RunScope,
    state: Arc<(Mutex<GrantState>, Condvar)>,
}
impl SessionRunGrant {
    fn flags(&self) -> AgentResult<(bool, bool)> {
        let state = self.state.0.lock().map_err(|_| refused(409, "fn3_grant_unavailable"))?;
        Ok((state.stopped, state.revoked))
    }
    fn check_revocation(&self) -> AgentResult<()> {
        if self.flags()?.1 {
            return Err(refused(409, "fn3_grant_revoked"));
        }
        Ok(())
    }
    fn check_identity(&self, ctx: &ProjectsContext) -> AgentResult<()> {
        if ctx.tenant_id != self.ctx.tenant_id || ctx.owner_id != self.ctx.owner_id {
            return Err(refused(409, "agent_mutation_authority_mismatch"));
        }
        Ok(())
    }
}
impl NativeRunGrant for SessionRunGrant {
    fn on_reserved(&self, request: &AdmissionRequest, run_id: &str) {
        if let Some(grant) = super::agents_tools::real_browser::admit(request, run_id) {
            let _ = self.browser.set(grant);
        }
    }
    fn initial_policy(&self) -> AgentResult<Value> {
        Ok(json!({"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null}))
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        Some(self.check_revocation())
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.check_revocation()?;
        let conversation = required_conversation(&self.scope.conversation_id)?;
        assert_not_purged(&self.ctx, &self.scope.workspace_id, conversation)
    }
    fn reserve_setup(&self) -> AgentResult<Box<dyn SetupGuard>> {
        let (stopped, revoked) = self.flags()?;
        if revoked {
            return Err(refused(409, "fn3_grant_revoked"));
        }
        if stopped {
            return Err(refused(409, "fn3_foreground_stopped"));
        }
        Ok(Box::new(()))
    }
    fn authorize_effect(&self, _: &str, _: &Value) -> AgentResult<()> {
        let (stopped, _) = self.flags()?;
        if stopped {
            return Err(refused(409, "fn3_foreground_stopped"));
        }
        NativeRunGrant::assert_current(self)
    }
    fn stop(&self, _: bool) -> AgentResult<()> {
        self.state.0.lock().map_err(|_| refused(409, "fn3_grant_unavailable"))?.stopped = true;
        self.state.1.notify_all();
        if let Some(browser) = self.browser.get() { browser.stop(); }
        Ok(())
    }
    fn revoke(&self) -> AgentResult<()> {
        let mut state = self.state.0.lock().map_err(|_| refused(409, "fn3_grant_unavailable"))?;
        state.revoked = true;
        state.stopped = true;
        self.state.1.notify_all();
        drop(state);
        if let Some(browser) = self.browser.get() { browser.stop(); }
        Ok(())
    }
    fn reserve_mutation(
        &self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
    ) -> ProjectsResult<Box<dyn NativeMutationGuard>> {
        let project = |e: AgentError| ProjectsError {
            status: e.status,
            code: e.code,
            message: e.message,
            details: e.details,
        };
        self.check_identity(ctx).map_err(project)?;
        if scope.tenant_id != self.scope.tenant_id
            || scope.owner_id != self.scope.actor_id
            || scope.workspace_id != self.scope.workspace_id
        {
            return Err(ProjectsError::new(409, "agent_mutation_authority_mismatch", "agent_mutation_authority_mismatch"));
        }
        let (stopped, revoked) = self.flags().map_err(project)?;
        if revoked || stopped {
            return Err(ProjectsError::new(409, "fn3_foreground_stopped", "fn3_foreground_stopped"));
        }
        NativeRunGrant::assert_current(self).map_err(project)?;
        Ok(Box::new(GrantMutation {
            grant: SessionRunGrant {
                browser: self.browser.clone(),
                ctx: self.ctx.clone(),
                scope: self.scope.clone(),
                state: self.state.clone(),
            },
        }))
    }
}
/// A mutation reservation under the grant: each phase rechecks it, so a Stop
/// or revocation between prepare and commit refuses the commit.
struct GrantMutation {
    grant: SessionRunGrant,
}
impl GrantMutation {
    fn current(&self, ctx: &ProjectsContext) -> ProjectsResult<()> {
        let project = |e: AgentError| ProjectsError {
            status: e.status,
            code: e.code,
            message: e.message,
            details: e.details,
        };
        self.grant.check_identity(ctx).map_err(project)?;
        let (stopped, _) = self.grant.flags().map_err(project)?;
        if stopped {
            return Err(ProjectsError::new(409, "fn3_foreground_stopped", "fn3_foreground_stopped"));
        }
        NativeRunGrant::assert_current(&self.grant).map_err(project)
    }
}
impl NativeMutationGuard for GrantMutation {
    fn prepare(&mut self, ctx: &ProjectsContext, _: &MaterializedAgentMutation<'_>) -> ProjectsResult<()> {
        self.current(ctx)
    }
    fn assert_current(&mut self, ctx: &ProjectsContext, _: &MaterializedAgentMutation<'_>) -> ProjectsResult<()> {
        self.current(ctx)
    }
    fn commit_transition(&mut self, ctx: &ProjectsContext, _: &AgentMutationScope, _: &Value) -> ProjectsResult<()> {
        self.current(ctx)
    }
}

// ---- the settlement readbacks ----------------------------------------------

/// The journal's own terminal verdict for FN-4's projection check.
struct JournalTerminal {
    run_id: String,
    status: &'static str,
    settlement: NativeSettlement,
}
impl RuntimeMessageEvidence for JournalTerminal {
    fn run_status(&self, _: &str, run_id: &str) -> codevalanche_conversations::Result<Option<String>> {
        Ok((run_id == self.run_id).then(|| self.status.to_owned()))
    }
    fn terminal_settlement(&self, _: &str, _: &str, run_id: &str) -> codevalanche_conversations::Result<Option<NativeSettlement>> {
        Ok((run_id == self.run_id).then(|| self.settlement.clone()))
    }
}

/// `readCanonicalCodevalancheNativeSettlementEvidence`'s two readbacks: the
/// persisted projection's message hash under FN-4's HEAD custody, and the
/// hash of the Undo cleanup records the run's preimage requires.
pub struct Fn4SettlementReadbacks {
    store: Arc<RuntimeStore>,
    contexts: Arc<RunContexts>,
}
impl NativeSettlementReadbacks for Fn4SettlementReadbacks {
    fn projection_and_cleanup(&self, binding: &Value) -> AgentResult<(String, String)> {
        let mut projects = self.contexts.caller(binding)?;
        projects.now = iso_now();
        let field = |key: &str| {
            binding[key]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| refused(409, "native_settlement_binding_mismatch"))
        };
        let (run_id, workspace_id, conversation_id) = (field("runId")?, field("workspaceId")?, field("conversationId")?);
        let events = self.store.read_run_full_for_wire(run_id)?;
        let terminal = events.last().ok_or_else(|| refused(409, "native_settlement_terminal_missing"))?;
        let value = terminal.try_value()?;
        let status = match value["kind"].as_str() {
            Some("run.finished") => "completed",
            Some("run.failed") => "failed",
            Some("run.cancelled") => "cancelled",
            _ => return Err(refused(409, "native_settlement_terminal_missing")),
        };
        let evidence = JournalTerminal {
            run_id: run_id.to_owned(),
            status,
            settlement: NativeSettlement {
                binding: binding.clone(),
                terminal_sequence: value["seq"]
                    .as_u64()
                    .ok_or_else(|| refused(409, "native_settlement_sequence_invalid"))?,
                terminal_event_sha256: sha256_hex(&terminal.json_stringify()),
            },
        };
        let history = projects.clone();
        let store = codevalanche_conversations::Context::new(projects);
        let terminal = TerminalEvidence::verify(&store, workspace_id, conversation_id, run_id, &evidence)?;
        // The run's answer row carries its terminal receipt, as the incumbent
        // writes it with the terminal evidence; FN-4's own completion writer
        // stamps it (idempotently) when the row predates the receipt.
        if !messages::complete_runtime_projection(&store, &terminal)? {
            return Err(refused(409, "native_settlement_cleanup_incomplete"));
        }
        let projection = messages::projection_evidence(&store, &terminal)?;
        let state = kernel::replay_wire_events(&events)?;
        let cleanup = undo_record::cleanup_records(&history, workspace_id, &state.try_value()?)?;
        self.contexts.forget(binding);
        Ok((projection.message_sha256().to_owned(), sha256_hex(&cleanup)))
    }
}
#[cfg(test)]
#[path = "agents_owners_host_tests.rs"]
mod tests;

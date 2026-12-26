//! Native lifecycle integration. Host reservations are private, in-process capabilities.
use super::*;
use crate::kernel::RunStatus;
use codevalanche_projects::files::{
    AgentMutationScope, MaterializedAgentMutation, NativeAgentMutationAuthority,
    NativeAgentMutationReservation,
};
use codevalanche_projects::recovery::{RecoveryHost, RecoveryStopReceipt, StopInventory};
use codevalanche_projects::registry::{
    ProjectLifecycleScope, ProjectLifecycleService, ProjectQuiescence,
};
use codevalanche_projects::{ProjectsContext, ProjectsError, ProjectsResult};
use std::sync::Arc;

fn project_error(e: crate::AgentError) -> ProjectsError {
    ProjectsError {
        status: e.status,
        code: e.code,
        message: e.message,
        details: e.details,
    }
}
fn occupied() -> ProjectsError {
    ProjectsError::new(409, "project_delete_running", "project_delete_running")
        .with_details(json!({"paths":[]}))
}
fn context(ctx: &ProjectsContext) -> AgentContext {
    AgentContext {
        projects: ctx.clone(),
        request_id: "native-lifecycle".into(),
        now: ctx.now.clone(),
    }
}

impl NativeRuntime {
    /// Closing a project ends only this caller's physical owners in it. Merely
    /// selecting another project never calls this operation.
    pub fn close_workspace(&self, ctx: &AgentContext, workspace_id: &str) -> AgentResult<()> {
        let manifest = codevalanche_projects::registry::read_manifest_raw(&ctx.projects, workspace_id)?;
        ctx.projects.authorize_workspace(&manifest, "workspace.edit")?;
        let owners = {
            let runs = self.owned.lock().map_err(|_| super::transitions::fail("run_owner_poisoned"))?;
            runs.iter().filter(|(_, run)| run.scope.workspace_id == workspace_id
                && run.scope.tenant_id == ctx.projects.tenant_id
                && run.scope.actor_id == ctx.projects.owner_id)
                .map(|(id, run)| (id.clone(), run.scope.clone(), run.physical.clone(), run.held_handle(id)))
                .collect::<Vec<_>>()
        };
        let Some((_, scope, _, _)) = owners.first() else { return Ok(()) };
        let _admission = self.services.host.lock_admission(ctx, scope)?;
        // Admission may have published a physical owner while this close was
        // waiting on the workspace gate. Capture it under that gate as well.
        let owners = {
            let runs = self.owned.lock().map_err(|_| super::transitions::fail("run_owner_poisoned"))?;
            runs.iter().filter(|(_, run)| run.scope.workspace_id == workspace_id
                && run.scope.tenant_id == ctx.projects.tenant_id
                && run.scope.actor_id == ctx.projects.owner_id)
                .map(|(id, run)| (id.clone(), run.scope.clone(), run.physical.clone(), run.held_handle(id)))
                .collect::<Vec<_>>()
        };
        // Signal every owner before waiting for any one; a slow drain must not
        // keep other conversations of the closing project running.
        let mut told = Ok(());
        for (id, scope, _, actor) in &owners {
            // S4-A02: bound to its holder, so a hand-over meanwhile is not hit.
            if let Some(actor) = actor {
                told = told.and(self.stop_for_close(ctx, id, scope, actor));
                actor.retire();
            }
        }
        told?;
        for (id, _, physical, _) in &owners {
            let state = self.state(ctx, id)?;
            if !super::transitions::ended(state.logic_view()) {
                if let Err(refused) = self.cancel(ctx, id, "workspace_closed") {
                    // It ended on its own meanwhile: that is what closing asks for.
                    if !super::transitions::ended(self.state(ctx, id)?.logic_view()) { return Err(refused); }
                }
            }
            if let Some(physical) = physical {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
                loop {
                    if let Some(done) = physical.poll(std::time::Duration::from_millis(25))? {
                        if !done.closure_confirmed {
                            return Err(super::transitions::fail("external_agent_process_tree_cleanup_unconfirmed"));
                        }
                        break;
                    }
                    if std::time::Instant::now() >= deadline {
                        return Err(super::transitions::fail("workspace_process_tree_cleanup_timeout"));
                    }
                }
            }
        }
        Ok(())
    }

    /// Signals an agent its project closes under. The stop is written down
    /// before the agent's end can be: an end nobody asked for is a failure.
    /// What waits in its queue is held as by any Stop: the agent may be gone
    /// before `cancel` is reached. An agent whose stop cannot be written down
    /// is signalled all the same, and so are those after it.
    fn stop_for_close(&self, ctx: &AgentContext, id: &str, scope: &RunScope, actor: &crate::actors::ActorHandle) -> AgentResult<()> {
        let told = self.stop_in_writing(ctx, id, scope, actor);
        if told.is_err() { actor.stop(); }
        told
    }
    fn stop_in_writing(&self, ctx: &AgentContext, id: &str, scope: &RunScope, actor: &crate::actors::ActorHandle) -> AgentResult<()> {
        let transition = self.transition_for_scope(scope)?;
        let waiting = self.stop_first.waiting();
        let serial = transition.lock().map_err(|_| super::transitions::fail("run_owner_poisoned"))?;
        drop(waiting);
        let answered = actor.stop().answered_before_abort;
        if answered || super::transitions::ended(self.state_unchecked(id)?.logic_view()) { return Ok(()); }
        // What cannot be written now is asked again, and answered for, by the cancel that follows.
        let _ = self.cancel_with_lease_takeover(id, "workspace_closed", &self.clock.now(), true);
        let pausing = transition.begin_pause();
        drop(serial);
        let _ = self.services.queue.pause(ctx, scope);
        drop(pausing);
        Ok(())
    }

    /// Safe Reset deletes the journal every agent writes to: each project is
    /// closed as `close_workspace` closes one, whoever its owner is. An error
    /// says that something may still run.
    pub fn stop_every_run(&self, ctx: &AgentContext) -> AgentResult<()> {
        let poisoned = |_| super::transitions::fail("run_owner_poisoned");
        // A start that passed the host's door before it closed becomes an owned run
        // only at the end of its admission: wait for that one, or it is missed.
        drop(self.start_admission.lock().map_err(|_| super::transitions::fail("run_owner_poisoned"))?);
        let owners = self.owned.lock().map_err(poisoned)?.iter()
            .map(|(id, run)| (id.clone(), run.scope.clone(), run.held_handle(id)))
            .collect::<Vec<_>>();
        let mut scopes = std::collections::BTreeSet::new();
        let as_owner = |tenant: &str, owner: &str| {
            let mut own = ctx.clone();
            (own.projects.tenant_id, own.projects.owner_id) = (tenant.to_owned(), owner.to_owned());
            own
        };
        let mut told = Ok(());
        for (id, scope, actor) in owners {
            // Every agent hears it before the first is waited for.
            if let Some(actor) = actor { told = told.and(self.stop_for_close(&as_owner(&scope.tenant_id, &scope.actor_id), &id, &scope, &actor)); }
            scopes.insert((scope.tenant_id, scope.actor_id, scope.workspace_id));
        }
        told?;
        for (tenant, owner, workspace) in scopes {
            self.close_workspace(&as_owner(&tenant, &owner), &workspace)?;
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while self.owned.lock().map_err(poisoned)?.values().any(|run| {
            run.executing || run.foreground.as_ref().is_some_and(|cycle| cycle.active()) || run.actor.is_some()
        }) {
            if std::time::Instant::now() >= deadline {
                return Err(super::transitions::fail("workspace_process_tree_cleanup_timeout"));
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        Ok(())
    }
}

/// The same workspace-wide lock used by admission must be held until this guard drops.
/// Implementations must refuse unavailable legacy occupancy and unverified child closure.
pub trait NativeProjectGuard: Send + Sync {
    fn check_current(&self) -> ProjectsResult<()>;
    fn stop_preview_and_watchers(&self) -> ProjectsResult<()>;
}
/// A non-serializable owner capability. It holds the revocation and commit reservation.
pub trait NativeMutationGuard: Send {
    fn prepare(
        &mut self,
        ctx: &ProjectsContext,
        materialized: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()>;
    fn assert_current(
        &mut self,
        ctx: &ProjectsContext,
        materialized: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()>;
    fn commit_transition(
        &mut self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
        result: &Value,
    ) -> ProjectsResult<()>;
}
/// Desktop composition must bind these primitives to the actual admission, grant,
/// custody and preview owners. There is intentionally no default implementation.
pub trait LifecycleNativeHost: Send + Sync {
    fn reserve_project(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn NativeProjectGuard>>;
    fn reserve_mutation(
        &self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
        run: &RunScope,
        binding: &Value,
    ) -> ProjectsResult<Box<dyn NativeMutationGuard>>;
    fn liveness(&self, ctx: &ProjectsContext, run_id: Option<&str>) -> ProjectsResult<String>;
    fn changed_files(&self, ctx: &ProjectsContext, root: Option<&str>) -> ProjectsResult<Value>;
    fn stop_inventory(&self, ctx: &ProjectsContext, run_id: Option<&str>) -> StopInventory;
    /// Uses physical custody and TurnStore closure; successful cancellation alone is not proof.
    fn stop_and_prove_closure(
        &self,
        ctx: &ProjectsContext,
        run_id: &str,
    ) -> ProjectsResult<RecoveryStopReceipt>;
}
pub struct LifecycleRuntime {
    pub runtime: Arc<NativeRuntime>,
    pub host: Arc<dyn LifecycleNativeHost>,
}
impl LifecycleRuntime {
    /// This project has at least one owner, and each one only keeps an agent
    /// warm: nothing executing, no foreground cycle, and its journal ended.
    fn idle_kept_agents_only(&self, workspace_id: &str) -> bool {
        let owners: Vec<String> = match self.runtime.owned.lock() {
            Ok(owned) => {
                let mine: Vec<_> = owned.iter().filter(|(_, r)| r.scope.workspace_id == workspace_id).collect();
                if mine.is_empty() || mine.iter().any(|(_, r)| r.executing || r.foreground.as_ref().is_some_and(|c| c.active()) || r.publication_error.is_some()) {
                    return false;
                }
                mine.into_iter().map(|(id, _)| id.clone()).collect()
            }
            Err(_) => return false,
        };
        owners.iter().all(|id| {
            self.runtime
                .state_unchecked(id)
                .is_ok_and(|state| super::transitions::ended(state.logic_view()))
        })
    }
}

/// Refuse malformed or unknown canonical projections rather than assuming emptiness.
pub fn project_has_occupancy(
    scope: &ProjectLifecycleScope,
    runs: &[Value],
) -> ProjectsResult<bool> {
    for state in runs {
        let id = state["workspace"]["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(occupied)?;
        // 1.1.73.9 (Maintainer's retest, 23 Nov 2026): a degraded or unknown run of
        // ANOTHER project refused this one's deletion (409). Deleting a project
        // removes only its own data, so only its own runs are checked; a run
        // that names no project still refuses (it cannot be attributed).
        if id != scope.workspace_id {
            continue;
        }
        // A run waiting on an approval, a question or its own stop occupies
        // its project like `running`. Older project records may carry a
        // pending or paused status.
        let native_status = RunStatus::read(state);
        let legacy_status = matches!(state["status"].as_str(), Some("pending" | "paused"));
        let known = matches!(
            native_status,
            Some(RunStatus::Running | RunStatus::Interrupted | RunStatus::WaitingApproval
                | RunStatus::WaitingUserInput | RunStatus::CancelRequested | RunStatus::Finished
                | RunStatus::Failed | RunStatus::Cancelled)
        );
        if !known && !legacy_status {
            return Err(occupied());
        }
        if state["degradedEvents"]
            .as_array()
            .is_some_and(|events| !events.is_empty())
        {
            return Err(occupied());
        }
        // ui-1141 (9 Nov 2026): projects sharing one folder are independent.
        // Deleting a project removes only its own data, never the folder, so
        // only its own runs (by id) occupy it; another project's run on the
        // same folder never blocks it.
        if !native_status.is_some_and(RunStatus::is_terminal) {
            return Ok(true);
        }
    }
    Ok(false)
}
fn check_runtime(rt: &NativeRuntime, scope: &ProjectLifecycleScope) -> ProjectsResult<()> {
    let runs = rt.store.list_runs_for_wire().map_err(project_error)?;
    // 1.1.73.9: only this project's runs (and runs naming no project) must
    // have a known policy; another project's old run never refuses it.
    for projection in &runs {
        let id = projection.logic_view()["workspace"]["id"].as_str().filter(|id| !id.is_empty());
        if id.is_none_or(|id| id == scope.workspace_id) {
            projection.assert_policy_known().map_err(project_error)?;
        }
    }
    let values: Vec<Value> = runs.iter().map(|r| r.logic_view().clone()).collect();
    if project_has_occupancy(scope, &values)? {
        return Err(occupied());
    }
    let owned = rt.owned.lock().map_err(|_| occupied())?;
    // A retained reservation, actor, or unresolved publication can outlive a terminal journal.
    if owned.values().any(|r| {
        r.scope.workspace_id == scope.workspace_id
            && (r.executing || r.foreground.as_ref().is_some_and(|cycle|cycle.active()) || r.actor.is_some() || r.publication_error.is_some())
    }) {
        return Err(occupied());
    }
    Ok(())
}
struct ProjectGuard {
    runtime: Arc<NativeRuntime>,
    scope: ProjectLifecycleScope,
    guard: Box<dyn NativeProjectGuard>,
}
impl ProjectQuiescence for ProjectGuard {
    fn check_current(&self) -> ProjectsResult<()> {
        self.guard.check_current()?;
        check_runtime(&self.runtime, &self.scope)
    }
}
/// Runs of this project that no process owns and that can never end by
/// themselves: interrupted by a restart, or parked on a usage limit. Only this
/// project's by id: another project's run on the same folder is its own (ui-1141).
pub fn stranded_project_runs(workspace_id: &str, runs: &[Value]) -> Vec<String> {
    runs.iter()
        .filter(|state| RunStatus::read(state) == Some(RunStatus::Interrupted) || state["status"] == "paused")
        .filter(|state| state["workspace"]["id"].as_str() == Some(workspace_id))
        .filter_map(|state| state["runId"].as_str().map(str::to_owned))
        .collect()
}
impl ProjectLifecycleService for LifecycleRuntime {
    fn settle_stranded_runs(
        &self,
        _ctx: &ProjectsContext,
        workspace_id: &str,
        _code_roots: &[std::path::PathBuf],
    ) {
        let Ok(runs) = self.runtime.store.list_runs_for_wire() else { return };
        let values: Vec<Value> = runs.iter().map(|r| r.logic_view().clone()).collect();
        let live: Vec<String> = match self.runtime.owned.lock() {
            Ok(owned) => owned
                .iter()
                .filter(|(_, r)| r.executing || r.foreground.as_ref().is_some_and(|c| c.active()) || r.actor.is_some())
                .map(|(id, _)| id.clone())
                .collect(),
            Err(_) => return,
        };
        // Projects authorized the caller for workspace.delete before this call.
        for id in stranded_project_runs(workspace_id, &values) {
            if live.contains(&id) {
                continue;
            }
            // No process owns it, so only its journal is ended (as Stop does
            // for a run without an actor). A failure leaves the run as it was
            // and quiesce_project then refuses with project_delete_running.
            let Ok(transition) = self.runtime.transition_for_run(&id) else { return };
            let Ok(_serial) = transition.lock() else { return };
            let now = self.runtime.clock.now();
            let _ = self.runtime.cancel_journal_with_takeover(&id, "workspace_closed", &now);
        }
        // An agent kept alive after its turn (1:1 with its CLI) is not a running
        // conversation, but it held the project: Remove project answered
        // project_delete_running for as long as the CLI stayed warm (drum-31 on
        // 1.1.75 B: 409 for 120 s, twice). When every owner of this project is
        // idle and its turn has ended, the project is closed the way Close
        // project closes it. A turn still running keeps refusing.
        if self.idle_kept_agents_only(workspace_id) {
            let _ = self.runtime.close_workspace(&context(_ctx), workspace_id);
        }
    }
    fn stop_project_runs(&self, ctx: &ProjectsContext, workspace_id: &str) {
        // A failure leaves the runs as they were: quiesce_project then refuses, and the
        // deletion stays asked for until the next start.
        let _ = self.runtime.close_workspace(&context(ctx), workspace_id);
    }
    fn quiesce_project(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn ProjectQuiescence>> {
        let guard = self.host.reserve_project(ctx, scope)?;
        guard.check_current()?;
        check_runtime(&self.runtime, scope)?;
        guard.stop_preview_and_watchers()?;
        guard.check_current()?;
        check_runtime(&self.runtime, scope)?;
        Ok(Box::new(ProjectGuard {
            runtime: self.runtime.clone(),
            scope: scope.clone(),
            guard,
        }))
    }
}
struct MutationGuard {
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    id: String,
    scope: AgentMutationScope,
    run: RunScope,
    owner: Arc<dyn RunReservation>,
    guard: Box<dyn NativeMutationGuard>,
}
impl MutationGuard {
    fn current(&self, ctx: &ProjectsContext) -> ProjectsResult<()> {
        if ctx.tenant_id != self.ctx.projects.tenant_id
            || ctx.owner_id != self.ctx.projects.owner_id
        {
            return Err(ProjectsError::new(
                403,
                "agent_mutation_authority_mismatch",
                "caller changed",
            ));
        }
        ctx.authorize_workspace(&self.scope.manifest, "workspace.edit")?;
        let state = self
            .runtime
            .state_unchecked(&self.id)
            .map_err(project_error)?;
        state.assert_policy_known().map_err(project_error)?;
        crate::kernel::assert_mutation_allowed(state.logic_view()).map_err(project_error)?;
        if super::transitions::ended(state.logic_view())
            || state.logic_view()["actor"]["id"] != ctx.owner_id
            || state.logic_view()["workspace"]["id"] != self.run.workspace_id
            || state.logic_view()["workspace"]["rootRef"] != self.run.workspace()["rootRef"]
            || self.run.workspace_id != self.scope.workspace_id
            || self.run.workspace_root != self.scope.workspace_root
        {
            return Err(ProjectsError::new(
                403,
                "agent_mutation_authority_mismatch",
                "workspace changed",
            ));
        }
        self.owner.assert_current().map_err(project_error)?;
        Ok(())
    }
}
impl NativeAgentMutationReservation for MutationGuard {
    fn scope(&self) -> &AgentMutationScope {
        &self.scope
    }
    fn prepare(
        &mut self,
        ctx: &ProjectsContext,
        m: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()> {
        self.current(ctx)?;
        self.guard.prepare(ctx, m)
    }
    fn assert_current(
        &mut self,
        ctx: &ProjectsContext,
        m: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()> {
        self.current(ctx)?;
        self.guard.assert_current(ctx, m)
    }
    fn commit_transition(
        &mut self,
        ctx: &ProjectsContext,
        s: &AgentMutationScope,
        result: &Value,
    ) -> ProjectsResult<()> {
        self.current(ctx)?;
        self.guard.commit_transition(ctx, s, result)
    }
}
impl NativeAgentMutationAuthority for LifecycleRuntime {
    fn admit<'a>(
        &'a self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
    ) -> ProjectsResult<Box<dyn NativeAgentMutationReservation + 'a>> {
        let turn = scope
            .mutation
            .turn_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ProjectsError::new(
                    403,
                    "agent_mutation_authority_mismatch",
                    "run identity required",
                )
            })?;
        let id = {
            let owned = self.runtime.owned.lock().map_err(|_| occupied())?;
            let mut matches = owned
                .keys()
                .filter(|id| crate::workspace::turns::turn_id(id) == turn);
            let id = matches.next().cloned().ok_or_else(|| {
                ProjectsError::new(
                    403,
                    "agent_mutation_authority_mismatch",
                    "live run reservation required",
                )
            })?;
            if matches.next().is_some() {
                return Err(ProjectsError::new(
                    403,
                    "agent_mutation_authority_mismatch",
                    "ambiguous turn identity",
                ));
            }
            id
        };
        if scope.tenant_id != ctx.tenant_id || scope.owner_id != ctx.owner_id {
            return Err(ProjectsError::new(
                403,
                "agent_mutation_authority_mismatch",
                "caller changed",
            ));
        }
        ctx.authorize_workspace(&scope.manifest, "workspace.edit")?;
        let ac = context(ctx);
        let state = self.runtime.state_unchecked(&id).map_err(project_error)?;
        state.assert_policy_known().map_err(project_error)?;
        crate::kernel::assert_mutation_allowed(state.logic_view()).map_err(project_error)?;
        if super::transitions::ended(state.logic_view()) {
            return Err(ProjectsError::new(409, "run_terminal", "run_terminal"));
        }
        let (run, owner) = {
            let owned = self.runtime.owned.lock().map_err(|_| occupied())?;
            let r = owned.get(&id).ok_or_else(|| {
                ProjectsError::new(
                    403,
                    "agent_mutation_authority_mismatch",
                    "live run reservation required",
                )
            })?;
            (r.scope.clone(), r.reservation.clone())
        };
        if run.tenant_id != ctx.tenant_id
            || run.actor_id != ctx.owner_id
            || state.logic_view()["actor"]["id"] != ctx.owner_id
            || state.logic_view()["workspace"]["id"] != run.workspace_id
            || state.logic_view()["workspace"]["rootRef"] != run.workspace()["rootRef"]
        {
            return Err(ProjectsError::new(
                403,
                "agent_mutation_authority_mismatch",
                "run identity changed",
            ));
        }
        if run.workspace_id != scope.workspace_id || run.workspace_root != scope.workspace_root {
            return Err(ProjectsError::new(
                403,
                "agent_mutation_authority_mismatch",
                "workspace changed",
            ));
        }
        owner.assert_current().map_err(project_error)?;
        let guard = self
            .host
            .reserve_mutation(ctx, scope, &run, &owner.binding())?;
        Ok(Box::new(MutationGuard {
            runtime: self.runtime.clone(),
            ctx: ac,
            id,
            scope: scope.clone(),
            run,
            owner,
            guard,
        }))
    }
}
impl RecoveryHost for LifecycleRuntime {
    fn replay_run(&self, ctx: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
        match self.runtime.state(&context(ctx), id) {
            Ok(s) => Ok(Some(s.logic_view().clone())),
            Err(e) if e.code == "run_not_found" => Ok(None),
            Err(e) => Err(project_error(e)),
        }
    }
    fn liveness(&self, ctx: &ProjectsContext, id: Option<&str>) -> ProjectsResult<String> {
        let Some(id) = id else {
            return Ok("unknown".into());
        };
        self.runtime
            .state(&context(ctx), id)
            .map_err(project_error)?;
        let owned_execution = self
            .runtime
            .owned
            .lock()
            .map_err(|_| occupied())?
            .get(id)
            .map(|r| r.executing);
        if owned_execution == Some(true) {
            return Ok("worker_live".into());
        }
        let leases = codevalanche_agent_durable_writer::worker_leases::WorkerLeases::current(
            self.runtime.store.journal_root(),
        )
        .map_err(|e| project_error(e.into()))?;
        let lease = leases
            .liveness(id, &ctx.timestamp()?)
            .map_err(|e| project_error(e.into()))?;
        // Replayed metadata has no process-local reservation. Its absence is
        // unknown physical custody, not proof that a producer is dead. Current
        // owners still pass the host's strict reservation check and errors.
        let physical = if owned_execution.is_some() {
            self.host.liveness(ctx, Some(id))?
        } else {
            "unknown".into()
        };
        Ok(if lease == "live" || physical == "worker_live" {
            "worker_live"
        } else if matches!(lease, "dead" | "missing") && physical == "worker_dead" {
            "worker_dead"
        } else {
            "unknown"
        }
        .into())
    }
    /// ui-1141 (9 Nov 2026): a run whose conversation has a later run (the
    /// person wrote again, or the restart continued it in a new run) is not
    /// offered for recovery. Read from the resident run index, in journal
    /// first-seen order, without any run's history.
    fn has_later_turn(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<bool> {
        // 28 Nov 2026: asked once per interrupted run at start, and each time every run's whole
        // projection was copied to compare two fields. The states are read borrowed now.
        let mut scan = LaterTurn::default();
        self.runtime
            .store
            .for_each_listed_run_state(|view| scan.read(id, view))
            .map_err(project_error)?;
        Ok(scan.later)
    }
    fn changed_files(&self, ctx: &ProjectsContext, root: Option<&str>) -> ProjectsResult<Value> {
        self.host.changed_files(ctx, root)
    }
    fn continue_run(&self, ctx: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
        self.runtime
            .recover(&context(ctx), id, &json!({"decision":"continue"}))
            .map(|s| s.logic_view().clone())
            .map_err(project_error)
    }
    fn stop_inventory(&self, ctx: &ProjectsContext, id: Option<&str>) -> StopInventory {
        self.host.stop_inventory(ctx, id)
    }
    fn stop_run(&self, ctx: &ProjectsContext, id: &str) -> ProjectsResult<RecoveryStopReceipt> {
        self.runtime
            .cancel(&context(ctx), id, "recovery_end")
            .map_err(project_error)?;
        self.host.stop_and_prove_closure(ctx, id)
    }
}

/// One pass over the listed runs, in journal first-seen order: is there a later run of the same
/// conversation as run `id`? A run with no conversation has none.
#[derive(Default)]
struct LaterTurn {
    seen: bool,
    own: Option<String>,
    later: bool,
}
impl LaterTurn {
    fn read(&mut self, id: &str, view: &Value) {
        if self.later {
            return;
        }
        let conversation = view["workspace"]["conversationId"]
            .as_str()
            .or_else(|| view["goal"]["conversationId"].as_str());
        if !self.seen {
            if view["runId"] == id {
                self.seen = true;
                self.own = conversation.map(str::to_owned);
            }
            return;
        }
        self.later = self.own.is_some() && conversation == self.own.as_deref();
    }
}

#[cfg(test)]
mod later_turn_tests {
    use super::LaterTurn;
    use serde_json::{json, Value};

    fn later(id: &str, runs: &[Value]) -> bool {
        let mut scan = LaterTurn::default();
        for run in runs {
            scan.read(id, run);
        }
        scan.later
    }
    fn run(id: &str, conversation: Option<&str>) -> Value {
        json!({"runId": id, "workspace": {"conversationId": conversation}})
    }

    #[test]
    fn a_later_run_of_the_same_conversation_is_found_and_an_earlier_one_is_not() {
        let runs = [run("r1", Some("a")), run("r2", Some("b")), run("r3", Some("a")), run("r4", Some("b"))];
        assert!(later("r1", &runs), "r3 continues conversation a");
        assert!(later("r2", &runs));
        assert!(!later("r3", &runs), "nothing of conversation a after r3");
        assert!(!later("r4", &runs));
        assert!(!later("missing", &runs), "an unknown run has no later turn");
    }

    #[test]
    fn a_run_with_no_conversation_has_no_later_turn_and_the_goal_names_one_too() {
        let runs = [run("r1", None), run("r2", None), json!({"runId": "g1", "goal": {"conversationId": "c"}}), run("r3", Some("c"))];
        assert!(!later("r1", &runs), "two runs without a conversation are not each other's turns");
        assert!(later("g1", &runs), "a goal's conversation counts");
    }
}

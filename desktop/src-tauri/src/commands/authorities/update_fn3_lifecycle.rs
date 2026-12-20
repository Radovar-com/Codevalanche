//! Native deletion/mutation/recovery composition over the same run authorities.
use super::*;
use codevalanche_agent_runtime::{
    runtime::{
        lifecycle::{LifecycleNativeHost, NativeMutationGuard, NativeProjectGuard},
        RunReservation, RunScope,
    },
    workspace::ports::{TurnMutationOwner, TurnRecoveryGuard},
};
use codevalanche_fs_journal::turn::TurnStore;
use codevalanche_projects::{
    files::{AgentMutationScope, MaterializedAgentMutation},
    recovery::{InventoryScope, RecoveryStopReceipt, RunStopOutcome, StopInventory},
    registry::ProjectLifecycleScope,
    ProjectsContext, ProjectsError, ProjectsResult,
};

fn project(error: AgentError) -> ProjectsError {
    ProjectsError {
        status: error.status,
        code: error.code,
        message: error.message,
        details: error.details,
    }
}
fn refused(code: &str) -> ProjectsError {
    project(unavailable(code))
}
/// Whether the window's running-work claims keep a project from being deleted:
/// an unreadable count, or any claim not provably another project's run.
pub(crate) fn activity_claims_occupy_project(snapshot: &Value, foreign: impl Fn(&str) -> bool) -> bool {
    let Some(count) = snapshot["activeTaskCount"].as_u64() else { return true };
    if count == 0 {
        return false;
    }
    let Some(claims) = snapshot["claims"].as_array() else { return true };
    claims.len() as u64 != count
        || !claims.iter().all(|claim| claim["kind"] == "agent_run" && claim["workId"].as_str().is_some_and(&foreign))
}
/// Whether an outstanding backend operation keeps a project from being
/// removed. Maintainer, 5 Dec 2026 (1.1.78.2): "Remove project" on a project with
/// no conversations answered "A conversation in it is still running", because
/// another project's run on the same folder matched by its folder. Projects
/// sharing a folder are independent (ui-1141): an operation that names its
/// project blocks only that project; only one that names none is attributed by
/// its folder.
pub(crate) fn backend_record_occupies_project(
    record_tenant: &str,
    record_workspace: &str,
    record_root: Option<&std::path::Path>,
    tenant: &str,
    workspace: &str,
    protected_roots: &[std::path::PathBuf],
) -> bool {
    if !record_workspace.is_empty() {
        return record_tenant == tenant && record_workspace == workspace;
    }
    record_root.is_some_and(|root| protected_roots.iter().any(|protected| protected == root))
}
fn fs_error(error: codevalanche_fs_journal::error::FsError) -> ProjectsError {
    refused(error.code.as_str())
}
pub trait NativeProjectEffects: Send + Sync {
    /// FN6/FN7's actual preview/watch ownership, required at deletion.
    fn stop_preview_and_watchers(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<()>;
    fn changed_files(&self, ctx: &ProjectsContext, root: Option<&str>) -> ProjectsResult<Value>;
}
pub struct DesktopLifecycleHost {
    host: Arc<DesktopRunHost>,
    effects: Arc<dyn NativeProjectEffects>,
}
impl DesktopLifecycleHost {
    pub fn new(host: Arc<DesktopRunHost>, effects: Arc<dyn NativeProjectEffects>) -> Self {
        Self { host, effects }
    }
}
struct ProjectGuard {
    host: Arc<DesktopRunHost>,
    effects: Arc<dyn NativeProjectEffects>,
    ctx: ProjectsContext,
    scope: ProjectLifecycleScope,
    _gates: Vec<WorkspaceGateGuard>,
}
impl NativeProjectGuard for ProjectGuard {
    fn check_current(&self) -> ProjectsResult<()> {
        let protected_roots = self
            .scope
            .code_roots
            .iter()
            .map(dunce::canonicalize)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| refused("project_delete_running"))?;
        let admitted_roots = self
            .host
            .issued
            .lock()
            .map_err(|_| refused("fn3_reservation_registry_unavailable"))?
            .values()
            .map(|r| {
                (
                    (
                        r.inner.binding.generation.clone(),
                        r.inner.binding.operation_id.clone(),
                    ),
                    r.inner.canonical_root.clone(),
                )
            })
            .collect::<BTreeMap<_, _>>();
        let issued = self
            .host
            .issued
            .lock()
            .map_err(|_| refused("fn3_reservation_registry_unavailable"))?
            .values()
            .map(|r| (r.inner.binding.run_id.clone(), (r.inner.scope.tenant_id.clone(), r.inner.scope.workspace_id.clone())))
            .collect::<BTreeMap<_, _>>();
        let foreign = |run: &str| {
            issued.get(run).is_some_and(|(tenant, workspace)| !(*tenant == self.ctx.tenant_id && *workspace == self.scope.workspace_id))
        };
        let state = self
            .host
            .authority
            .activity
            .lock()
            .map_err(|_| refused("update_activity_unavailable"))?;
        let snapshot = state
            .snapshot
            .as_ref()
            .ok_or_else(|| refused("project_delete_running"))?;
        // 1.1.73.9 (Maintainer's retest, 23 Nov 2026): any work running anywhere
        // (an agent of another project) refused this project's deletion. A
        // claim is set aside only when its run is provably another project's.
        if activity_claims_occupy_project(snapshot, foreign)
            || state.quiescing
            || state.backend.records.values().any(|r| {
                // Released historical entries are not physical ownership. Resolve
                // scope only for outstanding native records, using the canonical
                // identity captured at admission rather than reopening old paths.
                r.phase != super::super::super::update_backend_operations::OperationPhase::Released
                    && backend_record_occupies_project(
                        &r.scope.tenant_id,
                        &r.scope.workspace_id,
                        admitted_roots.get(&(r.generation.clone(), r.operation_id.clone())).map(|root| root.as_path()),
                        &self.ctx.tenant_id,
                        &self.scope.workspace_id,
                        &protected_roots,
                    )
            })
        {
            return Err(refused("project_delete_running"));
        }
        Ok(())
    }
    fn stop_preview_and_watchers(&self) -> ProjectsResult<()> {
        self.effects
            .stop_preview_and_watchers(&self.ctx, &self.scope)
    }
}
struct MutationGuard {
    owner: Box<dyn NativeMutationGuard>,
    _activity: Box<dyn SetupGuard>,
    _workspace: WorkspaceGateGuard,
}
impl NativeMutationGuard for MutationGuard {
    fn prepare(
        &mut self,
        ctx: &ProjectsContext,
        mutation: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()> {
        self.owner.prepare(ctx, mutation)
    }
    fn assert_current(
        &mut self,
        ctx: &ProjectsContext,
        mutation: &MaterializedAgentMutation<'_>,
    ) -> ProjectsResult<()> {
        self.owner.assert_current(ctx, mutation)
    }
    fn commit_transition(
        &mut self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
        result: &Value,
    ) -> ProjectsResult<()> {
        self.owner.commit_transition(ctx, scope, result)
    }
}
impl DesktopLifecycleHost {
    fn reservation(
        &self,
        ctx: &ProjectsContext,
        run_id: &str,
    ) -> ProjectsResult<Arc<DesktopRunReservation>> {
        self.host
            .issued
            .lock()
            .map_err(|_| refused("fn3_reservation_registry_unavailable"))?
            .values()
            .find(|r| {
                r.inner.binding.run_id == run_id
                    && r.inner.scope.tenant_id == ctx.tenant_id
                    && r.inner.scope.user_id == ctx.owner_id
            })
            .cloned()
            .ok_or_else(|| refused("fn3_reservation_not_owned"))
    }
    fn stop_and_close(&self, reservation: &DesktopRunReservation) -> ProjectsResult<()> {
        let writers = reservation
            .inner
            .writers
            .lock()
            .map_err(|_| refused("fn3_writer_registry_unavailable"))?
            .clone();
        for writer in writers {
            self.stop_and_close(&writer)?;
        }
        if reservation.inner.closure_confirmed.load(Ordering::Acquire) {
            reservation.prove_closed().map_err(project)?;
            return Ok(());
        }
        reservation.revoke().map_err(project)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let identity = *reservation
                .inner
                .process
                .lock()
                .map_err(|_| refused("fn3_process_unavailable"))?;
            let settled = if let Some(identity) = identity {
                let b = &reservation.inner.binding;
                let state = reservation
                    .inner
                    .authority
                    .activity
                    .lock()
                    .map_err(|_| refused("update_activity_unavailable"))?;
                state
                    .backend
                    .native_process_for_io(&NativeIoRequest {
                        generation: b.generation.clone(),
                        operation_id: b.operation_id.clone(),
                        permit_nonce: reservation.inner.nonce.clone(),
                        process_identity: identity,
                        sequence: 0,
                        command: NativeIoCommand::Poll { wait_ms: 0 },
                        lane: NativeIoLane::Output,
                    })
                    .map(|p| p.physical_settled())
                    .unwrap_or(false)
            } else {
                true
            };
            if settled {
                reservation.prove_closed().map_err(project)?;
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(refused("fn3_native_closure_unconfirmed"));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
impl LifecycleNativeHost for DesktopLifecycleHost {
    fn reserve_project(
        &self,
        ctx: &ProjectsContext,
        scope: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn NativeProjectGuard>> {
        if ctx.authorization.is_none() {
            return Err(refused("backend_admission_durable_context_required"));
        }
        let mut roots = scope.code_roots.clone();
        roots.sort();
        roots.dedup();
        let gates = roots
            .iter()
            .map(|r| {
                NativeWorkspaceGate::shared()
                    .exclusive_for_project(r, &scope.workspace_id)
                    .map_err(project)
            })
            .collect::<ProjectsResult<Vec<_>>>()?;
        let guard = ProjectGuard {
            host: self.host.clone(),
            effects: self.effects.clone(),
            ctx: ctx.clone(),
            scope: scope.clone(),
            _gates: gates,
        };
        guard.check_current()?;
        Ok(Box::new(guard))
    }
    fn reserve_mutation(
        &self,
        ctx: &ProjectsContext,
        scope: &AgentMutationScope,
        run: &RunScope,
        binding: &Value,
    ) -> ProjectsResult<Box<dyn NativeMutationGuard>> {
        let reservation = self.host.issued(binding).map_err(project)?;
        if scope.tenant_id != ctx.tenant_id
            || scope.owner_id != ctx.owner_id
            || scope.workspace_id != run.workspace_id
            || !same_root(&scope.workspace_root, &run.workspace_root).map_err(project)?
            || !same_root(&reservation.inner.root, &run.workspace_root).map_err(project)?
            || reservation.inner.scope.user_id != ctx.owner_id
            || reservation.inner.scope.tenant_id != ctx.tenant_id
            || reservation.inner.scope.conversation_id != run.conversation_id
        {
            return Err(refused("agent_mutation_authority_mismatch"));
        }
        let workspace = NativeWorkspaceGate::shared()
            .admission_for(&run.workspace_root, &run.workspace_id)
            .map_err(project)?;
        let owner = reservation.inner.grant.reserve_mutation(ctx, scope)?;
        let activity = reservation
            .activity_guard(false)
            .map_err(|e| refused(&e.to_string()))?;
        Ok(Box::new(MutationGuard {
            owner,
            _activity: activity,
            _workspace: workspace,
        }))
    }
    fn liveness(&self, ctx: &ProjectsContext, run_id: Option<&str>) -> ProjectsResult<String> {
        let Some(id) = run_id else {
            return Ok("unknown".into());
        };
        let reservation = self.reservation(ctx, id)?;
        Ok(if reservation.producer_live() {
            "worker_live"
        } else if reservation.inner.closure_confirmed.load(Ordering::Acquire) {
            "worker_dead"
        } else {
            "unknown"
        }
        .into())
    }
    fn changed_files(&self, ctx: &ProjectsContext, root: Option<&str>) -> ProjectsResult<Value> {
        self.effects.changed_files(ctx, root)
    }
    fn stop_inventory(&self, ctx: &ProjectsContext, run_id: Option<&str>) -> StopInventory {
        let captured = run_id
            .and_then(|id| self.reservation(ctx, id).ok())
            .and_then(|r| r.physical_writer().ok())
            .is_some_and(|r| r.inner.captured_process.load(Ordering::Acquire));
        StopInventory {
            scope: captured.then_some(InventoryScope::WorkerAndDescendants),
            unavailable_reason: (!captured).then(|| "fn3_custody_not_observed".into()),
        }
    }
    fn stop_and_prove_closure(
        &self,
        ctx: &ProjectsContext,
        run_id: &str,
    ) -> ProjectsResult<RecoveryStopReceipt> {
        let reservation = self.reservation(ctx, run_id)?;
        self.stop_and_close(&reservation)?;
        reservation.close_turn().map_err(project)?;
        Ok(RecoveryStopReceipt {
            outcome: RunStopOutcome::Stopped {
                escalated_to_kill: true,
            },
            inventory: StopInventory {
                scope: Some(InventoryScope::WorkerAndDescendants),
                unavailable_reason: None,
            },
        })
    }
}
struct RecoveryGuard {
    _workspace: WorkspaceGateGuard,
}
impl TurnRecoveryGuard for RecoveryGuard {
    fn owner_is_dead(&self, pid: u32) -> ProjectsResult<bool> {
        codevalanche_projects::recovery::process_alive(pid)
            .map(|alive| !alive)
            .ok_or_else(|| refused("turn_custody_owner_unknown"))
    }
}
impl TurnMutationOwner for DesktopLifecycleHost {
    fn reserve_recovery<'a>(
        &'a self,
        ctx: &ProjectsContext,
        manifest: &Value,
    ) -> ProjectsResult<Box<dyn TurnRecoveryGuard + 'a>> {
        ctx.authorize_workspace(manifest, "workspace.view")?;
        let root = ctx.root(manifest)?;
        let gate = NativeWorkspaceGate::shared()
            .admission(&root)
            .map_err(project)?;
        Ok(Box::new(RecoveryGuard { _workspace: gate }))
    }
    fn prepare_mutation(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
        store: &TurnStore,
        turn_id: &str,
    ) -> ProjectsResult<()> {
        ctx.authorize_workspace(manifest, "workspace.edit")?;
        let root = ctx.root(manifest)?;
        let _gate = NativeWorkspaceGate::shared()
            .exclusive(&root)
            .map_err(project)?;
        let turn = store
            .list()
            .map_err(fs_error)?
            .into_iter()
            .find(|t| t.id == turn_id)
            .ok_or_else(|| refused("turn_missing"))?;
        // This turn's own run, if it is still here, stops before the files change.
        let candidates = self
            .host
            .issued
            .lock()
            .map_err(|_| refused("fn3_reservation_registry_unavailable"))?
            .values()
            .filter(|r| r.inner.turn_id == turn_id)
            .cloned()
            .collect::<Vec<_>>();
        for reservation in candidates {
            if !same_root(&reservation.inner.root, &root).map_err(project)? {
                return Err(refused("turn_writer_scope_mismatch"));
            }
            self.stop_and_close(&reservation)?;
        }
        if turn.status == codevalanche_fs_journal::turn::TurnStatus::Active {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|_| refused("clock_invalid"))?
                .as_millis() as i64;
            store.finish(turn_id, now).map_err(fs_error)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod activity_claims_tests {
    use super::{activity_claims_occupy_project, backend_record_occupies_project};
    use serde_json::json;
    use std::path::PathBuf;

    /// Maintainer, 5 Dec 2026 (1.1.78.2): two projects on one folder, one of them
    /// running. Removing the other one was refused as "still running".
    #[test]
    fn another_projects_operation_on_the_same_folder_does_not_occupy_this_one() {
        let folder = PathBuf::from(r"D:\Projects\Sample Travel - West");
        let roots = vec![folder.clone()];
        assert!(!backend_record_occupies_project("t", "ws_banking", Some(&folder), "t", "ws_mobile", &roots),
            "the running project's operation does not block the other project on its folder");
        assert!(backend_record_occupies_project("t", "ws_mobile", Some(&folder), "t", "ws_mobile", &roots), "its own operation blocks");
        assert!(backend_record_occupies_project("t", "ws_mobile", None, "t", "ws_mobile", &roots), "its own, whatever the folder");
        assert!(!backend_record_occupies_project("other", "ws_mobile", Some(&folder), "t", "ws_mobile", &roots), "another tenant's is not this project's");
        assert!(backend_record_occupies_project("t", "", Some(&folder), "t", "ws_mobile", &roots), "one that names no project is attributed by its folder");
        assert!(!backend_record_occupies_project("t", "", Some(&PathBuf::from(r"D:\Other")), "t", "ws_mobile", &roots));
    }

    /// 1.1.73.9 (Maintainer's retest, 23 Nov 2026): an agent working in another
    /// project refused this project's deletion. Only provably foreign runs
    /// are set aside; anything else still refuses.
    #[test]
    fn only_claims_of_other_projects_runs_are_set_aside() {
        let other = |run: &str| run == "run_other";
        assert!(!activity_claims_occupy_project(&json!({"activeTaskCount":0,"claims":[]}), other));
        let foreign = json!({"activeTaskCount":1,"claims":[{"kind":"agent_run","workId":"run_other"}]});
        assert!(!activity_claims_occupy_project(&foreign, other), "another project's agent does not block");
        let own = json!({"activeTaskCount":1,"claims":[{"kind":"agent_run","workId":"run_mine"}]});
        assert!(activity_claims_occupy_project(&own, other), "this project's (or an unknown) run blocks");
        let automation = json!({"activeTaskCount":1,"claims":[{"kind":"automation_run","workId":"run_other"}]});
        assert!(activity_claims_occupy_project(&automation, other), "other kinds are not attributed");
        let uncounted = json!({"activeTaskCount":2,"claims":[{"kind":"agent_run","workId":"run_other"}]});
        assert!(activity_claims_occupy_project(&uncounted, other), "a count the claims do not explain blocks");
        assert!(activity_claims_occupy_project(&json!({}), other), "an unreadable snapshot blocks");
    }
}

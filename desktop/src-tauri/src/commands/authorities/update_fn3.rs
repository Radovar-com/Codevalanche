//! FN3 in-process composition over the existing desktop process authority.
use super::super::{
    agent_turn_custody::{CustodyBinding, CustodyRef, CustodyStore},
    backend_owned_process::{
        NativeCancelRequest, NativeIoCommand, NativeIoLane, NativeIoRequest, NativeSpawnRequest,
    },
};
use super::{
    agent_turn_custody_control::{PrepareRequest, ProveRequest},
    UpdateAuthorityImpl,
};
use crate::native_composition::missions::{self, WorkerExecutionFolder};
use base64::Engine;
use codevalanche_agent_process::{HelperRunner, ProbeError, ProbeOutput, SetupGuard};
use codevalanche_agent_runtime::{actors::ActorAuthority, runtime::RunScope, AgentError, AgentResult};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

#[path = "update_fn3_host.rs"]
mod host;
pub use host::*;
#[path = "update_fn3_evidence.rs"]
mod evidence;
pub use evidence::*;
#[path = "update_fn3_gate.rs"]
mod gate;
pub use gate::*;
#[path = "update_fn3_lifecycle.rs"]
mod lifecycle;
pub use lifecycle::*;
#[path = "update_fn3_turn_limit.rs"]
mod turn_limit;

/// n10 H3.4: why `run_id`'s turn has no snapshot (no Undo), if it has none.
pub fn turn_snapshot_missing(run_id: &str) -> Option<&'static str> {
    turn_limit::no_undo_reason(run_id)
}
/// The last event of `run_id` told the person that the first copies go on.
pub fn first_copies_told(run_id: &str) {
    turn_limit::TooLargeRoots::shared().told(run_id);
}
/// A project's first copies are made, or cannot be: its next turn has its Undo if they fit.
/// Without `room` on the disk they are gone, and each turn says again that it has no Undo.
pub fn first_copies_settled(root: &std::path::Path, user_data: &std::path::Path, room: bool) {
    let store = user_data.join(turn_limit::TOO_LARGE_FILE);
    turn_limit::TooLargeRoots::shared().copies_settled(root, &store, room, |folder| turn_limit::snapshot_fits(folder, user_data));
}
#[path = "update_fn3_spawn_diagnostic.rs"]
mod spawn_diagnostic;
#[path = "update_fn3_crash_capture.rs"]
mod crash_capture;

fn unavailable(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
fn same_root(left: &std::path::Path, right: &std::path::Path) -> AgentResult<bool> {
    Ok(dunce::canonicalize(left)? == dunce::canonicalize(right)?)
}
/// Two optional worker folders are the same place (see `WorkerExecutionFolder::same_place`).
pub(super) fn same_execution_place(
    a: Option<&missions::WorkerExecutionFolder>,
    b: Option<&missions::WorkerExecutionFolder>,
) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => a.same_place(b),
        _ => false,
    }
}
fn project_folder_identity(root: &Path) -> AgentResult<Value> {
    codevalanche_projects::registry::capture_folder_identity(root)
        .ok_or_else(missions::checkout_unavailable)
}
fn checked(value: Value) -> AgentResult<Value> {
    if value["ok"] == true {
        Ok(value)
    } else {
        Err(unavailable(
            value["error"]
                .as_str()
                .unwrap_or("fn3_native_authority_unknown"),
        ))
    }
}

/// FN1's canonical policy/grant reservation. The supplied guard must serialize
/// with that owner's revocation and mutation commits. No HTTP data can mint it.
pub trait NativeRunGrant: Send + Sync {
    /// Foreground capabilities must use the issued run identity. The provisional
    /// request ID is replaced when a direct Studio turn is admitted.
    fn on_reserved(&self, _request: &codevalanche_agent_runtime::runtime::AdmissionRequest, _run_id: &str) {}
    fn initial_policy(&self) -> AgentResult<Value>;
    /// Recheck identity/session/policy even while this owner's setup or mutation
    /// reservation is held; it must not recursively acquire its own grant lock.
    fn assert_current(&self) -> AgentResult<()>;
    /// Passive timeouts only. Unknown grant types still require assert_current.
    fn idle_revocation(&self) -> Option<AgentResult<()>> { None }
    fn reserve_setup(&self) -> AgentResult<Box<dyn SetupGuard>>;
    fn authorize_effect(&self, capability: &str, input: &Value) -> AgentResult<()>;
    /// Withdraw foreground mutation rights, preserving existing background identity.
    fn stop(&self, answered_at_stop: bool) -> AgentResult<()>;
    fn revoke(&self) -> AgentResult<()>;
    fn reserve_mutation(
        &self,
        ctx: &codevalanche_projects::ProjectsContext,
        scope: &codevalanche_projects::files::AgentMutationScope,
    ) -> codevalanche_projects::ProjectsResult<
        Box<dyn codevalanche_agent_runtime::runtime::lifecycle::NativeMutationGuard>,
    >;
}

#[derive(Clone)]
pub struct DesktopRunReservation {
    inner: Arc<Reservation>,
}
struct Reservation {
    authority: Arc<UpdateAuthorityImpl>,
    binding: CustodyBinding,
    nonce: String,
    root: PathBuf,
    canonical_root: PathBuf,
    project_root_identity: Value,
    // The project snapshot root before a worker's first checkout is assigned.
    snapshot_root: PathBuf,
    execution_folder: OnceLock<Option<WorkerExecutionFolder>>,
    turn_id: String,
    custody: Mutex<Option<CustodyRef>>,
    process: Mutex<Option<uuid::Uuid>>,
    grant: Arc<dyn NativeRunGrant>,
    phase_sequence: Mutex<u64>,
    public_binding: Value,
    scope: super::super::update_backend_operations::OperationScope,
    journal_log_id: String,
    evidence: Arc<dyn NativeRunEvidence>,
    foreground_stopped: AtomicBool,
    settlement: Mutex<Option<super::super::update_backend_operations::ContainedSettlementRequest>>,
    activity_held: AtomicUsize,
    captured_process: AtomicBool,
    closure_confirmed: AtomicBool,
    // The last start was refused before any process existed and this run owns
    // no other process: nothing is open (`RunReservation::never_started`).
    never_started: AtomicBool,
    writers: Mutex<Vec<Arc<DesktopRunReservation>>>,
    // L3b: no turn was recorded (the folder is too large to snapshot, or the
    // writer this run adopted had none). The run has no undo; its custody is
    // still proved closed (`turn_limit.rs`).
    turnless: AtomicBool,
    // A Missions wake in the coordinator conversation: it starts turnless so
    // it never holds the folder's single turn slot, and the owner's prompt
    // that adopts its kept-alive writer begins a turn of its own (keeps Undo).
    wake: bool,
}

impl Reservation {
    fn execution_folder(&self) -> Option<&WorkerExecutionFolder> {
        self.execution_folder.get().and_then(Option::as_ref)
    }

    fn snapshot_root(&self) -> &Path {
        crash_capture::snapshot_root(
            &self.snapshot_root,
            self.execution_folder().map(|folder| folder.checkout.as_path()),
        )
    }

    fn validate_project_root(&self) -> AgentResult<()> {
        if project_folder_identity(&self.root)? != self.project_root_identity {
            return Err(missions::checkout_unavailable());
        }
        Ok(())
    }

    fn current_execution_folder(&self) -> AgentResult<Option<WorkerExecutionFolder>> {
        self.validate_project_root()?;
        missions::recorded_execution_folder(&RunScope {
            tenant_id: self.scope.tenant_id.clone(),
            actor_id: self.scope.user_id.clone(),
            workspace_id: self.scope.workspace_id.clone(),
            workspace_root: self.root.clone(),
            conversation_id: self.scope.conversation_id.clone(),
        })
    }

    fn checked_cwd<'a>(
        &'a self,
        folder: Option<&'a WorkerExecutionFolder>,
        cwd: &Path,
    ) -> AgentResult<&'a Path> {
        let expected = folder.map_or(self.canonical_root.as_path(), |worker| worker.cwd.as_path());
        if !cwd.is_absolute()
            || dunce::canonicalize(cwd).ok().as_deref() != Some(expected)
            || (folder.is_some() && codevalanche_projects::fs::assert_physical_directory(cwd).is_err())
        {
            return Err(missions::checkout_unavailable());
        }
        Ok(expected)
    }

    fn bind_tool_folder(&self, input: &Value) -> AgentResult<()> {
        let current = self.current_execution_folder()?;
        let requested = input["workspaceRoot"].as_str().filter(|path| !path.is_empty())
            .map(Path::new).unwrap_or(&self.root);
        self.checked_cwd(current.as_ref(), requested)?;
        // First use can create the checkout during tool admission, after the
        // run was reserved. Seal that assignment before model acquisition.
        if self.execution_folder.get_or_init(|| current.clone()) != &current {
            return Err(missions::checkout_unavailable());
        }
        Ok(())
    }

    // A new process must start on the branch sealed before model acquisition.
    // A retained process can switch branches within its own worktree.
    fn checked_launch_cwd(&self, cwd: &Path) -> AgentResult<&Path> {
        let bound = self.execution_folder();
        if self.current_execution_folder()?.as_ref() != bound {
            return Err(missions::checkout_unavailable());
        }
        self.checked_cwd(bound, cwd)
    }

    fn validate_execution_folder(&self) -> AgentResult<()> {
        if !same_execution_place(self.current_execution_folder()?.as_ref(), self.execution_folder()) {
            return Err(missions::checkout_unavailable());
        }
        Ok(())
    }
}

/// The worker owns borrowed mutex guards. Dropping the capability releases it
/// synchronously; no self-referential guard or unsafe lifetime extension.
struct OwnedSetupGuard {
    release: Option<mpsc::Sender<()>>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        turn_limit::TurnlessWriters::shared().leave(self as *const Self as usize);
    }
}
impl Drop for OwnedSetupGuard {
    fn drop(&mut self) {
        self.release.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
/// Below the 6 s a kept CLI has to take its next turn (`runtime::retained`).
const ENDED_TURN_CLOSES: std::time::Duration = std::time::Duration::from_secs(3);
impl DesktopRunReservation {
    fn physical_writer(self: &Arc<Self>) -> AgentResult<Arc<Self>> {
        if self
            .inner
            .process
            .lock()
            .map_err(|_| unavailable("fn3_process_unavailable"))?
            .is_some()
        {
            return Ok(self.clone());
        }
        let writer = self
            .inner
            .writers
            .lock()
            .map_err(|_| unavailable("fn3_writer_registry_unavailable"))?
            .last()
            .cloned()
            .ok_or_else(|| unavailable("fn3_retained_process_missing"))?;
        writer.physical_writer()
    }
    fn live(&self) -> bool {
        // Every certificate is held by a worker owning THIS binding's activity
        // mutex through the caller's commit/setup reservation. This avoids
        // recursively locking it from RuntimeLifecycle's current check.
        if self.inner.activity_held.load(Ordering::Acquire) > 0 {
            return true;
        }
        let b = &self.inner.binding;
        self.inner.authority.validate_backend_execution(
            &b.generation,
            &b.operation_id,
            &self.inner.nonce,
            &b.run_id,
            &b.request_sha256,
        )
    }
    fn check_producer(&self) -> AgentResult<()> {
        if self.producer_live() {
            Ok(())
        } else {
            Err(unavailable("backend_execution_permit_not_live"))
        }
    }
    fn producer_live(&self) -> bool {
        if self.live() {
            return true;
        }
        // Adopted turns keep their original process binding. Their own empty
        // operation can settle while the original parked writer remains owned.
        let Ok(inherited) = self.inner.writers.lock().map(|writers| writers.clone()) else {
            return false;
        };
        if inherited.iter().any(|writer| writer.producer_live()) {
            return true;
        }
        let Ok(process) = self.inner.process.lock() else {
            return false;
        };
        let Some(identity) = *process else {
            return false;
        };
        let Ok(state) = self.inner.authority.activity.lock() else {
            return false;
        };
        let b = &self.inner.binding;
        state
            .backend
            .records
            .get(&(b.generation.clone(), b.operation_id.clone()))
            .is_some_and(|r| {
                r.phase == super::super::update_backend_operations::OperationPhase::Parked
            })
            && state
                .backend
                .native_process_for_io(&NativeIoRequest {
                    generation: b.generation.clone(),
                    operation_id: b.operation_id.clone(),
                    permit_nonce: self.inner.nonce.clone(),
                    process_identity: identity,
                    sequence: 0,
                    command: NativeIoCommand::Poll { wait_ms: 0 },
                    lane: NativeIoLane::Output,
                })
                .is_ok_and(|p| !p.is_empty())
    }
    /// Records whether the start just refused left nothing open: no process of
    /// this run's own, no adopted writer, none held or pending in its operation.
    fn note_never_started(&self) {
        let owns = self.inner.process.lock().map_or(true, |process| process.is_some())
            || self.inner.writers.lock().map_or(true, |writers| !writers.is_empty());
        let b = &self.inner.binding;
        let empty = !owns
            && self.inner.authority.activity.lock().is_ok_and(|state| {
                state.backend.holds_no_native_process(&b.generation, &b.operation_id)
            });
        self.inner.never_started.store(empty, Ordering::Release);
    }
    fn spawn_refusal(&self, phase: spawn_diagnostic::Phase, code: &str) {
        crate::logging::warn("native_spawn.refused", Some(spawn_diagnostic::details(
            &self.inner.binding.run_id, phase, code,
        )));
    }
    fn setup_guard(&self) -> io::Result<Box<dyn SetupGuard>> {
        self.activity_guard(true).map_err(|error| {
            let code = error.get_ref().and_then(|error| error.downcast_ref::<AgentError>())
                .map(|error| error.code.as_str()).unwrap_or("setup_guard_refused");
            self.spawn_refusal(spawn_diagnostic::Phase::Setup, code);
            error
        })
    }
    fn activity_guard(&self, with_policy: bool) -> io::Result<Box<dyn SetupGuard>> {
        self.inner
            .grant
            .assert_current()
            .map_err(io::Error::other)?;
        self.ensure_executing().map_err(io::Error::other)?;
        let reservation = self.clone();
        let (ready, received) = mpsc::sync_channel(1);
        let (release, wait) = mpsc::channel();
        let worker = std::thread::Builder::new()
            .name("fn3-setup-reservation".into())
            .spawn(move || {
                let result = (|| -> AgentResult<_> {
                    let grant = if with_policy {
                        Some(reservation.inner.grant.reserve_setup()?)
                    } else {
                        None
                    };
                    reservation.inner.grant.assert_current()?;
                    let state = reservation
                        .inner
                        .authority
                        .activity
                        .lock()
                        .map_err(|_| unavailable("update_activity_unavailable"))?;
                    let b = &reservation.inner.binding;
                    if state.quiescing
                        || reservation.inner.foreground_stopped.load(Ordering::Acquire)
                        || !state.backend.execution_is_live(
                            &b.generation,
                            &b.operation_id,
                            &reservation.inner.nonce,
                            &b.run_id,
                            &b.request_sha256,
                        )
                    {
                        return Err(unavailable("backend_execution_permit_not_live"));
                    }
                    Ok((grant, state))
                })();
                match result {
                    Ok(_held) => {
                        struct Certificate<'a>(&'a AtomicUsize);
                        impl Drop for Certificate<'_> {
                            fn drop(&mut self) {
                                self.0.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                        reservation
                            .inner
                            .activity_held
                            .fetch_add(1, Ordering::AcqRel);
                        let _certificate = Certificate(&reservation.inner.activity_held);
                        if ready.send(Ok(())).is_ok() {
                            let _ = wait.recv();
                        }
                    }
                    Err(error) => {
                        let _ = ready.send(Err(error));
                    }
                }
            })?;
        let guard = OwnedSetupGuard {
            release: Some(release),
            worker: Some(worker),
        };
        match received.recv() {
            Ok(Ok(())) => Ok(Box::new(guard)),
            Ok(Err(error)) => Err(io::Error::other(error)),
            Err(_) => Err(io::Error::other("fn3_setup_guard_unavailable")),
        }
    }
    fn prepare_custody(&self) -> AgentResult<CustodyRef> {
        let mut slot = self
            .inner
            .custody
            .lock()
            .map_err(|_| unavailable("fn3_custody_unavailable"))?;
        if let Some(custody) = slot.as_ref() {
            return Ok(custody.clone());
        }
        let b = &self.inner.binding;
        let reply = checked(self.inner.authority.prepare_turn_custody(&PrepareRequest {
            generation: b.generation.clone(),
            operation_id: b.operation_id.clone(),
            permit_nonce: self.inner.nonce.clone(),
            run_id: b.run_id.clone(),
            request_sha256: b.request_sha256.clone(),
            workspace_root: self.inner.root.clone(),
            turn_id: self.inner.turn_id.clone(),
            owner_pid: std::process::id(),
        }))?;
        let reference: CustodyRef = serde_json::from_value(reply["custody"].clone())
            .map_err(|_| unavailable("fn3_custody_invalid"))?;
        *slot = Some(reference.clone());
        Ok(reference)
    }
    fn prove_closed(&self) -> AgentResult<Value> {
        let reference = self
            .inner
            .custody
            .lock()
            .map_err(|_| unavailable("fn3_custody_unavailable"))?
            .clone()
            .ok_or_else(|| unavailable("fn3_custody_missing"))?;
        checked(self.inner.authority.prove_turn_custody(&ProveRequest {
            workspace_root: self.inner.root.clone(),
            turn_id: reference.turn_id,
            binding: self.inner.binding.clone(),
            seal_current: true,
            permit_nonce: Some(self.inner.nonce.clone()),
        }))
    }
    fn begin_snapshot(&self) -> AgentResult<()> {
        self.begin_snapshot_with(|| self.begin_turn())
    }
    fn begin_snapshot_with(&self, begin: impl FnOnce() -> AgentResult<()>) -> AgentResult<()> {
        let run_id = &self.inner.binding.run_id;
        self.let_ended_turn_close();
        let _gate = NativeWorkspaceGate::shared().admission_for(&self.inner.root, &self.inner.scope.workspace_id)?;
        codevalanche_agent_runtime::runtime::turn_start_trace::run_step(run_id, "folder_gate_entered");
        let new_capture = self.start_write_safety_baseline();
        if let Err(error) = self.begin_interval_with_limit("begin", begin) {
            if new_capture {
                crate::native_composition::agents_owners_write_safety::discard_failed_launch(run_id);
            }
            return Err(error);
        }
        self.begin_zone_alone_if_turnless();
        codevalanche_agent_runtime::runtime::turn_start_trace::run_step(
            run_id,
            if self.inner.turnless.load(Ordering::Acquire) { "undo_snapshot_skipped" } else { "undo_snapshot_taken" },
        );
        Ok(())
    }
    fn start_write_safety_baseline(&self) -> bool {
        let run_id = &self.inner.binding.run_id;
        crate::native_composition::agents_owners_write_safety::capture_for_run(run_id, self.inner.snapshot_root())
    }
    /// 23 Dec 2026: an agent's answer is in the journal some 30 ms before its turn in this folder
    /// closes, and Missions starts the next run (the coordinator's wake, the agent that waited)
    /// in between: outside Git the agent then lost its Undo though nobody wrote beside it. A run
    /// Missions starts lets such a turn close first. A turn still working is never waited for.
    /// Before the workspace gate and any write of this run.
    fn let_ended_turn_close(&self) {
        let inner = &self.inner;
        if !inner.wake && !inner.binding.run_id.starts_with(crate::native_composition::missions::MISSIONS_RUN) {
            return;
        }
        let Ok(turns) = codevalanche_fs_journal::turn::TurnStore::open(inner.snapshot_root(), &inner.authority.config.user_data_path) else { return };
        let until = std::time::Instant::now() + ENDED_TURN_CLOSES;
        while std::time::Instant::now() < until && !inner.foreground_stopped.load(Ordering::Acquire) {
            let closing = turns.list().is_ok_and(|all| all.iter().any(|turn| {
                turn.status == codevalanche_fs_journal::turn::TurnStatus::Active
                    && turn.owner_pid == std::process::id()
                    && inner.evidence.turn_ended(&turn.id)
            }));
            if !closing {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }
    /// Both a fresh spawn and an adopted retained writer open an interval
    /// under the caller's workspace gate and existing custody authority.
    fn begin_interval_with_limit(&self, phase: &str, begin: impl FnOnce() -> AgentResult<()>) -> AgentResult<()> {
        if !self.inner.turnless.load(Ordering::Acquire) {
            let store = self.inner.authority.config.user_data_path.join(turn_limit::TOO_LARGE_FILE);
            let snapshot = turn_limit::begin_unless_too_large(
                turn_limit::TooLargeRoots::shared(),
                self.inner.snapshot_root(),
                std::time::SystemTime::now(),
                Some(&store),
                begin,
            )?;
            if snapshot == turn_limit::Snapshot::Unavailable {
                self.inner.turnless.store(true, Ordering::Release);
                turn_limit::trace_unavailable(&self.inner.binding.run_id, phase);
                // n10 H3.4: the agent's card says "no Undo for this turn".
                // A folder marked too large is skipped; one another turn
                // holds is not marked.
                let user_data = self.inner.authority.config.user_data_path.clone();
                let (roots, root) = (turn_limit::TooLargeRoots::shared(), self.inner.snapshot_root());
                let reason = roots.late_reason(&self.inner.binding.run_id, root, &store, || turn_limit::copies_begun(root, &user_data));
                if matches!(reason, turn_limit::COPIES_BEGUN | turn_limit::COPIES_GOING_ON) {
                    // Beside no agent: once they are made, the folder is measured (`first_copies_settled`).
                    codevalanche_agent_runtime::workspace::turns::copy_ahead(
                        root, &user_data, crate::native_composition::agents_owners_turns::turns_owner());
                } else {
                    roots.recheck_when_due(root, std::time::SystemTime::now(), &store,
                        move |folder| codevalanche_agent_runtime::workspace::turns::room_on_disk(&user_data)
                            && turn_limit::snapshot_fits(folder, &user_data));
                }
                turn_limit::note_no_undo(&self.inner.binding.run_id, reason);
            } else if turn_limit::TurnlessWriters::shared().any(self.inner.snapshot_root()) {
                // A run without a turn still writes here: this turn gets no undo.
                self.share_folder_turn();
            }
        }
        if self.inner.turnless.load(Ordering::Acquire) {
            self.write_without_turn();
        }
        Ok(())
    }
    /// From here until its turn settles or ends, this run writes in the folder
    /// without a turn of its own (`TurnlessWriters`).
    fn write_without_turn(&self) {
        let run_id = &self.inner.binding.run_id;
        if turn_limit::no_undo_reason(run_id).is_none() {
            turn_limit::note_no_undo(run_id, turn_limit::NOT_BEGUN);
        }
        turn_limit::TurnlessWriters::shared()
            .enter(self.inner.snapshot_root(), Arc::as_ptr(&self.inner) as usize);
        self.share_folder_turn();
    }
    /// Best effort: a folder whose turns cannot be opened has no undo to protect.
    fn share_folder_turn(&self) {
        let shared = codevalanche_fs_journal::turn::TurnStore::open(
            self.inner.snapshot_root(),
            &self.inner.authority.config.user_data_path,
        )
        .and_then(|turns| turns.share_active(now_ms().unwrap_or_default()));
        if let Err(error) = shared {
            crate::logging::info("native_spawn.turn_share_failed", Some(spawn_diagnostic::details(
                &self.inner.binding.run_id, spawn_diagnostic::Phase::Snapshot, error.code.as_str(),
            )));
        }
    }
    /// n11696 (re-grade on 1.1.69.5): an agent with a zone in a folder too
    /// large to snapshot (the Creator folder) still gets Undo for its zone.
    /// Only the zone is walked; any failure leaves the run without Undo, as
    /// before. Never on a run without a zone.
    fn begin_zone_alone_if_turnless(&self) {
        if !self.inner.turnless.load(Ordering::Acquire) {
            return;
        }
        let zone = crate::native_composition::missions_zones::zone_for(&self.inner.binding.run_id);
        if turn_limit::zone_alone_after(turn_limit::Snapshot::Unavailable, !zone.is_empty(), || self.begin_turn_watching(false))
            == turn_limit::Snapshot::Taken
        {
            self.inner.turnless.store(false, Ordering::Release);
            turn_limit::forget_no_undo(&self.inner.binding.run_id);
            codevalanche_agent_runtime::runtime::turn_start_trace::run_step(&self.inner.binding.run_id, "undo_zone_snapshot_taken");
        }
    }
    fn begin_turn(&self) -> AgentResult<()> {
        self.begin_turn_watching(true)
    }
    fn begin_turn_watching(&self, watch_outside: bool) -> AgentResult<()> {
        let turns = codevalanche_fs_journal::turn::TurnStore::open(
            self.inner.snapshot_root(),
            &self.inner.authority.config.user_data_path,
        )
        .map_err(|e| unavailable(e.code.as_str()))?;
        let reconciled = std::cell::Cell::new(false);
        crash_capture::begin_after_closed_crash(
            &turns, &self.inner.turn_id, now_ms()?, std::process::id(),
            &crate::native_composition::missions_zones::zone_for(&self.inner.binding.run_id),
            watch_outside,
            |prior| {
                self.prove_closed_dead_snapshot(prior)?;
                reconciled.set(true);
                Ok(crate::native_composition::agents::composed_journal().and_then(|journal| {
                    codevalanche_agent_runtime::workspace::turns::last_sign_ms(&journal, &prior.id).ok().flatten()
                }))
            },
        )?;
        if reconciled.get() {
            crate::logging::info("native_spawn.crash_capture_reconciled", Some(spawn_diagnostic::details(
                &self.inner.binding.run_id, spawn_diagnostic::Phase::Snapshot, "closed_capture_preserved",
            )));
        }
        Ok(())
    }
    fn prove_closed_dead_snapshot(&self, turn: &codevalanche_fs_journal::turn::TurnRecord) -> AgentResult<()> {
        let custody = CustodyStore::open(&self.inner.authority.config.user_data_path, &self.inner.root)
            .map_err(|code| unavailable(&code))?;
        let records = custody.for_logical_turn(&turn.id, turn.owner_pid).map_err(|code| unavailable(&code))?;
        for record in records {
            if record.owner.is_current().map_err(|code| unavailable(&code))? {
                return Err(unavailable("lock_busy"));
            }
            let reply = checked(self.inner.authority.prove_turn_custody(&ProveRequest {
                workspace_root: self.inner.root.clone(), turn_id: record.turn_id.clone(),
                binding: record.binding.clone(), seal_current: false, permit_nonce: None,
            }))?;
            if reply["ownerDead"] != true || reply["ownerPid"] != turn.owner_pid {
                return Err(unavailable("turn_custody_owner_mismatch"));
            }
            // This re-read verifies every exact attempt/ticket and the durable
            // sealed proof, including a job transferred to a newer live owner.
            let proof = custody.closed_proof(&record.turn_id, &record.binding).map_err(|code| unavailable(&code))?;
            if reply["proof"] != serde_json::to_value(proof).map_err(|_| unavailable("recovery_impossible"))? {
                return Err(unavailable("recovery_impossible"));
            }
        }
        Ok(())
    }
    /// A verified terminal foreground interval can be captured while its Job
    /// keeps background services. This is not a physical-closure certificate.
    fn checkpoint_retained_turn(&self) -> AgentResult<()> {
        if self.inner.turnless.load(Ordering::Acquire) {
            // No snapshot to seal. The turns beside its kept CLI keep their
            // undo again once nothing it left running can write
            // (`keeps_process`). The run that adopts the CLI is marked on its own.
            return Ok(());
        }
        let _workspace = NativeWorkspaceGate::shared().admission_for(&self.inner.root, &self.inner.scope.workspace_id)?;
        // Sealing a verified interval needs the current identity, even after
        // Stop has withdrawn the right to set up a new foreground process.
        self.inner.grant.assert_current()?;
        let turns = codevalanche_fs_journal::turn::TurnStore::open(
            self.inner.snapshot_root(), &self.inner.authority.config.user_data_path,
        ).map_err(|e| unavailable(e.code.as_str()))?;
        let turn = turns.list().map_err(|e| unavailable(e.code.as_str()))?
            .into_iter().find(|turn| turn.id == self.inner.turn_id)
            .ok_or_else(|| unavailable("turn_missing"))?;
        if turn.status == codevalanche_fs_journal::turn::TurnStatus::Active {
            if turn.owner_pid != std::process::id() { return Err(unavailable("fn3_turn_owner_mismatch")); }
            turns.finish(&self.inner.turn_id, now_ms()?).map_err(|e| unavailable(e.code.as_str()))?;
        }
        Ok(())
    }
    /// Called by the native artifact owner before terminal settlement readback.
    /// Every writer is proved stopped before the snapshot closes, so the
    /// after-files are final.
    /// A turnless run (`turn_limit.rs`) answers Null once its writers are proved stopped.
    pub fn close_turn(&self) -> AgentResult<Value> {
        let writers = self
            .inner
            .writers
            .lock()
            .map_err(|_| unavailable("fn3_writer_registry_unavailable"))?
            .clone();
        for writer in writers {
            writer.prove_closed()?;
        }
        let prepared = self
            .inner
            .custody
            .lock()
            .map_err(|_| unavailable("fn3_custody_unavailable"))?
            .is_some();
        if prepared {
            self.prove_closed()?;
        }
        if self.inner.turnless.load(Ordering::Acquire) {
            // No snapshot to finish. Null is "closed, no turn".
            return Ok(Value::Null);
        }
        let _gate = NativeWorkspaceGate::shared().admission_for(&self.inner.root, &self.inner.scope.workspace_id)?;
        let turns = codevalanche_fs_journal::turn::TurnStore::open(
            self.inner.snapshot_root(),
            &self.inner.authority.config.user_data_path,
        )
        .map_err(|e| unavailable(e.code.as_str()))?;
        let turn = turns
            .list()
            .map_err(|e| unavailable(e.code.as_str()))?
            .into_iter()
            .find(|t| t.id == self.inner.turn_id)
            .ok_or_else(|| unavailable("turn_missing"))?;
        if turn.status == codevalanche_fs_journal::turn::TurnStatus::Complete {
            return serde_json::to_value(&turn).map_err(|_| unavailable("turn_invalid"));
        }
        let now = now_ms()?;
        let turn = turns
            .finish(&self.inner.turn_id, now)
            .map_err(|e| unavailable(e.code.as_str()))?;
        serde_json::to_value(turn).map_err(|_| unavailable("turn_invalid"))
    }
    fn cancel(&self, operation: bool) -> AgentResult<()> {
        let b = &self.inner.binding;
        let process = *self
            .inner
            .process
            .lock()
            .map_err(|_| unavailable("fn3_process_unavailable"))?;
        checked(
            self.inner
                .authority
                .cancel_backend_process(&NativeCancelRequest {
                    generation: b.generation.clone(),
                    target_generation: b.generation.clone(),
                    operation_id: b.operation_id.clone(),
                    permit_nonce: self.inner.nonce.clone(),
                    process_identity: process,
                    cancel_operation: operation,
                }),
        )?;
        Ok(())
    }
    fn request(&self, command: &Command) -> Result<NativeSpawnRequest, ProbeError> {
        self.inner
            .grant
            .assert_current()
            .map_err(|error| {
                self.spawn_refusal(spawn_diagnostic::Phase::Grant, &error.code);
                ProbeError::Containment
            })?;
        self.ensure_executing().map_err(|error| {
            self.spawn_refusal(spawn_diagnostic::Phase::Permit, &error.code);
            ProbeError::Containment
        })?;
        if self.inner.foreground_stopped.load(Ordering::Acquire) {
            self.spawn_refusal(spawn_diagnostic::Phase::Permit, "fn3_foreground_stopped");
            return Err(ProbeError::Cancelled);
        }
        let text = |s: &std::ffi::OsStr| s.to_str().map(str::to_owned).ok_or_else(|| {
            self.spawn_refusal(spawn_diagnostic::Phase::Scope, "invalid_path");
            ProbeError::Spawn
        });
        let b = &self.inner.binding;
        let cwd = command.get_current_dir().ok_or_else(|| {
            self.spawn_refusal(spawn_diagnostic::Phase::Scope, "invalid_path");
            ProbeError::Spawn
        })?;
        let execution_cwd = self.inner.checked_launch_cwd(cwd)
            .map_err(|error| {
                self.spawn_refusal(spawn_diagnostic::Phase::Scope, &error.code);
                ProbeError::Containment
            })?;
        let in_checkout = execution_cwd != self.inner.canonical_root;
        let env = spawn_environment(command).map_err(|error| {
            self.spawn_refusal(spawn_diagnostic::Phase::Scope, "invalid_path");
            error
        })?;
        // n10 H3.1: the PC-only steps of a start, in the same trace.
        codevalanche_agent_runtime::runtime::turn_start_trace::run_step(&b.run_id, "spawn_scope_checked");
        // AgentProcess constructs the scoped command with env_clear. This adapter
        // intentionally passes exactly its explicit environment, never host vars.
        let reference = self
            .prepare_custody()
            .map_err(|error| {
                self.spawn_refusal(spawn_diagnostic::Phase::Custody, &error.code);
                ProbeError::Containment
            })?;
        codevalanche_agent_runtime::runtime::turn_start_trace::run_step(&b.run_id, "custody_prepared");
        self.begin_snapshot().map_err(|error| {
            self.spawn_refusal(spawn_diagnostic::Phase::Snapshot, &error.code);
            ProbeError::Containment
        })?;
        Ok(NativeSpawnRequest {
            generation: b.generation.clone(),
            operation_id: b.operation_id.clone(),
            permit_nonce: self.inner.nonce.clone(),
            run_id: b.run_id.clone(),
            request_sha256: b.request_sha256.clone(),
            agent_turn_custody: Some(reference),
            agent_turn_owner_pid: Some(std::process::id()),
            attempt_id: uuid::Uuid::new_v4(),
            executable: text(command.get_program())?,
            args: command.get_args().map(text).collect::<Result<_, _>>()?,
            cwd: text(execution_cwd.as_os_str())?,
            custody_root: if in_checkout { Some(text(self.inner.root.as_os_str())?) } else { None },
            env,
        })
    }
    /// Whether the attempt the custody store armed is the process the
    /// authority answered with (same attempt, same per-creation identity).
    fn captured(&self, request: &NativeSpawnRequest, reply: &Value) -> bool {
        let Some(pid) = reply["pid"].as_u64().and_then(|p| u32::try_from(p).ok()) else {
            return false;
        };
        let Ok(identity) = serde_json::from_value::<uuid::Uuid>(reply["processIdentity"].clone())
        else {
            return false;
        };
        let Ok(reference) = serde_json::from_value::<CustodyRef>(reply["agentTurnCustody"].clone())
        else {
            return false;
        };
        if request.agent_turn_custody.as_ref() != Some(&reference) {
            return false;
        }
        CustodyStore::open(
            &self.inner.authority.config.user_data_path,
            &self.inner.root,
        )
        .and_then(|s| s.read(&reference.turn_id))
        .is_ok_and(|r| {
            r.binding == reference.binding
                && r.ticket == reference.ticket
                && r.attempts.iter().any(|a| {
                    a.attempt_id == request.attempt_id
                        && a.process_identity == identity
                        && armed_pid_matches(a.pid, pid)
                        && a.phase == "armed"
                })
        })
    }
}
impl ActorAuthority for DesktopRunReservation {
    fn before_setup(&self) -> io::Result<Box<dyn SetupGuard>> {
        self.setup_guard()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.inner.grant.assert_current()?;
        self.check_producer()
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        Some(self.inner.grant.idle_revocation()?.and_then(|_| self.check_producer()))
    }
}
impl HelperRunner for DesktopRunReservation {
    fn run(
        &self,
        command: &mut Command,
        timeout: Duration,
        max_output: usize,
        cancel: &AtomicBool,
        started: mpsc::SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        self.inner.never_started.store(false, Ordering::Release);
        let request = match self.request(command) {
            Ok(r) => r,
            Err(e) => {
                self.note_never_started();
                let _ = started.send(Err(e));
                return Err(e);
            }
        };
        self.run_request(request, timeout, max_output, cancel, started)
    }
}
/// The environment the spawn request carries: the command's explicit
/// variables, minus Windows' hidden per-drive records. A process started from
/// Explorer inherits `=::` (and `=C:` after a shell), Rust lists them like any
/// other variable, and the process authority refuses a name holding `=`: no
/// agent could start in an app opened from the Start menu. Node never listed
/// them. A child gets its own from the OS, so nothing is lost by leaving them out.
pub(crate) fn spawn_environment(command: &Command) -> Result<BTreeMap<String, String>, ProbeError> {
    let text = |s: &std::ffi::OsStr| s.to_str().map(str::to_owned).ok_or(ProbeError::Spawn);
    command
        .get_envs()
        .filter(|(name, _)| !crate::bootstrap::is_hidden_drive_record(name))
        .map(|(k, v)| Ok((text(k)?, text(v.ok_or(ProbeError::Spawn)?)?)))
        .collect()
}
/// The armed attempt's pid against the spawn reply's. On Windows the shell
/// arms the attempt with the contained child it created, which is the pid it
/// answers. On POSIX the authority answers with the turn guardian's pid and the
/// guardian arms the attempt with the official CLI it starts beneath it, so
/// the two always differ; there the per-creation process identity (checked
/// with it) is what binds the attempt to this spawn.
fn armed_pid_matches(armed: u32, answered: u32) -> bool {
    cfg!(not(windows)) || armed == answered
}
fn now_ms() -> AgentResult<i64> {
    i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| unavailable("clock_invalid"))?
            .as_millis(),
    )
    .map_err(|_| unavailable("clock_invalid"))
}
#[path = "update_fn3_request.rs"]
mod update_fn3_request;

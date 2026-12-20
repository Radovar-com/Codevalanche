//! One physical completion owner shared by foreground intervals of a retained CLI.
use super::transitions::{busy_with, fail};
use super::*;
use crate::actors::claude::ClaudeReuseKey;
use crate::actors::codex::CodexReuseKey;
use crate::actors::{ActorCompletion, ActorHandle, ActorResources, ControlCommand, ControlReply};
use crate::kernel::RunStatus;
use crate::ports::{LaunchMaterial, ModelChoice};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Condvar, Mutex},
    time::Duration,
};

/// Claude Code on `creator-local` receives per-round `X-Codevalanche-Round-*`
/// headers via `ANTHROPIC_CUSTOM_HEADERS` (frozen at process spawn time), and
/// parked turns release that `RoundLease`. Follow-up turns therefore start a
/// fresh `--resume` process with the new round's headers rather than reusing a
/// parked child whose env carries a revoked lease token.
fn claude_local_round_requires_fresh_process(
    is_claude_reuse: bool,
    choice: &ModelChoice,
) -> bool {
    is_claude_reuse && choice.driver_id == crate::provider_routes::engine::DRIVER_ID
}

#[derive(Clone)]
struct Closed {
    confirmed: bool,
    answered: bool,
    failure: Option<String>,
}
impl Closed {
    fn completion(&self) -> ActorCompletion {
        ActorCompletion {
            closure_confirmed: self.confirmed,
            answered_at_stop: self.answered,
            failure: self.failure.clone(),
        }
    }
}
#[derive(PartialEq, Eq)]
struct LaunchIdentity {
    program: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    environment: BTreeMap<String, String>,
}
impl From<LaunchMaterial> for LaunchIdentity {
    fn from(m: LaunchMaterial) -> Self {
        Self {
            program: m.executable,
            args: m.args,
            cwd: m.cwd,
            environment: m.environment,
        }
    }
}
// Both keys may contain private launch configuration; never derive Debug/Serialize.
#[derive(PartialEq, Eq)]
enum ReuseKey {
    Claude(ClaudeReuseKey),
    Codex(CodexReuseKey),
    /// n10 NATIV / B2-stop4: an ACP CLI held after its turn takes the next one.
    Acp(crate::actors::acp::AcpReuseKey),
    /// B2-stop4: a held Pi, Muse, ZCode, OpenCode or ACP-connection CLI.
    Held(Vec<String>),
}
/// Maximum idle retained CLI processes kept warm across inactive conversations
/// (ADEMark A10: prevents 20 threads from holding 15+ live CLI processes / 2.4 GB RAM
/// while keeping active turns and background-task actors untouched).
const MAX_RETAINED_IDLE_ACTORS: usize = 4;

// No Debug/Serialize: launch identity can contain private credential material.
pub(super) struct PhysicalActor {
    pub handle: ActorHandle,
    current: Mutex<String>,
    closed: Mutex<Option<Closed>>,
    changed: Condvar,
    adoption: Mutex<()>,
    key: Option<ReuseKey>,
    choice: ModelChoice,
    credential_generation: String,
    launch: Option<LaunchIdentity>,
    tasks: Mutex<Vec<Value>>,
    last_used_at: Mutex<std::time::Instant>,
}
/// RV2 G3: the one way to act on a run's actor on that run's behalf. A kept
/// actor gives its handle only while the run holds it, bound to that holding;
/// an actor that is not kept belongs to its run alone.
pub(super) fn held_handle(
    actor: Option<&ActorHandle>,
    physical: Option<&Arc<PhysicalActor>>,
    id: &str,
) -> Option<ActorHandle> {
    let actor = actor?;
    match physical {
        Some(physical) => physical.bound_handle(id),
        None => Some(actor.clone()),
    }
}
/// S37-05 (RV2 N1 on S37-04): run `id` keeps its actor now: kept, and,
/// when the actor is shared, held by `id`. The one test `retained` and
/// `dropped` both read, so a read during a hand-over never sees a kept
/// actor in one and not the other.
pub(super) fn kept_by(actor: Option<&ActorHandle>, physical: Option<&Arc<PhysicalActor>>, id: &str) -> bool {
    actor.is_some_and(|a| a.is_retained()) && physical.is_none_or(|p| p.owns(id))
}
impl PhysicalActor {
    pub fn owns(&self, id: &str) -> bool {
        self.current.lock().is_ok_and(|owner| owner.as_str() == id)
    }
    /// S4-A02: the actor's handle for `id`, only while `id` holds it, bound
    /// to that holding: if the actor is handed over afterwards, a Stop or a
    /// retirement through it does nothing.
    pub fn bound_handle(&self, id: &str) -> Option<ActorHandle> {
        let owner = self.current.lock().ok()?;
        (owner.as_str() == id).then(|| self.handle.bound_now())
    }
    /// The actor goes to run `id` (adoption), as one step with the hand-over
    /// of its handle's generation.
    fn hand_to(&self, id: &str) -> AgentResult<()> {
        let mut owner = self.current.lock().map_err(|_| fail("run_owner_poisoned"))?;
        *owner = id.into();
        if let Ok(mut used) = self.last_used_at.lock() {
            *used = std::time::Instant::now();
        }
        self.handle.hand_over();
        Ok(())
    }
    fn last_used(&self) -> std::time::Instant {
        self.last_used_at.lock().map(|t| *t).unwrap_or_else(|_| std::time::Instant::now())
    }
    fn has_background_tasks(&self) -> bool {
        self.tasks.lock().is_ok_and(|t| !t.is_empty())
    }
    fn is_closed(&self) -> bool {
        self.closed.lock().is_ok_and(|c| c.is_some()) || self.handle.cli_ended()
    }
    pub fn current_run(&self) -> AgentResult<String> {
        Ok(self
            .current
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .clone())
    }
    pub fn poll(&self, wait: Duration) -> AgentResult<Option<ActorCompletion>> {
        let guard = self.closed.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let guard = if guard.is_none() {
            self.changed
                .wait_timeout(guard, wait)
                .map_err(|_| fail("run_owner_poisoned"))?
                .0
        } else {
            guard
        };
        Ok(guard.as_ref().map(Closed::completion))
    }
    pub fn note_tasks(&self, tasks: &Value) -> AgentResult<()> {
        let values = tasks
            .as_array()
            .ok_or_else(|| fail("claude_background_tasks_invalid"))?;
        *self.tasks.lock().map_err(|_| fail("run_owner_poisoned"))? = values.clone();
        Ok(())
    }
}
/// The actor failed at its process spawn. The process layer settles the
/// contained helper (it joins the supervising runner) before it reports a
/// failed spawn, so no session process of that turn can be alive.
fn never_spawned(done: &ActorCompletion) -> bool {
    matches!(done.failure.as_deref(), Some("claude_spawn_failed"))
}
/// Pure selection helper for `evict_excess_retained_idle_actors`: returns bound
/// handles for the oldest live idle retained actors exceeding `max_idle`.
fn select_evictable_idle_actors<'a>(
    runs: impl IntoIterator<Item = (&'a str, &'a RunScope, bool, Option<&'a Arc<PhysicalActor>>)>,
    keep_scope: Option<&RunScope>,
    max_idle: usize,
) -> Vec<ActorHandle> {
    let mut idle: Vec<(std::time::Instant, ActorHandle)> = runs
        .into_iter()
        .filter_map(|(run_id, scope, executing, physical)| {
            if executing || Some(scope) == keep_scope {
                return None;
            }
            let physical = physical?;
            if physical.is_closed()
                || !physical.owns(run_id)
                || !physical.handle.is_retained()
                || physical.has_background_tasks()
                || physical.handle.turn_processes_left().is_some_and(|left| left > 0)
                || (physical.handle.stop_requested() && physical.handle.turn_processes_left().is_none())
            {
                return None;
            }
            let bound = physical.bound_handle(run_id)?;
            Some((physical.last_used(), bound))
        })
        .collect();
    if idle.len() <= max_idle {
        return Vec::new();
    }
    idle.sort_by_key(|(used, _)| *used);
    let to_evict = idle.len() - max_idle;
    idle.into_iter().take(to_evict).map(|(_, handle)| handle).collect()
}

/// A retained handoff can finish without ever starting another process.
/// Only a fresh launch carries resources out of the selection pass.
pub(super) enum ActorStart {
    Stopped,
    Reused(Arc<PhysicalActor>),
    Fresh(Box<(ActorResources, NativeActorPlan, FreshIdentity)>),
}

pub(super) struct FreshIdentity {
    key: Option<ReuseKey>,
    choice: ModelChoice,
    generation: String,
    launch: Option<LaunchIdentity>,
}

impl NativeRuntime {
    /// Retires the oldest live idle retained CLI actors (zero active turns, zero
    /// background tasks, outside `keep_scope`) once more than `max_idle` are held.
    fn evict_excess_retained_idle_actors(&self, keep_scope: Option<&RunScope>, max_idle: usize) {
        let handles = match self.owned.lock() {
            Ok(runs) => select_evictable_idle_actors(
                runs.iter()
                    .map(|(run_id, run)| (run_id.as_str(), &run.scope, run.executing, run.physical.as_ref())),
                keep_scope,
                max_idle,
            ),
            Err(_) => return,
        };
        for handle in handles {
            handle.retire();
        }
    }

    /// Parallel starts can all find zero idle sessions. Recount when a turn
    /// actually parks, even if no future request will trigger another launch.
    pub(super) fn trim_parked_actors(&self) {
        self.evict_excess_retained_idle_actors(None, MAX_RETAINED_IDLE_ACTORS);
    }

    /// Called under the host admission lock, held through registration.
    pub(super) fn prepare_actor(
        self: &Arc<Self>,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        reservation: Arc<dyn RunReservation>,
        resources: ActorResources,
        plan: NativeActorPlan,
    ) -> AgentResult<ActorStart> {
        let key = match &plan {
            NativeActorPlan::Claude(c) => Some(ReuseKey::Claude(c.reuse_key())),
            NativeActorPlan::Codex(c) => Some(ReuseKey::Codex(c.reuse_key())),
            NativeActorPlan::Acp(c) => Some(ReuseKey::Acp(c.reuse_key())),
            NativeActorPlan::Pi(c) => Some(ReuseKey::Held(c.reuse_key())),
            NativeActorPlan::Muse(c) => Some(ReuseKey::Held(c.reuse_key())),
            NativeActorPlan::OpenCode(c) => Some(ReuseKey::Held(c.reuse_key())),
            NativeActorPlan::AcpConnection(c) => Some(ReuseKey::Held(c.reuse_key())),
            // A ZCode run offered the peer tools has its own tools server; it
            // starts its own CLI, as before.
            NativeActorPlan::ZCode(c) if c.mcp.is_none() => Some(ReuseKey::Held(c.reuse_key())),
            _ => None,
        };
        // B2-stop4: a turn that names a session to load goes only into the CLI holding it.
        let acp_session = match &plan {
            NativeActorPlan::Acp(c) => c.resumed_session().map(str::to_owned),
            NativeActorPlan::Pi(c) => c.resumed_session().map(str::to_owned),
            NativeActorPlan::Muse(c) => c.resumed_session().map(str::to_owned),
            NativeActorPlan::OpenCode(c) => c.resumed_session().map(str::to_owned),
            NativeActorPlan::ZCode(c) => c.resumed_session().map(str::to_owned),
            NativeActorPlan::AcpConnection(c) => c.resumed_session().map(str::to_owned),
            _ => None,
        };
        let codex_thread = match &plan {
            NativeActorPlan::Codex(c) => c.resumed_thread().map(str::to_owned),
            _ => None,
        };
        let choice = resources.model.facts().choice.clone();
        let generation = resources.model.facts().credential_generation.clone();
        // An ACP CLI's launch is its helper and arguments (in its key) under
        // the model's credential generation, compared below.
        let launch = if matches!(key, Some(ReuseKey::Claude(_) | ReuseKey::Codex(_))) {
            Some(LaunchIdentity::from(resources.model.launch_material(&[])?))
        } else {
            None
        };
        let harness = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get(id)
            .and_then(|run| run.harness.clone());
        if let Some(assignment) = harness {
            return self.adopt_harness_turn(ctx, id, reservation, resources, plan, assignment, choice).map(ActorStart::Reused);
        }
        let candidates = {
            let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            runs.iter()
                .filter_map(|(old, run)| {
                    let physical = run.physical.as_ref()?;
                    (old != id && run.scope == *scope && physical.owns(old)).then(|| {
                        (
                            old.clone(),
                            physical.clone(),
                            run.reservation.clone(),
                            run.executing,
                        )
                    })
                })
                .collect::<Vec<_>>()
        };
        let mut pending_launch = Some((resources, plan));
        let mut stopped_handoff_closed = false;
        for (previous, physical, previous_reservation, executing) in candidates {
            let _adoption = physical
                .adoption
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?;
            if !physical.owns(&previous) {
                continue;
            }
            let mut already_closed = false;
            while !physical.handle.is_retained() {
                if let Some(done) = physical.poll(Duration::from_millis(10))? {
                    // A turn whose CLI never started left no session process
                    // behind: the next turn of the conversation starts fresh
                    // (a failed first turn used to block "Repeat" and every
                    // later message of that conversation).
                    if !done.closure_confirmed && !never_spawned(&done) && !previous_reservation.never_started() {
                        return Err(fail("claude_cli_released_session_process_alive"));
                    }
                    already_closed = true;
                    break;
                }
                if executing {
                    return Err(busy_with(&previous));
                }
                reservation.assert_current()?;
            }
            if already_closed {
                continue;
            }
            let same_codex_thread = match (&codex_thread, physical.handle.native_identity()) {
                (Some(wanted), Some(crate::actors::NativeIdentity::Codex { thread_id, .. })) => wanted == &thread_id,
                _ => false,
            };
            let same_choice = if matches!(&key, Some(ReuseKey::Codex(_))) {
                same_codex_thread
                    && physical.choice.connection_id == choice.connection_id
                    && physical.choice.driver_id == choice.driver_id
                    && physical.choice.harness_id == choice.harness_id
            } else {
                physical.choice == choice
            };
            let same_acp_session = match (&acp_session, physical.handle.native_identity()) {
                (None, _) => true,
                (Some(wanted), Some(crate::actors::NativeIdentity::Acp { session_id })) => wanted == &session_id,
                _ => false,
            };
            // P13: a held CLI that ended after a failed check keeps only its Job.
            let compatible = key.is_some()
                && !claude_local_round_requires_fresh_process(matches!(key, Some(ReuseKey::Claude(_))), &choice)
                && !physical.handle.cli_ended()
                && same_acp_session
                && physical.key == key
                && same_choice
                && physical.credential_generation == generation
                && physical.launch == launch;
            // COR-R2: the app-server kept for this thread exited (crashed or
            // was killed); no writer of the thread is left, only its Job. The
            // turn starts a fresh CLI below that resumes the same thread.
            if same_codex_thread && physical.handle.cli_ended() {
                super::turn_start_trace::run_step(id, "retained_process_dead");
                super::run_trace::trace(id, "retained_process_dead", serde_json::json!({"previousRun": previous, "next": "fresh_launch"}));
                continue;
            }
            // A retained app-server already owns this exact thread. Starting
            // another writer or taking a fresh/fork fallback cannot fix a
            // configuration mismatch and would race its original Job.
            if same_codex_thread && !compatible {
                return Err(fail("codex_retained_session_binding_mismatch"));
            }
            if compatible {
                let authority = self.services.host.retained_handoff(
                    ctx,
                    previous_reservation.as_ref(),
                    reservation.as_ref(),
                )?;
                physical.hand_to(id)?;
                {
                    let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
                    let run = runs.get_mut(id).ok_or_else(|| fail("run_owner_missing"))?;
                    run.actor = Some(physical.handle.clone());
                    run.physical = Some(physical.clone());
                    run.choice = Some(choice.clone());
                }
                let submitted = physical.handle.submit_after_checks(|| {
                    let (resources, plan) = pending_launch.take().ok_or("actor_handed_over")?;
                    let (command, refusal) = match plan {
                        NativeActorPlan::Claude(config) => (ControlCommand::ClaudeHandoff(Box::new(crate::actors::claude::ClaudeHandoff {
                            resources,
                            authority,
                            initial_input: config.initial_input,
                            collector_options: config.collector_options,
                            accepts_effort: config.accepts_effort,
                            mcp: config.mcp,
                            parked: config.parked,
                        })), "claude_cli_adoption_refused"),
                        NativeActorPlan::Codex(config) => (ControlCommand::CodexHandoff(Box::new(crate::actors::codex::CodexHandoff {
                            resources,
                            authority,
                            config,
                        })), "codex_cli_adoption_refused"),
                        NativeActorPlan::Acp(config) => (ControlCommand::TurnHandoff(Box::new(crate::actors::TurnHandoff {
                            resources,
                            authority,
                            prompt: config.prompt,
                            mcp: None,
                        })), "acp_cli_adoption_refused"),
                        NativeActorPlan::Pi(config) => (ControlCommand::TurnHandoff(Box::new(crate::actors::TurnHandoff {
                            resources,
                            authority,
                            prompt: serde_json::json!({"prompt": config.prompt, "runId": config.run_id}),
                            mcp: None,
                        })), "pi_cli_adoption_refused"),
                        NativeActorPlan::Muse(config) => (ControlCommand::TurnHandoff(Box::new(crate::actors::TurnHandoff {
                            resources,
                            authority,
                            prompt: serde_json::json!({"prompt": config.prompt, "runId": config.run_id}),
                            mcp: None,
                        })), "muse_cli_adoption_refused"),
                        NativeActorPlan::OpenCode(config) => (ControlCommand::TurnHandoff(Box::new(crate::actors::TurnHandoff {
                            resources,
                            authority,
                            prompt: serde_json::json!({"prompt": config.prompt, "runId": config.run_id}),
                            mcp: None,
                        })), "opencode_cli_adoption_refused"),
                        NativeActorPlan::ZCode(config) => (ControlCommand::TurnHandoff(Box::new(crate::actors::TurnHandoff {
                            resources,
                            authority,
                            prompt: serde_json::json!({"prompt": config.prompt, "runId": config.run_id}),
                            mcp: None,
                        })), "zcode_cli_adoption_refused"),
                        NativeActorPlan::AcpConnection(config) => (ControlCommand::TurnHandoff(Box::new(crate::actors::TurnHandoff {
                            resources,
                            authority,
                            prompt: serde_json::json!({"prompt": config.prompt, "runId": config.run_id}),
                            mcp: config.mcp,
                        })), "acp_cli_adoption_refused"),
                        _ => return Err("actor_closed"),
                    };
                    Ok((command, refusal))
                });
                let (receive, refused) = match submitted {
                    Ok(receive) => receive,
                    Err(error) => {
                        // RV1 r5 H1: back to the previous run is a hand-over too,
                        // so a handle bound for this run meanwhile stops nothing.
                        physical.hand_to(&previous)?;
                        if let Some(run) = self
                            .owned
                            .lock()
                            .map_err(|_| fail("run_owner_poisoned"))?
                            .get_mut(id)
                        {
                            run.actor = None;
                            run.physical = None;
                        }
                        if error == "actor_stopping"
                            && pending_launch.is_some()
                            && self.stop_facts(ctx, &previous)?.confirmed_seq.is_some()
                        {
                            // Nothing went into the old mailbox. Keep the
                            // same Send claim, and try another actor only
                            // after the old producer proved its closure.
                            let closed = physical.poll(Duration::from_secs(2))?;
                            if self.new_turn_cancelled_during_handoff(scope, id)? {
                                return Ok(ActorStart::Stopped);
                            }
                            if closed.is_some_and(|done| done.closure_confirmed) {
                                stopped_handoff_closed = true;
                                continue;
                            }
                        }
                        return Err(fail(error));
                    }
                };
                match receive.recv_timeout(Duration::from_secs(6)) {
                    Ok(ControlReply::Refused(_)) | Ok(ControlReply::NextTurn) => {
                        physical.hand_to(&previous)?;
                        if let Some(run) = self
                            .owned
                            .lock()
                            .map_err(|_| fail("run_owner_poisoned"))?
                            .get_mut(id)
                        {
                            run.actor = None;
                            run.physical = None;
                        }
                        return Err(fail(refused));
                    }
                    // A lost control ACK cannot start a second process: the same
                    // physical owner and new sink retain the uncertain handoff.
                    _ => {
                        // n10 H3.1: the kept CLI has the turn (no new process).
                        super::turn_start_trace::handed_to_kept_process(id);
                        return Ok(ActorStart::Reused(physical.clone()));
                    }
                }
            }
            // A distinct native thread or incompatible launch can need a new
            // harness; it does not revoke this conversation's services. A live
            // Codex owner of the exact requested thread was refused above.
            // The previous physical owner remains in `owned` until explicit
            // Stop, workspace close, credential revocation or host shutdown.
        }
        if stopped_handoff_closed && self.new_turn_cancelled_during_handoff(scope, id)? {
            return Ok(ActorStart::Stopped);
        }
        let (resources, plan) = pending_launch.ok_or_else(|| fail("actor_handed_over"))?;
        self.evict_excess_retained_idle_actors(Some(scope), MAX_RETAINED_IDLE_ACTORS.saturating_sub(1));
        let identity = FreshIdentity { key, choice, generation, launch };
        Ok(ActorStart::Fresh(Box::new((resources, plan, identity))))
    }

    pub(super) fn register_actor(
        &self,
        id: &str,
        identity: FreshIdentity,
        running: crate::actors::RunningActor,
    ) -> AgentResult<Arc<PhysicalActor>> {
        let FreshIdentity { key, choice, generation, launch } = identity;
        let physical = Arc::new(PhysicalActor {
            handle: running.handle,
            current: Mutex::new(id.into()),
            closed: Mutex::new(None),
            changed: Condvar::new(),
            adoption: Mutex::new(()),
            key,
            choice: choice.clone(),
            credential_generation: generation,
            launch,
            tasks: Mutex::new(Vec::new()),
            last_used_at: Mutex::new(std::time::Instant::now()),
        });
        {
            let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let run = runs.get_mut(id).ok_or_else(|| fail("run_owner_missing"))?;
            *physical
                .tasks
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))? = run.retained_tasks.clone();
            run.actor = Some(physical.handle.clone());
            run.physical = Some(physical.clone());
            run.choice = Some(choice);
        }
        let closure_owner = physical.clone();
        std::thread::spawn(move || {
            let done = running.completion.recv().unwrap_or(ActorCompletion {
                closure_confirmed: false,
                answered_at_stop: false,
                failure: Some("actor_completion_lost".into()),
            });
            let mut closed = closure_owner
                .closed
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            *closed = Some(Closed {
                confirmed: done.closure_confirmed,
                answered: done.answered_at_stop,
                failure: done.failure,
            });
            closure_owner.changed.notify_all();
        });
        Ok(physical)
    }

    fn new_turn_cancelled_during_handoff(&self, scope: &RunScope, id: &str) -> AgentResult<bool> {
        let transition = self.transition_for_scope(scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let state = self.state_unchecked(id)?;
        let state = state.logic_view();
        Ok(RunStatus::read(state) == Some(RunStatus::Cancelled) || state["cancelRequested"] == true)
    }
    /// A run opened for a turn the parked CLI started by itself adopts that
    /// child, writes nothing (the turn is already running) and never starts a
    /// second process: a child that is gone fails the run (Node
    /// `claude_cli_harness_turn_gone`).
    #[allow(clippy::too_many_arguments)]
    fn adopt_harness_turn(
        &self,
        ctx: &AgentContext,
        id: &str,
        reservation: Arc<dyn RunReservation>,
        resources: ActorResources,
        plan: NativeActorPlan,
        assignment: super::harness_turns::HarnessAssignment,
        choice: ModelChoice,
    ) -> AgentResult<Arc<PhysicalActor>> {
        let gone = || fail("claude_cli_harness_turn_gone");
        let NativeActorPlan::Claude(config) = plan else {
            return Err(gone());
        };
        let physical = assignment.physical;
        let previous = assignment.previous;
        let _adoption = physical
            .adoption
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?;
        if !physical.owns(&previous)
            || physical.poll(Duration::ZERO)?.is_some()
            || !physical.handle.is_retained()
        {
            return Err(gone());
        }
        let previous_reservation = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get(&previous)
            .map(|run| run.reservation.clone())
            .ok_or_else(gone)?;
        let authority =
            self.services
                .host
                .retained_handoff(ctx, previous_reservation.as_ref(), reservation.as_ref())?;
        // RV2 G1: the run that takes the parked CLI's own turn holds the
        // actor from a new generation, so an older run's Stop cannot reach it.
        physical.hand_to(id)?;
        {
            let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let run = runs.get_mut(id).ok_or_else(|| fail("run_owner_missing"))?;
            run.actor = Some(physical.handle.clone());
            run.physical = Some(physical.clone());
            run.choice = Some(choice);
        }
        let command = ControlCommand::ClaudeHandoff(Box::new(crate::actors::claude::ClaudeHandoff {
            resources,
            authority,
            initial_input: Value::Null,
            collector_options: config.collector_options,
            accepts_effort: config.accepts_effort,
            mcp: config.mcp,
            parked: config.parked,
        }));
        let accepted = match physical.handle.submit(command) {
            Ok(receive) => !matches!(
                receive.recv_timeout(Duration::from_secs(6)),
                Ok(ControlReply::Refused(_)) | Ok(ControlReply::NextTurn)
            ),
            Err(_) => false,
        };
        if accepted {
            // A lost control ACK keeps the same physical owner, never a second process.
            return Ok(physical.clone());
        }
        // RV2 G2: the way back to the previous run is a hand-over too.
        physical.hand_to(&previous)?;
        if let Some(run) = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get_mut(id)
        {
            run.actor = None;
            run.physical = None;
        }
        Err(gone())
    }
    pub(super) fn assert_physical_idle(&self, physical: &PhysicalActor) -> AgentResult<()> {
        let current = physical.current_run()?;
        let (reservation, model) = {
            let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let run = runs
                .get(&current)
                .ok_or_else(|| fail("run_owner_missing"))?;
            (run.reservation.clone(), run.model.clone())
        };
        let authority = reservation.actor_authority();
        authority
            .idle_revocation()
            .unwrap_or_else(|| authority.assert_current())?;
        if let Some(model) = model {
            model
                .idle_revocation()
                .unwrap_or_else(|| model.assert_current())?;
        }
        Ok(())
    }
    pub(super) fn assert_physical_current(&self, physical: &PhysicalActor) -> AgentResult<()> {
        let current = physical.current_run()?;
        let (reservation, model) = {
            let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let run = runs
                .get(&current)
                .ok_or_else(|| fail("run_owner_missing"))?;
            (run.reservation.clone(), run.model.clone())
        };
        // A completed foreground interval can be Parked while its captured
        // producer remains owned. Heartbeats validate that physical authority;
        // logical assert_current still requires an executing interval.
        reservation.actor_authority().assert_current()?;
        if let Some(model) = model {
            model.assert_current()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod never_spawned_tests {
    use super::never_spawned;
    use crate::actors::ActorCompletion;

    fn done(failure: Option<&str>) -> ActorCompletion {
        ActorCompletion { closure_confirmed: false, answered_at_stop: false, failure: failure.map(str::to_owned) }
    }

    #[test]
    fn a_failed_spawn_leaves_no_session_process_to_wait_for() {
        // 1.1.32: the next turn or a Repeat after claude_spawn_failed no longer
        // stops at claude_cli_released_session_process_alive.
        assert!(never_spawned(&done(Some("claude_spawn_failed"))));
    }

    #[test]
    fn any_other_unconfirmed_end_still_guards_the_session() {
        assert!(!never_spawned(&done(None)));
        assert!(!never_spawned(&done(Some("claude_cli_exited"))));
    }
}

/// n10 S4 r5 (S4-A02): a Stop looked up for run A before run B adopts the
/// same actor never reaches B, also when it is applied after the adoption.
#[cfg(test)]
mod n10_s4_r5_handover_tests {
    use super::*;
    use crate::actors::controls::control_channel;

    fn physical(handle: ActorHandle, owner: &str) -> PhysicalActor {
        PhysicalActor {
            handle,
            current: Mutex::new(owner.into()),
            closed: Mutex::new(None),
            changed: Condvar::new(),
            adoption: Mutex::new(()),
            key: None,
            choice: ModelChoice { connection_id: "c".into(), driver_id: "d".into(), model_id: "m".into(), harness_id: "claude".into() },
            credential_generation: "g".into(),
            launch: None,
            tasks: Mutex::new(Vec::new()),
            last_used_at: Mutex::new(std::time::Instant::now()),
        }
    }

    #[test]
    fn n10_s4_r5_a_stop_for_a_taken_before_b_adopts_never_reaches_b() {
        let (handle, inbox) = control_channel(4);
        let actor = physical(handle.clone(), "run-a");
        // Stop A passes its checks and holds A's handle...
        let for_a = actor.bound_handle("run-a").expect("A holds the actor");
        // ...B adopts the same actor and works...
        actor.hand_to("run-b").unwrap();
        inbox.adopted();
        assert!(actor.bound_handle("run-a").is_none(), "A no longer holds it");
        // ...then the old Stop resumes.
        let snapshot = for_a.stop();
        for_a.retire();
        assert!(!snapshot.answered_before_abort);
        assert!(!handle.stop_requested(), "B's turn got no Stop");
        assert!(!inbox.retire_requested(), "B's actor was not retired");
        // Control: B's own Stop reaches it.
        actor.bound_handle("run-b").expect("B holds it").stop();
        assert!(handle.stop_requested());
    }

    /// RV1 r5 H1: an adoption the actor refuses gives it back to A as a
    /// hand-over of its own: a handle bound for B in that window stops
    /// nothing, and A's Stop taken now reaches it.
    #[test]
    fn n10_s4_r5_a_refused_adoption_gives_the_actor_back_as_a_handover() {
        let (handle, _inbox) = control_channel(4);
        let actor = physical(handle.clone(), "run-a");
        actor.hand_to("run-b").unwrap();
        let for_b = actor.bound_handle("run-b").expect("B holds it in the window");
        actor.hand_to("run-a").unwrap();
        for_b.stop();
        for_b.retire();
        assert!(!handle.stop_requested(), "B's handle from the window stops nothing");
        actor.bound_handle("run-a").expect("A holds it again").stop();
        assert!(handle.stop_requested(), "A's Stop taken now reaches it");
    }

    /// RV2 G1/G2: every change of who holds a kept actor (an adoption, the
    /// parked CLI's own turn, each way back after a refusal) goes through
    /// `hand_to`, so each is a new generation. Nothing else writes the owner.
    #[test]
    fn n10_s4_r5_every_change_of_holder_is_a_handover() {
        let source = include_str!("retained.rs");
        let code = source.split("#[cfg(test)]").next().unwrap_or_default();
        let compact: String = code.split_whitespace().collect();
        assert!(!compact.contains("*physical.current"), "the holder is written only in hand_to");
        assert_eq!(compact.matches("*owner=id.into();").count(), 1, "one write, in hand_to");
        let harness_turn = code.split("fn adopt_harness_turn").nth(1).expect("the parked CLI's own turn");
        let harness_turn = harness_turn.split("\n    pub").next().unwrap_or(harness_turn);
        assert!(harness_turn.contains("physical.hand_to(id)?"), "the own turn takes the actor by a hand-over");
        assert!(harness_turn.contains("physical.hand_to(&previous)?"), "and gives it back by one");
    }

    /// RV2 G3: a run acts on its actor only while it holds it, and the handle
    /// it took then stops nothing once the actor was handed over.
    #[test]
    fn n10_s4_r5_a_run_acts_on_its_actor_only_while_it_holds_it() {
        let (handle, _inbox) = control_channel(4);
        let actor = Arc::new(physical(handle.clone(), "run-a"));
        let for_a = held_handle(Some(&handle), Some(&actor), "run-a").expect("A holds it");
        assert!(held_handle(Some(&handle), Some(&actor), "run-b").is_none(), "B does not hold it yet");
        actor.hand_to("run-b").unwrap();
        assert!(held_handle(Some(&handle), Some(&actor), "run-a").is_none(), "A no longer holds it");
        for_a.stop();
        for_a.retire();
        assert!(!handle.stop_requested(), "A's earlier handle stops nothing of B's");
        assert!(held_handle(None, Some(&actor), "run-b").is_none(), "a run without an actor acts on nothing");
        let (own, _own_inbox) = control_channel(4);
        held_handle(Some(&own), None, "run-c").expect("an actor that is not kept is its run's").stop();
        assert!(own.stop_requested());
    }

    /// S37-05 (RV2 N1): during a hand-over from A to B the actor is kept by
    /// B, not by A; an actor that is not kept is kept by nobody.
    #[test]
    fn n10_s37_05_a_kept_actor_is_kept_by_its_holder_only() {
        let (handle, inbox) = control_channel(4);
        let actor = Arc::new(physical(handle.clone(), "run-a"));
        assert!(!kept_by(Some(&handle), Some(&actor), "run-a"), "not kept yet");
        inbox.set_retained(true);
        assert!(kept_by(Some(&handle), Some(&actor), "run-a"));
        actor.hand_to("run-b").unwrap();
        assert!(!kept_by(Some(&handle), Some(&actor), "run-a"), "A handed it over");
        assert!(kept_by(Some(&handle), Some(&actor), "run-b"));
        assert!(kept_by(Some(&handle), None, "run-c"), "an actor that is not shared is its run's");
        assert!(!kept_by(None, Some(&actor), "run-b"));
    }

    /// RV2 G3: every Stop or retirement on a run's behalf takes the run's
    /// handle through `held_handle`/`bound_handle`; the stored handle is never
    /// copied out raw, and the kept actor's own handle is never stopped directly.
    #[test]
    fn n10_s4_r5_every_stop_on_behalf_of_a_run_goes_through_its_holding() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/runtime");
        let mut seen = 0;
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let source = std::fs::read_to_string(&path).unwrap();
            let code = source.split("#[cfg(test)]").next().unwrap_or_default();
            let compact: String = code.split_whitespace().collect();
            for raw in [".actor.clone()", ".actor.as_ref().and_then(", ".handle.stop()", ".handle.retire()"] {
                assert!(!compact.contains(raw), "{} uses `{raw}`", path.display());
            }
            seen += 1;
        }
        assert!(seen > 10, "the runtime sources were read");
    }

    /// RV2 N2: a parked child's own turn whose parking run no longer holds
    /// the actor is marked ended, so it does not keep the child alive.
    #[test]
    fn n10_s4_r5_a_parked_turn_of_a_run_that_handed_over_is_ended() {
        use super::super::harness_turns::{harness_opening, HarnessOpening};
        let (handle, inbox) = control_channel(4);
        handle.enable_harness_turns();
        let actor = Arc::new(physical(handle.clone(), "run-a"));
        assert!(inbox.observe_parked_frame(&serde_json::json!({"type":"system","subtype":"init"}), true).is_some());
        inbox.observe_parked_frame(&serde_json::json!({"type":"result"}), true);
        assert!(inbox.harness_turn_holds(), "precondition: the child's own turn is open");
        actor.hand_to("run-b").unwrap();
        let held = held_handle(Some(&handle), Some(&actor), "run-a");
        assert!(matches!(harness_opening(Some(actor.clone()), true, held, "run-a"), HarnessOpening::Ended));
        assert!(!inbox.harness_turn_holds(), "the turn no run will open does not hold the child");
        assert!(matches!(harness_opening(Some(actor.clone()), true, None, "run-b"), HarnessOpening::Open(_)));
    }

    fn subagent_stop() -> ControlCommand {
        ControlCommand::Subagent { stop: true, child_id: "child".into(), message: String::new(), message_id: String::new() }
    }

    /// RV2: a command taken for a run that handed the actor over is refused.
    #[test]
    fn n10_s4_r5_a_command_for_a_run_that_handed_over_is_refused() {
        let (handle, _inbox) = control_channel(4);
        let actor = physical(handle.clone(), "run-a");
        let for_a = actor.bound_handle("run-a").unwrap();
        actor.hand_to("run-b").unwrap();
        assert_eq!(for_a.submit(subagent_stop()).err(), Some("actor_handed_over"));
        assert!(actor.bound_handle("run-b").unwrap().submit(subagent_stop()).is_ok(), "B's own command goes through");
    }

    #[test]
    fn n10_s4_r5_a_stop_applied_before_the_handover_stays_with_a() {
        let (handle, inbox) = control_channel(4);
        let actor = physical(handle.clone(), "run-a");
        actor.bound_handle("run-a").unwrap().stop();
        assert!(handle.stop_requested(), "A's Stop applies while A holds it");
        actor.hand_to("run-b").unwrap();
        inbox.adopted();
        assert!(!handle.stop_requested(), "the adoption starts B without A's Stop");
    }

    #[test]
    fn claude_on_creator_local_spawns_fresh_resume_instead_of_reusing_revoked_round_env() {
        let local_claude = ModelChoice {
            connection_id: "local".into(),
            driver_id: crate::provider_routes::engine::DRIVER_ID.into(),
            model_id: "qwen4:q4".into(),
            harness_id: "claude-code".into(),
        };
        let cloud_claude = ModelChoice {
            connection_id: "anthropic".into(),
            driver_id: "anthropic".into(),
            model_id: "claude-sonnet-4".into(),
            harness_id: "claude-code".into(),
        };
        let local_codex = ModelChoice {
            connection_id: "local".into(),
            driver_id: crate::provider_routes::engine::DRIVER_ID.into(),
            model_id: "qwen4:q4".into(),
            harness_id: "codex".into(),
        };
        assert!(claude_local_round_requires_fresh_process(true, &local_claude));
        assert!(!claude_local_round_requires_fresh_process(true, &cloud_claude));
        assert!(!claude_local_round_requires_fresh_process(false, &local_codex));
    }

    include!("retained_idle_tests.rs");
}

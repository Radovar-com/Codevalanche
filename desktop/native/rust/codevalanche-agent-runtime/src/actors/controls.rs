//! Bounded ordinary mailbox and independent synchronous source-abort observation.
use crate::ports::ModelChoice;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};

pub(crate) const ACTOR_HANDED_OVER: &str = "actor_handed_over";
pub(crate) const ACTOR_STOPPING: &str = "actor_stopping";
pub(crate) const ACTOR_CLOSED: &str = "actor_closed";
pub(crate) const ACTOR_MAILBOX_FULL: &str = "actor_mailbox_full";

pub enum ControlCommand {
    CodexHandoff(Box<super::codex::CodexHandoff>),
    ClaudeHandoff(Box<super::claude::ClaudeHandoff>),
    /// n10 NATIV / B2-stop4: the next turn for a held ACP-family CLI.
    TurnHandoff(Box<super::owned_idle::TurnHandoff>),
    Steer {
        text: String,
        expected_turn_id: String,
        client_message_id: Option<String>,
        /// The person's files. Only Claude's actor takes them (`runtime/steer.rs` asks no other).
        attachments: Vec<crate::runtime::native_plans::NativeAttachment>,
    },
    /// A message this turn took and the agent has not read yet.
    Unread {
        action: UnreadAction,
        message_id: String,
    },
    Respond {
        id: Value,
        result: Value,
        error: Option<Value>,
    },
    Effort {
        picked_choice: ModelChoice,
        effort: Option<String>,
    },
    Permission {
        picked_choice: ModelChoice,
        mode: String,
    },
    /// One of a live Codex run's own agents (`controlCodexCliSubagent`):
    /// stopped, or told something (`message` with its client id).
    Subagent {
        stop: bool,
        child_id: String,
        message: String,
        message_id: String,
    },
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnreadAction {
    /// The agent reads it at once: what it is running goes on in the background.
    SendNow,
    /// The agent gives it back, and it never runs.
    TakeBack,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlReply {
    Accepted,
    Refused(String),
    Indeterminate,
    NextTurn,
}
pub struct ControlEnvelope {
    pub command: ControlCommand,
    pub reply: mpsc::SyncSender<ControlReply>,
}
#[derive(Clone, Copy, Debug)]
pub struct StopSnapshot {
    pub answered_before_abort: bool,
}
struct StopState {
    answer: codevalanche_agent_control::stop::AnsweredAtStop,
    trace: Option<super::stop_id::Trace>,
}
impl StopState {
    fn new() -> Self {
        Self {
            answer: codevalanche_agent_control::stop::AnsweredAtStop::watch(false),
            trace: None,
        }
    }
}
struct Urgent {
    identity: Mutex<Option<super::NativeIdentity>>,
    alive: AtomicBool,
    stop: Arc<AtomicBool>,
    retire: Arc<AtomicBool>,
    retained: Arc<AtomicBool>,
    /// P13 (execuție 36): the held CLI ended after a failed check; its Job
    /// (what the agent left running) is still held, but it takes no turn.
    cli_ended: AtomicBool,
    /// P13 (execuție 36): the run asks the actor to end its CLI and keep what
    /// the agent started (a failed run); `ends_cli_alone`: the actor can.
    end_cli: AtomicBool,
    ends_cli_alone: AtomicBool,
    background: Arc<AtomicBool>,
    answer: Arc<AtomicBool>,
    steer_open: Mutex<bool>,
    snapshot: Mutex<StopState>,
    harness: Mutex<HarnessPark>,
    /// S4: this actor's Stop ends its turn's processes and keeps the retained
    /// CLI; only retirement (close, archive, delete, revocation) ends its Job.
    turn_scoped: AtomicBool,
    /// 23 Dec 2026 (N10): this actor says when its CLI has ended a turn it was asked to stop.
    confirms_stops: AtomicBool,
    /// N10: a Stop reached an open turn and the CLI has not ended that turn yet.
    stop_open: AtomicBool,
    /// N10: the turn was reported and the Job is still held for what the agent left in it. Cleared
    /// only once that Job is proven closed.
    job_held: AtomicBool,
    /// S4: processes the last normally ended turn left running (`u32::MAX`: unknown).
    turn_left: std::sync::atomic::AtomicU32,
    /// Background tasks of a parked CLI that it has not said have ended.
    tasks_left: std::sync::atomic::AtomicUsize,
    /// The permission mode the CLI said it started in, the one it said last, and
    /// whether it ever said a change.
    told_mode: Mutex<Option<(String, String, bool)>>,
    /// S4-A02: which run holds the actor, counted up at every hand-over to
    /// another run. Changed only under `snapshot`, where Stop is applied.
    generation: std::sync::atomic::AtomicU64,
    #[cfg(debug_assertions)]
    stop_moment: super::stop_moment::StopMoment,
}
/// A parked Claude child's own turn (Node `claudeCliBackgroundWorkLifecycle`):
/// whether it is busy, whether a run is being opened for its turn, and the
/// bounded wait for the turn a background-task notification wakes.
#[derive(Default)]
struct HarnessPark {
    host: bool,
    busy: bool,
    turn: bool,
    expect_until: Option<std::time::Instant>,
    notices: Vec<Value>,
}
/// Node `CLAUDE_CLI_HARNESS_TURN_EXPECT_MS`.
pub const HARNESS_TURN_EXPECT: std::time::Duration = std::time::Duration::from_millis(5_000);
const HARNESS_TURN_NOTICES_MAX: usize = 16;
const TASK_END_STATUSES: [&str; 4] = ["completed", "failed", "stopped", "killed"];
/// See `ActorHandle::left_running`. It holds nothing of the actor open.
pub type LeftRunning = Arc<dyn Fn() -> bool + Send + Sync>;
#[derive(Clone)]
pub struct ActorHandle {
    commands: mpsc::SyncSender<ControlEnvelope>,
    urgent: Arc<Urgent>,
    /// S4-A02: the generation this copy was taken for (`None`: whoever holds
    /// the actor). A bound copy's Stop or retirement does nothing once the
    /// actor was handed to another run.
    bound: Option<u64>,
}
pub struct ActorInbox {
    pub commands: mpsc::Receiver<ControlEnvelope>,
    urgent: Arc<Urgent>,
    pub completed_answer: Arc<AtomicBool>,
}
pub fn control_channel(capacity: usize) -> (ActorHandle, ActorInbox) {
    let (commands, receiver) = mpsc::sync_channel(capacity.max(1));
    let answer = Arc::new(AtomicBool::new(false));
    let urgent = Arc::new(Urgent {
        identity: Mutex::new(None),
        alive: AtomicBool::new(true),
        stop: Arc::new(AtomicBool::new(false)),
        retire: Arc::new(AtomicBool::new(false)),
        retained: Arc::new(AtomicBool::new(false)),
        cli_ended: AtomicBool::new(false),
        end_cli: AtomicBool::new(false),
        ends_cli_alone: AtomicBool::new(false),
        background: Arc::new(AtomicBool::new(false)),
        answer: answer.clone(),
        steer_open: Mutex::new(true),
        snapshot: Mutex::new(StopState::new()),
        harness: Mutex::new(HarnessPark::default()),
        turn_scoped: AtomicBool::new(false),
        confirms_stops: AtomicBool::new(false),
        stop_open: AtomicBool::new(false),
        job_held: AtomicBool::new(false),
        turn_left: std::sync::atomic::AtomicU32::new(u32::MAX),
        tasks_left: std::sync::atomic::AtomicUsize::new(0),
        told_mode: Mutex::new(None),
        generation: std::sync::atomic::AtomicU64::new(0),
        #[cfg(debug_assertions)]
        stop_moment: Default::default(),
    });
    (
        ActorHandle {
            commands,
            urgent: urgent.clone(),
            bound: None,
        },
        ActorInbox {
            commands: receiver,
            urgent,
            completed_answer: answer,
        },
    )
}
impl ActorHandle {
    pub fn native_identity(&self) -> Option<super::NativeIdentity> {
        self.urgent
            .identity
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
    /// A native input boundary is available, before terminal result draining.
    pub fn live_input_ready(&self) -> bool {
        let open = self.urgent.steer_open.lock().unwrap_or_else(|p| p.into_inner());
        *open && self.is_alive() && !self.urgent.stop.load(Ordering::Acquire)
            && !self.urgent.retire.load(Ordering::Acquire)
            && self.native_identity().is_some_and(|identity| match identity {
                super::NativeIdentity::Codex { thread_id, turn_id } => !thread_id.trim().is_empty()
                    && !turn_id.trim().is_empty() && !self.urgent.answer.load(Ordering::Acquire),
                super::NativeIdentity::Claude { session_id } | super::NativeIdentity::Acp { session_id }
                | super::NativeIdentity::Deepseek { session_id } | super::NativeIdentity::Gemini { session_id } => !session_id.trim().is_empty(),
            })
    }
    pub fn is_alive(&self) -> bool {
        self.urgent.alive.load(Ordering::Acquire)
    }
    pub fn is_retained(&self) -> bool {
        self.urgent.retained.load(Ordering::Acquire)
    }
    /// Whether the CLI's own word allows that it is in `taken` (the mode it took
    /// live) or, without one, still in the mode it started in. Claude Code also
    /// changes mode by itself: a plan approved, or "mode acceptEdits" allowed on a card.
    pub fn may_be_in_mode(&self, taken: Option<&str>) -> bool {
        let told = self.urgent.told_mode.lock().unwrap_or_else(|p| p.into_inner());
        told.as_ref().is_none_or(|(started, now, _)| match taken {
            // Claude Code answers to `manual` and reports it as `default`.
            Some("manual") => now == "default",
            Some(taken) => now == taken,
            None => now == started,
        })
    }
    /// The mode the CLI last said it is in, if it said one, and whether it says its
    /// changes: what it said last is then the mode it is in.
    pub(crate) fn told_mode(&self) -> Option<(String, bool)> {
        let told = self.urgent.told_mode.lock().unwrap_or_else(|p| p.into_inner());
        told.as_ref().map(|(_, now, changed)| (now.clone(), *changed))
    }
    /// P13: the held CLI ended after a failed check; a next turn needs a new CLI.
    pub fn cli_ended(&self) -> bool {
        self.urgent.cli_ended.load(Ordering::Acquire)
    }
    /// P13: the CLI ended and only the Job of what the agent started is held.
    pub fn holds_background_only(&self) -> bool {
        self.cli_ended() && self.is_retained()
    }
    /// P13 (execuție 36): a failed run ends the actor's CLI; what the agent
    /// started lives until Stop, close, revocation or app exit. An actor that
    /// cannot end its CLI alone is retired, as before.
    pub fn end_cli_keep_background(&self) {
        if self.urgent.ends_cli_alone.load(Ordering::Acquire) {
            let _boundary = self.urgent.snapshot.lock().unwrap_or_else(|p| p.into_inner());
            if !self.handed_over() {
                self.urgent.end_cli.store(true, Ordering::Release);
            }
        } else {
            self.retire();
        }
    }
    /// The next turn needs a CLI started another way: the idle one ends, and
    /// what the agent started lives on. The actor then says `cli_ended`, or
    /// closes when nothing is left.
    pub(crate) fn end_idle_cli(&self) {
        let _boundary = self.urgent.snapshot.lock().unwrap_or_else(|p| p.into_inner());
        if !self.handed_over() {
            self.urgent.end_cli.store(true, Ordering::Release);
        }
    }
    /// Its CLI was told to end and is still here: it takes no other message.
    pub(crate) fn cli_ending(&self) -> bool {
        self.urgent.end_cli.load(Ordering::Acquire) && !self.cli_ended()
    }
    /// S4: a Stop of this actor ends only its turn's processes (the retained
    /// CLI and what started before the turn live on); `retire` ends the Job.
    pub fn stops_turn_only(&self) -> bool {
        self.urgent.turn_scoped.load(Ordering::Acquire)
    }
    /// N10: the turn was told to stop and may still be working: its CLI has neither ended it nor
    /// closed. The conversation is free for the owner's next words; the folder is not for another agent.
    pub fn stop_unconfirmed(&self) -> bool {
        self.urgent.stop_open.load(Ordering::Acquire) && self.is_alive()
    }
    pub(crate) fn retiring(&self) -> bool {
        self.urgent.retire.load(Ordering::Acquire)
    }
    /// N10: see `Urgent::job_held`.
    pub(crate) fn job_held(&self) -> bool {
        self.urgent.job_held.load(Ordering::Acquire)
    }
    /// S4: how many processes the last normally ended turn left running.
    pub fn turn_processes_left(&self) -> Option<u32> {
        Some(self.urgent.turn_left.load(Ordering::Acquire)).filter(|n| *n != u32::MAX)
    }
    /// Whether something the last turn left running can still write files,
    /// asked at any later time. Not known is yes, except that Claude reports
    /// its background commands and subagents itself: it is taken at its word
    /// where the processes are not counted (Linux).
    pub fn left_running(&self) -> LeftRunning {
        let actor = self.urgent.clone();
        Arc::new(move || {
            let processes = || match actor.turn_left.load(Ordering::Acquire) {
                u32::MAX => !matches!(*actor.identity.lock().unwrap_or_else(|p| p.into_inner()), Some(super::NativeIdentity::Claude { .. })),
                left => left > 0,
            };
            actor.alive.load(Ordering::Acquire)
                && (actor.cli_ended.load(Ordering::Acquire)
                    || actor.tasks_left.load(Ordering::Acquire) > 0
                    || processes())
        })
    }
    /// Identity revocation, conversation retirement or host shutdown closes all descendants.
    pub fn retire(&self) {
        let _boundary = self.urgent.snapshot.lock().unwrap_or_else(|p| p.into_inner());
        if self.handed_over() {
            return;
        }
        self.urgent.retire.store(true, Ordering::Release);
    }
    /// S4-A02: this handle, bound to the run that holds the actor now. The
    /// caller takes it while it knows who holds the actor (`PhysicalActor`
    /// reads both under its owner lock).
    pub(crate) fn bound_now(&self) -> ActorHandle {
        let mut bound = self.clone();
        bound.bound = Some(self.urgent.generation.load(Ordering::Acquire));
        bound
    }
    /// S4-A02: the actor goes to another run. A Stop or a retirement taken
    /// for the previous run before this does nothing after it; one applied
    /// before this stays the previous run's (the adoption clears it).
    pub(crate) fn hand_over(&self) {
        let _boundary = self.urgent.snapshot.lock().unwrap_or_else(|p| p.into_inner());
        self.urgent.generation.fetch_add(1, Ordering::AcqRel);
    }
    /// Called with `snapshot` held.
    fn handed_over(&self) -> bool {
        self.bound.is_some_and(|generation| generation != self.urgent.generation.load(Ordering::Acquire))
    }
    pub fn submit(
        &self,
        command: ControlCommand,
    ) -> Result<mpsc::Receiver<ControlReply>, &'static str> {
        self.submit_after_checks(|| Ok((command, ()))).map(|(reply, ())| reply)
    }

    /// Keep a prepared handoff available when a stopped actor refuses before
    /// taking ownership of the command.
    pub(crate) fn submit_after_checks<T>(
        &self,
        command: impl FnOnce() -> Result<(ControlCommand, T), &'static str>,
    ) -> Result<(mpsc::Receiver<ControlReply>, T), &'static str> {
        // RV2: a command taken for a run that handed the actor over is refused.
        // The lock the hand-over takes is held until the command is queued
        // (RV2 N1), so a hand-over comes wholly before or after it. Nothing
        // under it takes `snapshot` in the other order (`steer_open`, `identity`).
        let _boundary = self.bound.map(|_| self.urgent.snapshot.lock().unwrap_or_else(|p| p.into_inner()));
        if _boundary.is_some() && self.handed_over() {
            return Err(ACTOR_HANDED_OVER);
        }
        if self.urgent.retire.load(Ordering::Acquire)
            || self.urgent.stop.load(Ordering::Acquire) && !self.is_retained()
        {
            return Err(ACTOR_STOPPING);
        }
        // A closed actor no longer reads its mailbox; a queued command would
        // only race the inbox drop and never be answered.
        if !self.is_alive() {
            return Err(ACTOR_CLOSED);
        }
        let (command, context) = command()?;
        let steering = matches!(&command, ControlCommand::Steer { .. });
        let steer_gate = steering.then(|| self.urgent.steer_open.lock().unwrap_or_else(|p| p.into_inner()));
        let (reply, receive) = mpsc::sync_channel(1);
        if steer_gate.as_ref().is_some_and(|open| !**open)
            || steering && self.urgent.answer.load(Ordering::Acquire)
                && matches!(self.native_identity(), Some(super::NativeIdentity::Codex { .. }))
        {
            let _ = reply.try_send(ControlReply::NextTurn);
            return Ok((receive, context));
        }
        self.commands
            .try_send(ControlEnvelope { command, reply })
            .map_err(|error| match error {
                mpsc::TrySendError::Full(_) => ACTOR_MAILBOX_FULL,
                _ => ACTOR_CLOSED,
            })?;
        Ok((receive, context))
    }
    pub fn stop_requested(&self) -> bool {
        self.urgent.stop.load(Ordering::Acquire)
    }
    /// A Stop was requested and it found the answer already complete.
    pub fn answered_stop(&self) -> bool {
        self.urgent.stop.load(Ordering::Acquire)
            && self
                .urgent
                .snapshot
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .answer
                .answered_at_stop()
    }
    /// The run owner can open a run for a turn this parked child starts by itself.
    pub fn enable_harness_turns(&self) {
        self.urgent.harness.lock().unwrap_or_else(|p| p.into_inner()).host = true;
    }
    /// The run opened for the child's own turn ended without adopting it.
    pub fn end_harness_turn(&self) {
        self.urgent.harness.lock().unwrap_or_else(|p| p.into_inner()).turn = false;
    }
    /// Tests only: see [`super::stop_moment`].
    #[cfg(debug_assertions)]
    pub fn wait_for_stop_reading(&self, reading: usize) -> bool {
        self.urgent.stop_moment.wait_for(reading)
    }
    /// Stops the turn of the run that holds the actor. A copy bound to a run
    /// that handed the actor over stops nothing (S4-A02): the check and the
    /// signal are one step under the lock the hand-over takes.
    pub fn stop(&self) -> StopSnapshot {
        self.stop_with_trace(None)
    }
    pub(crate) fn stop_with_trace(&self, trace: Option<(&str, &str)>) -> StopSnapshot {
        let mut snapshot = self.urgent.snapshot.lock().unwrap_or_else(|p| p.into_inner());
        if self.handed_over() {
            return StopSnapshot { answered_before_abort: false };
        }
        let answered = self.urgent.answer.load(Ordering::Acquire);
        let answer = snapshot.answer.abort(true, answered);
        if !self.urgent.stop.load(Ordering::Acquire) {
            snapshot.trace = trace.map(super::stop_id::Trace::new);
        }
        if self.urgent.confirms_stops.load(Ordering::Acquire) && !self.is_retained() {
            self.urgent.stop_open.store(true, Ordering::Release);
        }
        self.urgent.stop.store(true, Ordering::Release);
        StopSnapshot {
            answered_before_abort: answer,
        }
    }
}

#[cfg(test)]
mod steer_boundary_tests {
    use super::*;
    use std::time::Duration;

    fn steer() -> ControlCommand { ControlCommand::Steer { text: "next words".into(), expected_turn_id: "turn".into(), client_message_id: Some("intent".into()), attachments: vec![] } }

    #[test]
    fn a_codex_thread_without_its_native_turn_is_not_ready_for_startup_input() {
        let (actor, inbox) = control_channel(4);
        inbox.set_identity(super::super::NativeIdentity::Codex { thread_id: "thread".into(), turn_id: "".into() });
        assert!(!actor.live_input_ready(), "thread/start alone cannot consume a startup delivery identity");
        inbox.set_identity(super::super::NativeIdentity::Codex { thread_id: "thread".into(), turn_id: "turn".into() });
        assert!(actor.live_input_ready());
    }

    #[test]
    fn a_completed_codex_turn_refuses_live_input_while_its_durable_result_drains() {
        let (actor, inbox) = control_channel(4);
        inbox.set_identity(super::super::NativeIdentity::Codex { thread_id: "thread".into(), turn_id: "turn".into() });
        inbox.completed_answer.store(true, Ordering::Release);
        let reply = actor.submit(steer()).unwrap();
        assert_eq!(reply.recv_timeout(Duration::from_millis(100)), Ok(ControlReply::NextTurn));
        assert!(inbox.commands.try_recv().is_err(), "no input can be stranded in a completed turn's mailbox");
        assert!(!actor.stop_requested());
    }

    #[test]
    fn a_held_claude_session_keeps_its_native_next_turn_input_path() {
        let (actor, inbox) = control_channel(4);
        inbox.set_identity(super::super::NativeIdentity::Claude { session_id: "session".into() });
        inbox.completed_answer.store(true, Ordering::Release);
        let reply = actor.submit(steer()).unwrap();
        let command = inbox.commands.try_recv().expect("Claude owns its next-turn stdin");
        command.reply.send(ControlReply::Accepted).unwrap();
        assert_eq!(reply.recv_timeout(Duration::from_millis(100)), Ok(ControlReply::Accepted));
    }

    #[test]
    fn closing_codex_input_serializes_with_ten_and_a_hundred_concurrent_unwritten_messages() {
        for count in [10, 100] {
            let (actor, inbox) = control_channel(count);
            inbox.set_identity(super::super::NativeIdentity::Codex { thread_id: "thread".into(), turn_id: "turn".into() });
            let gate = Arc::new(std::sync::Barrier::new(2));
            let closing = gate.clone();
            let close = std::thread::spawn(move || { closing.wait(); inbox.close_steer_input(); closing.wait(); });
            gate.wait();
            let replies: Vec<_> = (0..count).map(|_| actor.submit(steer()).unwrap()).collect();
            gate.wait();
            close.join().unwrap();
            for reply in replies {
                assert_eq!(reply.recv_timeout(Duration::from_millis(100)), Ok(ControlReply::NextTurn),
                    "a never-written input is refused exactly, without a timeout or native retry");
            }
            assert!(!actor.stop_requested());
        }
    }
}
impl ActorInbox {
    pub(crate) fn identity(&self) -> Option<super::NativeIdentity> {
        self.urgent
            .identity
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
    pub(crate) fn set_identity(&self, identity: super::NativeIdentity) {
        let mut steer_gate = self.urgent.steer_open.lock().unwrap_or_else(|p| p.into_inner());
        *self
            .urgent
            .identity
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(identity);
        *steer_gate = true;
    }
    /// The native turn ended, although its journal/result may still drain.
    /// Serialize this edge with submit so no not-yet-written input is stranded.
    pub(crate) fn close_steer_input(&self) {
        let mut open = self.urgent.steer_open.lock().unwrap_or_else(|p| p.into_inner());
        *open = false;
        while let Ok(message) = self.commands.try_recv() {
            let _ = message.reply.try_send(ControlReply::NextTurn);
        }
    }
    pub(crate) fn closed(&self) {
        self.urgent.alive.store(false, Ordering::Release);
    }
    pub fn adopted(&self) {
        // An adopted child's park ends; the next park starts fresh (Node endPark).
        *self.urgent.harness.lock().unwrap_or_else(|p| p.into_inner()) = HarnessPark::default();
        let mut snapshot = self.urgent.snapshot.lock().unwrap_or_else(|p| p.into_inner());
        // A stopped turn can skip the count. Never reuse its predecessor's zero for eviction.
        self.set_turn_processes_left(None);
        self.urgent.stop.store(false, Ordering::Release);
        self.urgent.stop_open.store(false, Ordering::Release);
        self.completed_answer.store(false, Ordering::Release);
        *snapshot = StopState::new();
    }
    /// Observes one frame of a parked child, in Node's order. Returns the
    /// `harness_turn` event when its `system/init` opens a turn of its own
    /// that a run can show.
    pub fn observe_parked_frame(&self, frame: &Value, parked: bool) -> Option<Value> {
        self.observe_mode(frame);
        if !parked {
            return None;
        }
        let mut park = self.urgent.harness.lock().unwrap_or_else(|p| p.into_inner());
        let mut started = None;
        if frame["type"] == "system" && frame["subtype"] == "init" && !park.busy && !park.turn {
            park.expect_until = None;
            let notices = std::mem::take(&mut park.notices);
            if park.host {
                park.turn = true;
                started = Some(serde_json::json!({"kind":"harness_turn","sessionId":frame["session_id"],"notices":notices}));
            }
        }
        if frame["type"] == "result" {
            park.busy = false;
            return started;
        }
        if frame["type"] != "system" {
            return started;
        }
        let ended = |status: &Value| TASK_END_STATUSES.contains(&status.as_str().unwrap_or(""));
        if frame["subtype"] == "init" {
            park.busy = true;
        } else if frame["subtype"] == "task_notification" && ended(&frame["status"]) {
            if let Some(summary) = frame["summary"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                if park.notices.len() < HARNESS_TURN_NOTICES_MAX {
                    park.notices.push(serde_json::json!({"taskId":frame["task_id"].as_str(),"status":frame["status"].as_str(),"summary":summary}));
                }
            }
        }
        if frame["subtype"] == "task_notification"
            && !park.busy
            && !park.turn
            && park.expect_until.is_none()
            && park.host
        {
            park.expect_until = Some(std::time::Instant::now() + HARNESS_TURN_EXPECT);
        }
        started
    }
    /// S37-03: the parked CLI has begun a turn of its own (its init was read
    /// while parked), and that turn is not over or is held for its run.
    pub fn parked_turn_started(&self) -> bool {
        let park = self.urgent.harness.lock().unwrap_or_else(|p| p.into_inner());
        park.busy || park.turn
    }
    /// A parked child with no background work still lives while its own turn
    /// runs, while a run is opened for it, or while one is boundedly expected.
    /// F3-V2 (RV2 N-a): the parked CLI's own turn is still running (its
    /// result has not come), not only held for its run.
    pub fn parked_turn_running(&self) -> bool {
        self.urgent.harness.lock().unwrap_or_else(|p| p.into_inner()).busy
    }
    pub fn harness_turn_holds(&self) -> bool {
        let mut park = self.urgent.harness.lock().unwrap_or_else(|p| p.into_inner());
        if park.expect_until.is_some_and(|until| std::time::Instant::now() >= until) {
            park.expect_until = None;
        }
        park.busy || park.turn || park.expect_until.is_some()
    }
    pub fn retire_requested(&self) -> bool {
        self.urgent.retire.load(Ordering::Acquire)
    }
    pub(crate) fn turn_scoped(&self) -> bool {
        self.urgent.turn_scoped.load(Ordering::Acquire)
    }
    pub(crate) fn set_turn_scoped(&self, scoped: bool) {
        self.urgent.turn_scoped.store(scoped, Ordering::Release);
    }
    pub(crate) fn set_confirms_stops(&self) {
        self.urgent.confirms_stops.store(true, Ordering::Release);
    }
    pub(crate) fn set_stop_open(&self, open: bool) {
        self.urgent.stop_open.store(open, Ordering::Release);
    }
    pub(crate) fn set_job_held(&self, held: bool) {
        self.urgent.job_held.store(held, Ordering::Release);
    }
    pub(crate) fn set_turn_processes_left(&self, left: Option<u32>) {
        self.urgent.turn_left.store(left.unwrap_or(u32::MAX), Ordering::Release);
    }
    pub(crate) fn set_tasks_left(&self, tasks: usize) {
        self.urgent.tasks_left.store(tasks, Ordering::Release);
    }
    /// Claude Code's `init` and `status` frames carry the mode it is in.
    pub fn observe_mode(&self, frame: &Value) {
        let Some(mode) = frame["permissionMode"].as_str().filter(|_| frame["type"] == "system") else {
            return;
        };
        let mut told = self.urgent.told_mode.lock().unwrap_or_else(|p| p.into_inner());
        *told = Some(match told.take() {
            Some((started, now, changed)) => (started, mode.to_owned(), changed || now != mode),
            None => (mode.to_owned(), mode.to_owned(), false),
        });
    }
    pub fn set_retained(&self, retained: bool) {
        self.urgent.retained.store(retained, Ordering::Release);
    }
    pub(crate) fn cli_ended(&self) -> bool {
        self.urgent.cli_ended.load(Ordering::Acquire)
    }
    pub(crate) fn end_cli_requested(&self) -> bool {
        self.urgent.end_cli.load(Ordering::Acquire)
    }
    pub(crate) fn set_ends_cli_alone(&self) {
        self.urgent.ends_cli_alone.store(true, Ordering::Release);
    }
    pub fn set_cli_ended(&self) {
        self.urgent.cli_ended.store(true, Ordering::Release);
    }
    pub fn set_background_hold(&self, active: bool) {
        self.urgent.background.store(active, Ordering::Release);
    }
    pub(crate) fn runner_with_owned_stop(
        &self,
        inner: Arc<dyn codevalanche_agent_process::HelperRunner>,
        stop_owned: bool,
    ) -> Arc<dyn codevalanche_agent_process::HelperRunner> {
        Arc::new(super::StopRunner {
            inner,
            stop: self.urgent.stop.clone(),
            retire: self.urgent.retire.clone(),
            retained: self.urgent.retained.clone(),
            background: self.urgent.background.clone(),
            stop_owned,
        })
    }
    /// A runner that ends the child on retirement but not on Stop: the actor
    /// owns what happens to its child after a Stop (a protocol-level stop
    /// first, then the kill). Until the child has `started` there is nobody to
    /// ask: a Stop then ends the start itself, which can take long on a busy PC.
    pub(crate) fn runner_deferring_stop(
        &self,
        inner: Arc<dyn codevalanche_agent_process::HelperRunner>,
        started: Arc<AtomicBool>,
    ) -> Arc<dyn codevalanche_agent_process::HelperRunner> {
        Arc::new(super::StopRunner {
            inner,
            stop: self.urgent.stop.clone(),
            retire: self.urgent.retire.clone(),
            retained: started,
            background: self.urgent.background.clone(),
            stop_owned: true,
        })
    }
    pub fn stop_signal(&self) -> Arc<AtomicBool> {
        self.urgent.stop.clone()
    }
    pub fn stop_requested(&self) -> bool {
        #[cfg(debug_assertions)]
        return self.urgent.stop_moment.read(&self.urgent.stop);
        #[cfg(not(debug_assertions))]
        self.urgent.stop.load(Ordering::Acquire)
    }
    pub(super) fn stop_trace(&self) -> Option<super::stop_id::Trace> {
        self.urgent.snapshot.lock().unwrap_or_else(|p| p.into_inner()).trace.clone()
    }
    pub fn answered_at_stop(&self) -> bool {
        self.urgent
            .snapshot
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .answer
            .answered_at_stop()
    }
    pub fn refuse_pending(&self) {
        while let Ok(message) = self.commands.try_recv() {
            let _ = message
                .reply
                .try_send(ControlReply::Refused(ACTOR_CLOSED.into()));
        }
    }
}

impl Drop for ActorInbox {
    fn drop(&mut self) {
        self.closed();
    }
}

#[cfg(test)]
#[test]
fn what_a_kept_cli_left_running_is_asked_live_and_unknown_counts_as_running() {
    let (handle, inbox) = control_channel(1);
    let left = handle.left_running();
    assert!(left(), "nobody counted yet");
    inbox.set_turn_processes_left(Some(1));
    assert!(left(), "a process is left");
    inbox.set_turn_processes_left(Some(0));
    assert!(!left());
    inbox.set_tasks_left(1);
    assert!(left(), "a background task is left");
    inbox.set_tasks_left(0);
    assert!(!left(), "the task's end is seen without another turn");
    inbox.set_turn_processes_left(None);
    assert!(left(), "a new turn is not counted yet");
    inbox.set_identity(super::NativeIdentity::Claude { session_id: "session".into() });
    assert!(!left(), "Claude reported no background task");
    inbox.set_tasks_left(1);
    assert!(left());
    drop(inbox);
    assert!(!left(), "the actor closed everything it held");
}

#[cfg(test)]
#[test]
fn rejected_handoff_does_not_consume_a_launch_or_queue_a_partial_command() {
    let (handle, inbox) = control_channel(1);
    let refused = handle.submit_after_checks::<()>(|| Err("invalid_launch"));
    assert!(matches!(refused, Err("invalid_launch")));
    assert!(matches!(inbox.commands.try_recv(), Err(mpsc::TryRecvError::Empty)));
    let (_, reason) = handle.submit_after_checks(|| {
        Ok((ControlCommand::Respond { id: Value::Null, result: Value::Null, error: None }, "fixture"))
    }).unwrap();
    assert_eq!(reason, "fixture");
    assert!(inbox.commands.try_recv().is_ok());
    drop(inbox);
    let mut launch = Some(());
    let closed = handle.submit_after_checks::<()>(|| {
        launch.take();
        Err("invalid_launch")
    });
    assert!(matches!(closed, Err("actor_closed")));
    assert!(launch.is_some());
}

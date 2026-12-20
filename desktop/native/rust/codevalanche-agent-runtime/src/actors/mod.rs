pub mod acp;
pub mod acp_connection;
mod assistant_delta;
pub mod claude;
mod claude_held;
mod idle_check;
mod claude_command_output;
mod claude_live_controls;
pub(crate) mod cli_lines;
pub mod codex;
pub mod codex_continuation;
mod codex_delete_guard;
pub use codex_delete_guard::session_hook_args as codex_session_hook_args;
mod codex_local;
pub mod controls;
pub mod deepseek;
pub mod events;
pub mod gemini;
pub mod mcp;
pub mod muse;
pub mod opencode;
pub mod parked;
pub mod pi;
mod process_result;
mod queued_sink;
pub(crate) mod stop_id;
mod owned_idle;
pub use owned_idle::TurnHandoff;
pub mod subagent;
pub mod zcode;
use crate::{ports::ModelReservation, AgentResult};
pub use controls::{ActorHandle, ControlCommand, ControlReply};
use serde_json::Value;
use std::{io, sync::Arc};
pub trait ActorAuthority: Send + Sync {
    /// Scoped authority must prevent revocation racing the setup write.
    fn before_setup(&self) -> io::Result<Box<dyn codevalanche_agent_process::SetupGuard>>;
    fn assert_current(&self) -> AgentResult<()>;
    /// Opt in only with a live revocation signal. Never authorizes an action.
    fn idle_revocation(&self) -> Option<AgentResult<()>> { None }
}
pub trait ActorEventSink: Send + Sync {
    /// The conversation owner keeps the harness and its contained descendants
    /// after an answer. Protocol-only consumers may request one-shot execution.
    fn retain_idle_process(&self) -> bool { false }
    /// n10 H3.1: a step of this turn's start (its trace, by run id); the
    /// run owner's sink records it, other sinks ignore it.
    fn turn_start_step(&self, _step: &str) {}
    /// n10 H3.1: the CLI process of this turn started (or a kept-alive CLI
    /// was handed the turn): the start's timing line is written.
    fn process_started(&self) {}
    /// The initial turn request was written to the CLI transport.
    fn turn_input_written(&self) {}
    /// Native message identity of the claimed Studio Send, when the protocol supports it.
    fn send_message_uuid(&self) -> Option<&str> { None }
    /// A native response correlated to the prompt actually sent by this actor.
    fn turn_input_accepted(&self, _native_identity: &[&str]) -> AgentResult<()> { Ok(()) }
    /// Must return only after durable masked commit. Delivery happens afterward.
    fn commit(&self, event: Value) -> AgentResult<()>;
    /// Group commit (1.1.85.3 J): `events` in order, each with `commit`'s
    /// meaning; a sink may make them durable together. Returns only after every
    /// event is durably committed; stops at the first failure. `durable(n)`
    /// reports each step's `n` events once they are durable, so a caller that
    /// watches for a stuck journal sees a slow one keep moving.
    fn commit_batch(&self, events: Vec<Value>, durable: &mut dyn FnMut(usize)) -> AgentResult<()> {
        for event in events {
            self.commit(event)?;
            durable(1);
        }
        Ok(())
    }
    /// Private producer facts. This is an acknowledgement of native owner
    /// persistence, never permission to serialize the identity into the journal.
    fn result(&self, result: ActorResult) -> AgentResult<()>;
    /// #183: the native session is ready (Claude's child started, Codex's
    /// thread prepared); `refused` is the harness's in-turn fork refusal. The
    /// run owner then records what a fork carried; other sinks ignore it.
    fn fork_point(&self, _refused: Option<&str>) -> AgentResult<()> {
        Ok(())
    }
    /// Private native quota facts of a Claude turn that ended without a
    /// completed answer. The run owner alone decides whether they describe an
    /// exhausted subscription window; they are never journaled from here.
    fn quota_observation(
        &self,
        _observation: crate::runtime::quota_cli::ClaudeQuotaObservation,
    ) -> AgentResult<()> {
        Ok(())
    }
    /// Private facts from a Codex turn refused with the typed usage-limit verdict.
    fn codex_quota_observation(
        &self,
        _observation: crate::runtime::quota_cli::CodexQuotaObservation,
    ) -> AgentResult<()> {
        Ok(())
    }
    /// What a settled Claude child left for the run owner to file its failure
    /// as the incumbent does (`runtime::claude_failure`). Never journaled
    /// from here; other sinks ignore it.
    fn claude_child_report(&self, _report: crate::runtime::claude_failure::ChildReport) -> AgentResult<()> {
        Ok(())
    }
}
#[derive(Clone, PartialEq, Eq)]
pub enum NativeIdentity {
    Codex { thread_id: String, turn_id: String },
    Claude { session_id: String },
    Acp { session_id: String },
    Deepseek { session_id: String },
    Gemini { session_id: String },
}
#[derive(Clone, PartialEq, Eq)]
pub enum ActorOutcome {
    Completed,
    /// Successful provider observation without a completed assistant delivery.
    Observed,
    Stopped,
    Failed(String),
}
pub struct ActorResult {
    pub identity: Option<NativeIdentity>,
    pub answer: String,
    pub outcome: ActorOutcome,
    pub usage: Option<Value>,
    pub context: Option<Value>,
}
pub(crate) fn outcome(result: &Result<(), String>, stopped: bool) -> ActorOutcome {
    match result {
        Err(code) => ActorOutcome::Failed(code.clone()),
        Ok(()) if stopped => ActorOutcome::Stopped,
        Ok(()) => ActorOutcome::Completed,
    }
}
pub struct ActorResources {
    pub accepted_material: Option<Arc<crate::runtime::accepted_material::PreparedMaterial>>,
    pub model: Arc<dyn ModelReservation>,
    pub authority: Arc<dyn ActorAuthority>,
    pub runner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    pub sink: Arc<dyn ActorEventSink>,
}
impl ActorResources {
    /// B2-stop4: the same reservations, shared by an actor that hands its
    /// held CLI to the next run (every field is a shared handle).
    pub(crate) fn share(&self) -> ActorResources {
        ActorResources {
            accepted_material: self.accepted_material.clone(),
            model: self.model.clone(),
            authority: self.authority.clone(),
            runner: self.runner.clone(),
            sink: self.sink.clone(),
        }
    }
}
/// Whether a process now runs that the actor must close before its turn ends:
/// `closure` turns false once it starts, and stays true when its start failed
/// and was fully undone (`AgentProcess` stops a failed start before it answers).
pub(crate) fn started<T>(closure: &mut bool, spawned: io::Result<T>) -> io::Result<T> {
    *closure = match &spawned {
        Ok(_) => false,
        Err(error) => error.to_string() != codevalanche_agent_process::START_CLOSURE_UNCONFIRMED,
    };
    spawned
}
/// Why a process did not start, kept as diagnostic evidence on the run. The
/// run's own failure code (`claude_spawn_failed`, ...) stays as it is, since a
/// retry reads it; this keeps the real reason (a folder another run holds, a
/// helper that exited) instead of losing it behind that code. Best effort.
pub(crate) fn spawn_failure_diagnostic(sink: &dyn ActorEventSink, actor: &str, error: &io::Error) {
    let content = serde_json::json!({"format":"codevalanche.actor_spawn_failure.v1","actor":actor,
        "reason":codevalanche_agent_process::redaction::diagnostic(&error.to_string())}).to_string();
    let _ = sink.commit(serde_json::json!({"kind":"evidence","entry":{"kind":"diagnostic","content":content}}));
}
impl ActorResources {
    pub(crate) fn spawn_process(
        &self,
        launch: codevalanche_agent_process::Launch,
        runner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    ) -> io::Result<codevalanche_agent_process::AgentProcess> {
        let spawned = if self.sink.retain_idle_process() {
            codevalanche_agent_process::AgentProcess::spawn_with_helper_runner_retaining_children(launch, runner, self.setup_gate())
        } else {
            codevalanche_agent_process::AgentProcess::spawn_with_helper_runner(launch, runner, self.setup_gate())
        };
        if spawned.is_ok() {
            self.sink.process_started();
        }
        spawned
    }
    pub fn setup_gate(&self) -> codevalanche_agent_process::BeforeSetup {
        let authority = self.authority.clone();
        let model = self.model.clone();
        Box::new(move || {
            let guard = authority.before_setup()?;
            model.assert_current().map_err(io::Error::other)?;
            Ok(guard)
        })
    }
    pub fn assert_current(&self) -> AgentResult<()> {
        self.authority.assert_current()?;
        self.model.assert_current()
    }
}
#[derive(Debug)]
pub struct ActorCompletion {
    pub closure_confirmed: bool,
    pub answered_at_stop: bool,
    pub failure: Option<String>,
}
pub struct RunningActor {
    pub handle: ActorHandle,
    pub completion: std::sync::mpsc::Receiver<ActorCompletion>,
}
/// The watcher forwards urgent cancellation even while the actor waits for a durable
/// sink. It never launches or supervises a second process.
pub(crate) struct StopRunner {
    pub inner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    pub stop: Arc<std::sync::atomic::AtomicBool>,
    pub retire: Arc<std::sync::atomic::AtomicBool>,
    pub retained: Arc<std::sync::atomic::AtomicBool>,
    pub background: Arc<std::sync::atomic::AtomicBool>,
    pub stop_owned: bool,
}
impl codevalanche_agent_process::HelperRunner for StopRunner {
    fn run(
        &self,
        command: &mut std::process::Command,
        timeout: std::time::Duration,
        max_output: usize,
        cancel: &std::sync::atomic::AtomicBool,
        started: std::sync::mpsc::SyncSender<Result<(), codevalanche_agent_process::ProbeError>>,
    ) -> Result<codevalanche_agent_process::ProbeOutput, codevalanche_agent_process::ProbeError>
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        let combined = AtomicBool::new(false);
        let finished = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !finished.load(Ordering::Acquire) {
                    if cancel.load(Ordering::Acquire)
                        || self.retire.load(Ordering::Acquire)
                        // n10 NATIV / B2-stop2: a held containment (after
                        // an answer or a session cancel) is never closed by a Stop.
                        || self.stop.load(Ordering::Acquire)
                            && !self.retained.load(Ordering::Acquire)
                            && (self.stop_owned || !self.background.load(Ordering::Acquire))
                    {
                        combined.store(true, Ordering::Release);
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
            });
            struct Finish<'a>(&'a AtomicBool);
            impl Drop for Finish<'_> {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::Release);
                }
            }
            let _finish = Finish(&finished);
            self.inner
                .run(command, timeout, max_output, &combined, started)
        })
    }
}

#[cfg(test)]
mod started_tests {
    use super::started;

    #[test]
    fn a_failed_start_that_was_undone_leaves_the_turn_free_to_close() {
        // 12 Nov: a Codex start failed at spawn and its turn stayed open for 7 hours,
        // holding its queued message, because "nothing started" counted as unconfirmed.
        let mut closure = true;
        assert!(started(&mut closure, Err::<(), _>(std::io::Error::other("contained helper exited during handshake"))).is_err());
        assert!(closure, "nothing runs, so nothing is left to prove closed");
    }

    #[test]
    fn a_start_whose_helper_may_still_run_stays_unconfirmed_and_a_started_one_is_owned() {
        let mut closure = true;
        let _ = started(&mut closure, Err::<(), _>(std::io::Error::other(codevalanche_agent_process::START_CLOSURE_UNCONFIRMED)));
        assert!(!closure);
        let mut closure = true;
        started(&mut closure, Ok(())).unwrap();
        assert!(!closure, "a running process must be closed before the turn ends");
    }

    struct Recorded(std::sync::Mutex<Vec<serde_json::Value>>);
    impl super::ActorEventSink for Recorded {
        fn commit(&self, event: serde_json::Value) -> crate::AgentResult<()> {
            self.0.lock().unwrap().push(event);
            Ok(())
        }
        fn result(&self, _: super::ActorResult) -> crate::AgentResult<()> { Ok(()) }
    }

    #[test]
    fn a_failed_start_keeps_its_real_reason_beside_the_run_code() {
        // 13 Nov: a Coordinator task ended as claude_spawn_failed while the real
        // reason, a folder another run held (lock_busy), was thrown away.
        let sink = Recorded(Default::default());
        super::spawn_failure_diagnostic(&sink, "claude", &std::io::Error::other("lock_busy"));
        let events = sink.0.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["kind"], "evidence");
        assert_eq!(events[0]["entry"]["kind"], "diagnostic");
        let content: serde_json::Value = serde_json::from_str(events[0]["entry"]["content"].as_str().unwrap()).unwrap();
        assert_eq!(content["actor"], "claude");
        assert_eq!(content["reason"], "lock_busy");
    }
}

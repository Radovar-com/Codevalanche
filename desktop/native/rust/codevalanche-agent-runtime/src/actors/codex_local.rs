//! L5h: what the Codex actor does beside the turn on a managed local engine
//! (`codexCliExternalAgentProvider.ts`'s `localEngine` branches): the prefill
//! beat, the generation-speed and transport lines, the engine's own progress
//! poll, and the continuation of a turn that ended with its plan unfinished.
//! Everything here describes or re-asks; none of it decides an outcome the
//! turn did not already reach.
use super::{codex_continuation::Continuation, ActorResources};
use codevalanche_codex_adapter::CodexEventAdapter;
use crate::provider_routes::harness_telemetry::{generation_speed_envelope, waiting_envelope, GenerationProgress, Next, PROGRESS_INTERVAL_MS};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

/// `prefillWaitingBeatMs`.
const PREFILL_BEAT: Duration = Duration::from_secs(5);

/// What the continuation asks of the actor.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Continue {
    /// Not this turn: the run ends as the turn did.
    No,
    /// Send the continuation turn.
    Start,
    /// The model was asked and made no progress.
    Stalled,
}

pub(super) struct Local {
    prompt_tokens: Option<u64>,
    /// When the prefill began, and when the next beat is due.
    prefill: Option<(Instant, Instant)>,
    continuation: Continuation,
    /// A transport error was reported (`lastLocalTransportFailure`).
    transport_seen: bool,
    /// A terminal transport error already ended the turn (`terminalSettled`).
    terminal_error: bool,
    stop_progress: Arc<AtomicBool>,
}
impl Drop for Local {
    fn drop(&mut self) {
        self.stop_progress.store(true, Ordering::SeqCst);
    }
}

/// `onTokenUsage`: the engine's measured generation speed, the moment it appears.
pub(super) fn token_usage(value: &Value, resources: &ActorResources) -> Result<(), String> {
    if let Some(line) = generation_speed_envelope("codex_cli", &value["tokenUsage"]) {
        say(resources, format!("{line}\n"))?;
    }
    Ok(())
}
fn say(resources: &ActorResources, text: String) -> Result<(), String> {
    resources.sink.commit(json!({"kind": "stdout", "text": text})).map_err(|e| e.code)
}

impl Local {
    /// `Some` on a managed engine run only.
    pub(super) fn new(resources: &ActorResources, prompt_tokens: Option<u64>) -> Option<Self> {
        resources.model.local_engine_context()?;
        Some(Self { prompt_tokens, prefill: None, continuation: Continuation::default(), transport_seen: false, terminal_error: false, stop_progress: Arc::new(AtomicBool::new(false)) })
    }

    /// `startManagedLocalGenerationProgress`: polled beside the run, ended with
    /// it. Progress never owns the run verdict: an engine that keeps not
    /// answering ends the poller, not the run.
    pub(super) fn start_progress(&self, resources: &ActorResources) {
        let Some(poll) = resources.model.generation_poll() else { return };
        let (sink, stop) = (resources.sink.clone(), self.stop_progress.clone());
        std::thread::spawn(move || {
            let mut progress = GenerationProgress::new(PROGRESS_INTERVAL_MS);
            while !stop.load(Ordering::SeqCst) {
                let body = poll();
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let (line, next) = progress.after_poll(body.as_ref());
                if let Some(line) = line {
                    let _ = sink.commit(json!({"kind": "stdout", "text": line}));
                }
                let Next::After(wait) = next else { break };
                let until = Instant::now() + Duration::from_millis(wait);
                while Instant::now() < until && !stop.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
        });
    }

    /// The prefill wait begins with the turn and ends with its first model
    /// output (`startPrefillWaiting` / `stopPrefillWaiting`).
    pub(super) fn control(&mut self, control: &Value) {
        match control["kind"].as_str() {
            Some("prefill_started") if self.prefill.is_none() => {
                let now = Instant::now();
                self.prefill = Some((now, now + PREFILL_BEAT));
            }
            Some("prefill_stopped") => self.prefill = None,
            _ => {}
        }
    }
    /// Every beat of the wait: elapsed time and the prompt estimate, never a
    /// backend measurement.
    pub(super) fn tick(&mut self, resources: &ActorResources) -> Result<(), String> {
        let Some((started, due)) = self.prefill else { return Ok(()) };
        if Instant::now() < due {
            return Ok(());
        }
        self.prefill = Some((started, due + PREFILL_BEAT));
        say(resources, format!("{}\n", waiting_envelope("codex_cli", self.prompt_tokens, started.elapsed().as_millis() as u64)))
    }

    /// `onTransportError`: the harness's line for the native error, and what the
    /// continuation must know (a transport failure blocks it).
    pub(super) fn error(&mut self, params: &Value, resources: &ActorResources) -> Result<(), String> {
        self.transport_seen = true;
        if let Some((envelope, will_retry)) = resources.model.transport_envelope(params) {
            self.terminal_error |= !will_retry;
            say(resources, format!("{envelope}\n"))?;
        }
        Ok(())
    }
    /// A final turn can carry the only copy of the refusal.
    pub(super) fn failed_turn(&mut self, turn: &Value, resources: &ActorResources) -> Result<(), String> {
        use crate::provider_routes::codex_frame;
        if !self.terminal_error && turn["status"] == "failed"
            && (codex_frame::body_too_large(turn) || codex_frame::context_window_exceeded(turn))
        {
            let params = json!({"willRetry": false, "error": turn["error"],
                "status":turn["statusCode"], "code":turn["code"], "codexErrorInfo":turn["codexErrorInfo"]});
            // `onTransportError`: the reservation judges this frame as it does a native one.
            resources.model.observe_transport_frame(&json!({"codexError": params}));
            self.error(&params, resources)?;
        }
        Ok(())
    }

    pub(super) fn retired(&self, params: &Value) -> bool {
        self.continuation.retired(params)
    }
    pub(super) fn observe(&mut self, method: &str, params: &Value, thread: &str) {
        self.continuation.observe(method, params, thread);
    }
    /// `continueLocalTurn`: a turn that ended with its native plan unfinished
    /// is continued once per piece of progress; with none, the run ends.
    pub(super) fn continue_turn(&mut self, completed: &Value, turn: &str, blocked: bool) -> Continue {
        if blocked || self.transport_seen {
            return Continue::No;
        }
        let current = Some(turn).filter(|t| !t.is_empty());
        if self.continuation.take(completed, current, false) {
            return Continue::Start;
        }
        if self.continuation.stalled(completed, current) {
            return Continue::Stalled;
        }
        Continue::No
    }
}

/// A failed turn on a managed local engine, read for what it really was before
/// it is filed (`classifyCodexRunFailure`): the reservation holds the verdicts.
pub(super) fn classify(resources: &ActorResources, projector: &mut CodexEventAdapter, turn: &Value) {
    let message = crate::provider_routes::codex_frame::error_message(&json!({"error": turn["error"]})).unwrap_or_else(|| "codex_native_turn_failed".into());
    let active = projector.snapshot()["state"]["contextWindow"]["activeContextTokens"].as_u64();
    resources.model.classify_transport_failure(&message, active);
}

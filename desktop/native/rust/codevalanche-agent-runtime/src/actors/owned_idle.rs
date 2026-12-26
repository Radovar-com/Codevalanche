//! Conversation-owned containment after foreground delivery. No timers evict it.
use super::*;
use codevalanche_agent_process::{turn_processes::TurnBegan, AgentProcess, ProcessEvent};
use serde_json::json;
use std::{sync::atomic::Ordering, time::Duration};

/// Call after a successful completed turn, before disposing the AgentProcess.
/// Keep normal cleanup on every return, including a revoked credential.
pub(super) fn hold(
    resources: &ActorResources,
    inbox: &controls::ActorInbox,
    process: &mut AgentProcess,
    result: ActorResult,
) -> Result<(), String> {
    hold_inner(resources, inbox, result, &mut HeldProcess(process, false), false).map(|_| ())
}

/// A protocol owner that wraps its process can supply its own bounded idle poll.
/// Return false when the physical process has ended; never detach its custody.
pub(super) fn hold_with_poll(
    resources: &ActorResources,
    inbox: &controls::ActorInbox,
    result: ActorResult,
    poll: impl FnMut(Duration) -> bool,
) -> Result<(), String> {
    hold_inner(resources, inbox, result, &mut HeldPoll(poll), false).map(|_| ())
}

/// n10 NATIV / B2-stop4 (RV2b N1): the next turn of the same conversation in
/// the held CLI, as the native CLI takes the next message. `prompt` is the
/// protocol's own prompt (for ACP the `session/prompt` params).
pub struct TurnHandoff {
    pub resources: ActorResources,
    pub authority: Box<dyn super::parked::RetainedHandoffAuthority>,
    pub prompt: serde_json::Value,
    /// f96: the adopting run's own tools server, for an agent that was given
    /// the app's tools; the held session's earlier servers are routed to it.
    pub mcp: Option<super::mcp::McpOwner>,
}
pub(super) type HeldTurn = (Box<TurnHandoff>, std::sync::mpsc::SyncSender<ControlReply>);

/// As `hold`, but a `TurnHandoff` ends the hold and is returned with its
/// reply (the actor answers it once it has taken or refused the turn).
pub(super) fn hold_for_next_turn(
    resources: &ActorResources,
    inbox: &controls::ActorInbox,
    process: &mut AgentProcess,
    result: ActorResult,
) -> Result<Option<HeldTurn>, String> {
    hold_inner(resources, inbox, result, &mut HeldProcess(process, false), true)
}

fn hold_inner(
    resources: &ActorResources,
    inbox: &controls::ActorInbox,
    result: ActorResult,
    held_cli: &mut impl HeldCli,
    takes_turns: bool,
) -> Result<Option<HeldTurn>, String> {
    // n10 NATIV / B2-stop2 (native rule, no-kill rule): a Stop is the CLI's
    // own cancel, never the end of what the agent started. The containment
    // is held after a Stop as after an answer; only closing the agent ends it.
    if !resources.sink.retain_idle_process() || inbox.retire_requested() {
        return Ok(None);
    }
    let answer = result.answer.clone();
    // B2-stop3: a turn held after a Stop is not a complete answer, so the
    // run never resolves it as one.
    let complete = matches!(result.outcome, ActorOutcome::Completed);
    if complete {
        inbox.completed_answer.store(true, Ordering::Release);
    }
    resources.sink.result(result).map_err(|error| error.code)?;
    inbox.set_retained(true);
    let held = resources.sink
        .commit(json!({"kind":"actor_parked","taskCount":0,"answer":answer,"answerComplete":complete,"result":{"liveTasks":[]}}))
        .map_err(|error| error.code)
        .and_then(|_| wait_held(resources, inbox, held_cli, takes_turns));
    inbox.set_retained(false);
    held
}

fn wait_held(
    resources: &ActorResources,
    inbox: &controls::ActorInbox,
    held_cli: &mut impl HeldCli,
    takes_turns: bool,
) -> Result<Option<HeldTurn>, String> {
    let mut idle = super::idle_check::IdleCheck::default();
    while !inbox.retire_requested() {
        if let Err((_, error)) = idle.check_all(resources, &[], true) {
            // P13 (execuție 36): a failed check ends the CLI only (it takes
            // no more turns); what the agent left running stays until the
            // agent is closed.
            held_cli.end_cli();
            hold_until_closed(inbox, held_cli);
            return Err(error.code);
        }
        while let Ok(message) = inbox.commands.try_recv() {
            if let Err(error) = idle.wake_all(resources, &[]) {
                let _ = message.reply.try_send(ControlReply::Refused("retained_cli_check_failed".into()));
                held_cli.end_cli();
                hold_until_closed(inbox, held_cli);
                return Err(error.code);
            }
            match message.command {
                ControlCommand::TurnHandoff(turn) if takes_turns => return Ok(Some((turn, message.reply))),
                _ => { let _ = message.reply.try_send(ControlReply::NextTurn); }
            }
        }
        if !held_cli.poll(Duration::from_millis(25)) { break; }
        if held_cli.timed_out() { idle.timeout(); }
    }
    Ok(None)
}

/// B2-stop4 (RV1 F1, no-kill rule): a hand-off the actor refused leaves its
/// CLI held for the run that holds it, exactly as before the hand-off (the
/// runtime gives the CLI back to that run); nothing it started is ended.
/// Its turn's result was already given, so nothing is committed again.
pub(super) fn keep_holding(
    resources: &ActorResources,
    inbox: &controls::ActorInbox,
    process: &mut AgentProcess,
) -> Result<Option<HeldTurn>, String> {
    if !resources.sink.retain_idle_process() || inbox.retire_requested() {
        return Ok(None);
    }
    inbox.set_retained(true);
    let held = wait_held(resources, inbox, &mut HeldProcess(process, false), true);
    inbox.set_retained(false);
    held
}

/// n10 NATIV / B2-stop3 (native rule, no-kill rule): the person's Stop during
/// a one-shot CLI's turn ends only that CLI (as Ctrl+C in a terminal), never
/// what the agent started. Every event read meanwhile goes to `event`, so the
/// partial answer is kept. True once the CLI has ended; false when the
/// containment is not retained or the CLI did not end within `wait` (the
/// caller then keeps its old path).
pub(super) fn end_cli_only(
    process: &mut AgentProcess,
    wait: Duration,
    mut event: impl FnMut(ProcessEvent) -> Result<(), String>,
) -> Result<bool, String> {
    if process.child_exit_code().is_none() && !process.end_direct_child().unwrap_or(false) {
        return Ok(false);
    }
    let deadline = std::time::Instant::now() + wait;
    while process.child_exit_code().is_none() {
        if std::time::Instant::now() >= deadline {
            return Ok(false);
        }
        match process.recv_timeout(Duration::from_millis(10)) {
            // `Exit` is the helper itself ending (with its Job), not the
            // CLI: the direct child's end is `child_exit_code` (RV2b note 1).
            Ok(ProcessEvent::Exit(_)) => return Ok(false),
            Ok(other) => event(other)?,
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => return Ok(false),
        }
    }
    Ok(true)
}

/// Whether the agent left something running once its CLI ended: every member
/// other than the helper and the CLI. The CLI's console host ends just after
/// it, so a first count is asked again. `None`: the helper cannot say, so what
/// may be running is kept.
pub(super) fn leaves_running(mut count: impl FnMut(TurnBegan, Duration) -> std::io::Result<Option<(u32, u32)>>) -> bool {
    let until = std::time::Instant::now() + Duration::from_millis(500);
    loop {
        if matches!(count(TurnBegan::at(0), Duration::from_millis(500)), Ok(Some((_, 0)))) {
            return false;
        }
        if std::time::Instant::now() >= until {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// P13 (execuție 36): the containment of a held CLI whose check failed (its
/// account's key rotated, its grant ended) is kept until the agent is closed
/// (a Stop pressed on it, tab close, archive, revocation, app exit) or the
/// helper itself ends. It takes no turn:
/// every hand-off is refused, every other command waits for a next turn.
fn hold_until_closed(inbox: &controls::ActorInbox, held_cli: &mut impl HeldCli) {
    // Set before `retained`: the runtime never hands a turn to it, a next
    // message starts a new CLI beside it.
    inbox.set_cli_ended();
    inbox.set_retained(true);
    // A Stop pressed now (on the ended run) ends the Job too; one pressed
    // before the hold began was the turn's own.
    let stopped_before = inbox.stop_requested();
    while !inbox.retire_requested() && (stopped_before || !inbox.stop_requested()) {
        while let Ok(message) = inbox.commands.try_recv() {
            let reply = match message.command {
                ControlCommand::ClaudeHandoff(_) | ControlCommand::CodexHandoff(_) | ControlCommand::TurnHandoff(_) => {
                    ControlReply::Refused("retained_cli_check_failed".into())
                }
                _ => ControlReply::NextTurn,
            };
            let _ = message.reply.try_send(reply);
        }
        if !held_cli.poll(Duration::from_millis(25)) {
            break;
        }
    }
    inbox.set_retained(false);
}

/// The parked Claude CLI whose check failed: the CLI ends (it may start a turn
/// by itself, under a key that is no longer current); what the agent started
/// in the background keeps running in the Job until the agent is closed.
pub(super) fn hold_background_after_failed_check(inbox: &controls::ActorInbox, process: &mut AgentProcess) {
    let mut held = HeldProcess(process, false);
    held.end_cli();
    hold_until_closed(inbox, &mut held);
}

/// P13 (execuție 36): a turn that failed (its check, its connection, its
/// run) ended its CLI; what the agent started is held the same way.
pub(super) fn hold_after_failed_turn(inbox: &controls::ActorInbox, process: &mut AgentProcess) {
    hold_until_closed(inbox, &mut HeldProcess(process, false));
}

/// What a hold waits on: the contained CLI, read until the helper (with its
/// Job) ends, and how to end that CLI alone.
pub(super) trait HeldCli {
    /// False once the helper, and so the Job, has ended.
    fn poll(&mut self, wait: Duration) -> bool;
    fn timed_out(&self) -> bool { false }
    /// Ends the CLI only, never the Job (`end_cli_only`).
    fn end_cli(&mut self);
}
struct HeldProcess<'a>(&'a mut AgentProcess, bool);
impl HeldCli for HeldProcess<'_> {
    fn timed_out(&self) -> bool { self.1 }
    fn poll(&mut self, wait: Duration) -> bool {
        self.1 = false;
        match self.0.recv_timeout(wait) {
            Ok(ProcessEvent::Exit(_)) => false,
            Ok(_) => true,
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => { self.1 = true; true },
            Err(_) => false,
        }
    }
    fn end_cli(&mut self) {
        let _ = end_cli_only(self.0, Duration::from_secs(5), |_| Ok(()));
    }
}
/// A protocol owner that wraps its own process (DeepSeek's launcher) gives
/// only its poll; it has no separate CLI to end beside what it started.
struct HeldPoll<F>(F);
impl<F: FnMut(Duration) -> bool> HeldCli for HeldPoll<F> {
    fn poll(&mut self, wait: Duration) -> bool {
        (self.0)(wait)
    }
    fn end_cli(&mut self) {}
}

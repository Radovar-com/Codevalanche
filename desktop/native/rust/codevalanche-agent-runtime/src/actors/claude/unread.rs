//! A message the turn took and Claude has not read yet: "Send now" and the X beside it.
use super::*;

pub(super) fn handle(
    action: UnreadAction,
    message_id: &str,
    waiting: bool,
    runs_a_step: bool,
    reply: mpsc::SyncSender<ControlReply>,
    controls: &mut LiveControls,
    write: impl FnOnce(&Value) -> Result<(), String>,
) -> Result<(), String> {
    if !waiting {
        let _ = reply.try_send(ControlReply::Refused(withdraw::NOT_WAITING.into()));
        return Ok(());
    }
    match action {
        // Claude reads its line between two steps. The command it is running
        // moves to the background and goes on there, so that step ends now.
        // While it thinks or writes there is no step to end.
        UnreadAction::SendNow if !runs_a_step => controls.withdrawal.push(message_id, reply, write),
        UnreadAction::SendNow => write(&controls.begin("background_tasks", json!({}), reply)),
        UnreadAction::TakeBack => controls.withdrawal.ask(message_id, reply, write),
    }
}

/// The turn's answer was in and it only waited for the message that is now
/// back: no other frame comes to end it, so Claude is told that nothing follows.
/// The answer is whole: a clean exit completes the turn, as after a message whose
/// reading was never confirmed. A Stop ends the turn itself.
pub(super) fn close_answered_turn(ending: bool, collector: &mut Collector, process: &mut AgentProcess, live_input_open: &mut bool) {
    if !ending {
        collector.note_input_drained_after_missing_replay();
        *live_input_open = false;
        let _ = process.close_stdin();
    }
}

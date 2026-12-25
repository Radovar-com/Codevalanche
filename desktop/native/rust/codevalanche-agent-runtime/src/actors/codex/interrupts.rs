//! What the app-server answered to the interrupts of a Stop.
use super::Session;
use crate::actors::stop_id;

// An interrupt response can arrive while parked or on a newer turn.
// Only inspect already decoded responses for the exact interrupt IDs. Never
// pump the process, wait for an answer or infer refusal from session disposal.
#[derive(Default)]
pub(super) struct InterruptReplies(std::collections::VecDeque<(u64, stop_id::Trace)>);

impl InterruptReplies {
    /// No answer to an interrupt is still to come.
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn sent(&mut self, id: u64, trace: stop_id::Trace) {
        if self.0.len() == 8 {
            self.0.pop_front();
        }
        self.0.push_back((id, trace));
    }

    pub(super) fn observe(&mut self, session: &mut Session) {
        self.0.retain(|(id, trace)| {
            match session.take_response(*id) {
                None => return true,
                Some(Ok(_)) => trace.reply("codex", "turn/interrupt", "accepted"),
                Some(Err(e)) if e.code == "request_failed" => trace.reply("codex", "turn/interrupt", "refused"),
                Some(Err(_)) => {}
            }
            false
        });
    }
}

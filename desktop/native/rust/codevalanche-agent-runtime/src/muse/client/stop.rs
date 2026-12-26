use super::{Client, Kind};

impl Client {
    pub fn has_active_run(&self) -> bool {
        self.active.is_some()
    }

    pub(crate) fn stop_pending(&self) -> bool {
        self.has_active_run() || self.pending.values().any(|p| matches!(&p.kind, Kind::TurnCancel(..)))
    }

    /// The actor has observed a terminal turn and is adopting another owner.
    pub(crate) fn resume_after_stop(&mut self) -> bool {
        if self.closed || self.uncertain || self.stop_pending() {
            return false;
        }
        self.cancelled = false;
        true
    }
}

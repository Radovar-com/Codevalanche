use super::{Cancellation, Client};

impl Client {
    /// Only the owner of a retained session can start another turn after Stop.
    pub(crate) fn can_resume_after_stop(&self) -> bool {
        !self.closed && self.external_aborted && self.active.is_none()
            && self.pending_abort.is_none() && self.cancel_turn.is_none()
            && matches!(self.cancellation, Some(Cancellation::Done(Ok(()))))
    }

    pub(crate) fn resume_after_stop(&mut self) {
        debug_assert!(self.can_resume_after_stop());
        // Keep the generation fence for every callback of the cancelled prompt.
        self.cancellation = None;
        self.external_aborted = false;
        self.uncertain = false;
    }
}

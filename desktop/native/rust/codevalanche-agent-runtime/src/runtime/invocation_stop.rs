//! The person's Stop as the invocation gate asks for it while a run waits for
//! a CLI update (`isRunStopRequested`): recorded on the run's live owner, or
//! already journaled as the run's cancellation.
use super::NativeRuntime;
use crate::kernel::RunStatus;

impl NativeRuntime {
    pub fn stop_requested(&self, id: &str) -> bool {
        let recorded = self
            .owned
            .lock()
            .ok()
            .is_some_and(|runs| runs.get(id).is_some_and(|run| run.stop_requested.load(std::sync::atomic::Ordering::SeqCst)));
        recorded
            || self
                .state_unchecked(id)
                .is_ok_and(|state| RunStatus::read(state.logic_view()) == Some(RunStatus::Cancelled))
    }
}

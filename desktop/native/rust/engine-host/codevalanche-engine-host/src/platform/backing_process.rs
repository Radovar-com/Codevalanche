//! Backing-process lifetime ownership. Selection and native details live here.
#[cfg(unix)]
#[path = "backing_process_posix.rs"]
mod native;
#[cfg(not(unix))]
#[path = "backing_process_direct.rs"]
mod native;
pub(crate) use native::{
    cleanup, cleanup_on_drop, confirm_ready, dispatch, spawn, try_wait, BackingChild,
};

/// Guardian stdout carries control frames only. Both POSIX vendor streams
/// go to the guardian's diagnostic pipe; direct children have two pipes.
pub(crate) fn take_output(child: &mut BackingChild) -> (
    Option<std::process::ChildStderr>,
    Option<std::process::ChildStdout>,
) {
    #[cfg(unix)]
    let stdout = None;
    #[cfg(not(unix))]
    let stdout = child.stdout.take();
    (child.stderr.take(), stdout)
}

#[cfg(test)]
#[path = "backing_process_test_fixtures.rs"]
pub(crate) mod test_fixtures;

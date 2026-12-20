//! 1.1.70.4 Astra #8: what a launch does while another instance may own this
//! profile. The single-instance plugin hands a launch over only when it finds
//! the running instance's window; when the lock exists but that window is not
//! there yet (the first instance is still starting), the plugin let this launch
//! boot a second instance on the same profile. Pure: the Win32 reads and the
//! clock are passed in, so the rule is tested on every OS.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchOutcome {
    /// No other instance: boot as usual.
    Boot,
    /// The running instance's window is there: the plugin hands this launch over.
    HandOver,
    /// Another instance holds the profile and never showed its window in time:
    /// this launch exits rather than opening the same profile twice.
    ExitBusy,
}

pub fn settle_launch(
    lock_held: impl Fn() -> bool,
    window_found: impl Fn() -> bool,
    mut wait: impl FnMut() -> bool,
) -> LaunchOutcome {
    loop {
        if !lock_held() {
            return LaunchOutcome::Boot;
        }
        if window_found() {
            return LaunchOutcome::HandOver;
        }
        // `wait` sleeps one step and answers false once the time is up.
        if !wait() {
            return if lock_held() { LaunchOutcome::ExitBusy } else { LaunchOutcome::Boot };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn n10_r10_08_a_launch_never_boots_a_second_instance_on_a_held_profile() {
        assert_eq!(settle_launch(|| false, || false, || true), LaunchOutcome::Boot, "nobody else runs");
        assert_eq!(settle_launch(|| true, || true, || true), LaunchOutcome::HandOver, "the window is there");
        // The first instance is still starting: its window appears on the third look.
        let looks = Cell::new(0);
        assert_eq!(settle_launch(|| true, || { looks.set(looks.get() + 1); looks.get() >= 3 }, || true), LaunchOutcome::HandOver);
        // The lock is held and no window ever comes: exit, never a second instance.
        let steps = Cell::new(0);
        assert_eq!(settle_launch(|| true, || false, || { steps.set(steps.get() + 1); steps.get() < 5 }), LaunchOutcome::ExitBusy);
        // The other instance was closing: its lock goes away, this launch boots.
        let held = Cell::new(3);
        assert_eq!(settle_launch(|| { held.set(held.get() - 1); held.get() > 0 }, || false, || true), LaunchOutcome::Boot);
    }
}

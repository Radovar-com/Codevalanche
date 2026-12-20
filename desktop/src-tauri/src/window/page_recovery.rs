//! What the shell does when the process that draws the Studio page dies (28 Nov 2026).
//!
//! A white window is worse than any other outcome, so the page is loaded again by itself. A page
//! that keeps dying must not be reloaded forever, so the rule is bounded:
//!   - each death of the renderer is answered with ONE reload, never a retry loop;
//!   - at most `RELOADS` reloads in any `WINDOW`;
//!   - a death past that shows the stopped page, which says what happened in the reader's
//!     language and offers one control: restart Codevalanche.
//!
//! Nothing here touches the person's work: the composer's draft is already saved as it is typed,
//! and a run in progress is picked up from its journal when the page loads, as at a start.
use std::time::{Duration, Instant};

/// Reloads allowed within `WINDOW`.
pub(crate) const RELOADS: usize = 2;
pub(crate) const WINDOW: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum Recovery {
    /// Load the Studio page again.
    Reload,
    /// Stop reloading: show the stopped page with its restart control.
    ShowStopped,
}

/// When the page was reloaded, newest last. Only the reloads inside the window count.
#[derive(Default)]
pub(crate) struct ReloadHistory {
    reloads: Vec<Instant>,
}

impl ReloadHistory {
    /// The answer to one death of the renderer at `now`. A `Reload` answer is recorded.
    pub(crate) fn on_renderer_gone(&mut self, now: Instant) -> Recovery {
        self.reloads.retain(|at| now.duration_since(*at) < WINDOW);
        if self.reloads.len() >= RELOADS {
            return Recovery::ShowStopped;
        }
        self.reloads.push(now);
        Recovery::Reload
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_deaths_in_ten_minutes_are_reloaded_and_the_third_shows_the_stopped_page() {
        let start = Instant::now();
        let at = |seconds: u64| start + Duration::from_secs(seconds);
        let mut history = ReloadHistory::default();
        assert_eq!(history.on_renderer_gone(at(0)), Recovery::Reload);
        assert_eq!(history.on_renderer_gone(at(60)), Recovery::Reload);
        assert_eq!(history.on_renderer_gone(at(120)), Recovery::ShowStopped);
        // Asking again changes nothing: the stopped page stays the answer while the window holds.
        assert_eq!(history.on_renderer_gone(at(130)), Recovery::ShowStopped);
    }

    #[test]
    fn a_death_long_after_the_last_ones_is_reloaded_again() {
        let start = Instant::now();
        let at = |seconds: u64| start + Duration::from_secs(seconds);
        let mut history = ReloadHistory::default();
        assert_eq!(history.on_renderer_gone(at(0)), Recovery::Reload);
        assert_eq!(history.on_renderer_gone(at(30)), Recovery::Reload);
        // Ten minutes after the FIRST reload it leaves the window; one slot is free again.
        assert_eq!(history.on_renderer_gone(at(601)), Recovery::Reload);
        // The reload at 30 s is still inside the window, with the one at 601 s: two again.
        assert_eq!(history.on_renderer_gone(at(610)), Recovery::ShowStopped);
        // Once both have left the window, the page is reloaded again.
        assert_eq!(history.on_renderer_gone(at(601 + 601)), Recovery::Reload);
    }
}

//! Safe Reset moves the journal's folder away, and Windows refuses to move a
//! folder while one inside it is watched. The watches are let go for that long.
use super::{ProjectWatches, StateNotifications, TreeWatch, WatchEntry};
use std::{sync::{Condvar, Mutex}, time::Duration};

#[derive(Default, Clone, Copy, PartialEq)]
enum Watching {
    #[default]
    On,
    /// Asked for; the watcher's next round does it.
    LettingGo,
    Off,
    /// Allowed again; the watcher's next round starts the watches.
    Resuming,
}

#[derive(Default)]
pub(super) struct Folders {
    state: Mutex<Watching>,
    let_go: Condvar,
}

impl Folders {
    /// The watcher's part, before each round: whether to look at nothing.
    pub(super) fn let_go(&self, watches: &mut [WatchEntry], projects: &mut ProjectWatches) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        match *state {
            Watching::On => false,
            Watching::Off => true,
            Watching::LettingGo => {
                watches.iter_mut().for_each(|entry| entry.tree = None);
                *projects = ProjectWatches::new();
                *state = Watching::Off;
                self.let_go.notify_all();
                true
            }
            Watching::Resuming => {
                // A new watch walks its tree first, so what changed meanwhile is announced.
                for entry in watches.iter_mut().filter(|entry| entry.spec.recursive && entry.tree.is_none()) {
                    entry.tree = Some(TreeWatch::new(entry.spec.path.clone()));
                }
                *state = Watching::On;
                false
            }
        }
    }
}

impl StateNotifications {
    /// Watches no folder and reads none until [`Self::watch_folders`]; open
    /// streams stay open. False when the watcher did not get to it in time.
    pub fn let_folders_go(&self, within: Duration) -> bool {
        let mut state = self.folders.state.lock().unwrap_or_else(|p| p.into_inner());
        if *state != Watching::Off { *state = Watching::LettingGo }
        let (state, _) = self.folders.let_go
            .wait_timeout_while(state, within, |state| *state == Watching::LettingGo)
            .unwrap_or_else(|p| p.into_inner());
        *state == Watching::Off
    }
    pub fn watch_folders(&self) {
        let mut state = self.folders.state.lock().unwrap_or_else(|p| p.into_inner());
        if *state != Watching::On { *state = Watching::Resuming }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, thread, time::Instant};

    fn until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !done() {
            assert!(Instant::now() < deadline, "{what}");
            thread::yield_now();
        }
    }

    /// 23 Dec 2026: on every used profile Safe Reset was refused with "access
    /// denied", because the app itself watched `steer-receipts-v1`.
    #[test]
    fn the_journal_with_receipts_can_be_moved_once_its_folders_are_let_go() {
        let fixture = tempfile::tempdir().unwrap();
        let (journal, away) = (fixture.path().join("agent"), fixture.path().join("away"));
        let receipt = journal.join("steer-receipts-v1").join("one").join("receipt.json");
        fs::create_dir_all(receipt.parent().unwrap()).unwrap();
        fs::write(&receipt, b"{}").unwrap();
        let broker = super::super::native_profile(fixture.path());
        until("the watcher never looked at the folders", || broker.tree_walks() > 0);

        assert!(broker.let_folders_go(Duration::from_secs(5)));
        // Windows closes a watch a moment after it is let go.
        until("the folder is still held", || fs::rename(&journal, &away).is_ok());
        let (walks, versions) = (broker.tree_walks(), broker.versions());
        assert!(versions.is_some(), "the page's stream stays open");
        assert!(broker.let_folders_go(Duration::ZERO), "asking twice changes nothing");

        // Refused after all: the folder is back, with something new in it.
        fs::rename(&away, &journal).unwrap();
        fs::write(&receipt, b"{ }").unwrap();
        assert_eq!((broker.tree_walks(), broker.versions()), (walks, versions));
        broker.watch_folders();
        until("what changed meanwhile was not announced", || broker.versions().unwrap()[3] > versions.unwrap()[3]);
        let seen = broker.versions().unwrap()[3];
        fs::write(&receipt, b"{  }").unwrap();
        until("a later change was not announced", || broker.versions().unwrap()[3] > seen);
    }
}

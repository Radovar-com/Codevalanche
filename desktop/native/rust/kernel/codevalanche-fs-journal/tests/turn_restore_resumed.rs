//! An Undo or Redo whose app died halfway: the next turn, or the same Undo
//! asked again, takes it to its end, and an edit made meanwhile is kept.
use std::collections::BTreeSet;
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use codevalanche_fs_journal::turn::{TurnObserver, TurnRecord, TurnStatus, TurnStore};

struct Folder(PathBuf);
impl Folder {
    fn new(label: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let serial = NEXT.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir().join(format!("cv-resumed-{label}-{}-{serial}", std::process::id()));
        fs::create_dir_all(base.join("proiect")).unwrap();
        Self(base)
    }
    fn at(&self, path: &str) -> PathBuf {
        self.0.join("proiect").join(path)
    }
    fn text(&self, path: &str) -> Option<String> {
        fs::read_to_string(self.at(path)).ok()
    }
    fn store(&self) -> TurnStore {
        TurnStore::open(&self.0.join("proiect"), &self.0.join("state")).unwrap()
    }
    /// Six changed files, one new folder with two files, one deleted file.
    fn turn(&self) -> TurnRecord {
        for i in 0..6 {
            fs::write(self.at(&format!("f{i}.txt")), format!("vechi {i}")).unwrap();
        }
        fs::write(self.at("sters.txt"), "vechi").unwrap();
        let store = self.store();
        store.begin("turn", 1).unwrap();
        for i in 0..6 {
            fs::write(self.at(&format!("f{i}.txt")), format!("nou {i}")).unwrap();
        }
        fs::remove_file(self.at("sters.txt")).unwrap();
        fs::create_dir(self.at("dosar")).unwrap();
        fs::write(self.at("dosar/a.txt"), "nou a").unwrap();
        fs::write(self.at("dosar/b.txt"), "nou b").unwrap();
        store.finish("turn", 2).unwrap()
    }
    fn stopped(&self, act: impl Fn(&TurnStore), at: &'static str) {
        let mut store = self.store();
        store.set_observer(Some(TurnObserver::new(move |point| {
            assert!(!point.starts_with(at), "simulated crash");
        })));
        assert!(catch_unwind(AssertUnwindSafe(|| act(&store))).is_err(), "never reached {at}");
    }
    fn all_old(&self) {
        for i in 0..6 {
            assert_eq!(self.text(&format!("f{i}.txt")).as_deref(), Some(&*format!("vechi {i}")));
        }
        assert_eq!(self.text("sters.txt").as_deref(), Some("vechi"));
        assert!(!self.at("dosar").exists());
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn undo(store: &TurnStore) {
    store.undo("turn", 3).unwrap();
}
const POINTS: [&str; 5] = [
    "restore:intent-durable",
    "restore:remove:f3.txt",
    "restore:remove:dosar",
    "restore:publish:f2.txt",
    "restore:manifest-durable",
];

#[test]
fn the_next_turn_finishes_an_interrupted_undo_instead_of_being_refused() {
    for point in POINTS {
        let folder = Folder::new("next");
        folder.turn();
        folder.stopped(undo, point);
        let store = folder.store();
        assert!(store.restore_pending("turn").unwrap(), "{point}");
        assert!(!store.restore_pending("another").unwrap());
        store.begin("next", 4).unwrap();
        folder.all_old();
        assert!(!store.restore_pending("turn").unwrap());
        assert_eq!(store.record("turn").unwrap().unwrap().status, TurnStatus::Undone);
        fs::write(folder.at("f0.txt"), "tura noua").unwrap();
        let next = store.finish("next", 5).unwrap();
        // What the Undo put back is not counted as the new turn's work.
        assert_eq!(next.changes.iter().map(|c| c.path.clone()).collect::<Vec<_>>(), [Path::new("f0.txt")]);
    }
}

#[test]
fn undo_asked_again_ends_the_interrupted_one_and_says_so() {
    for point in POINTS {
        let folder = Folder::new("again");
        folder.turn();
        folder.stopped(undo, point);
        assert_eq!(folder.store().undo("turn", 4).unwrap().status, TurnStatus::Undone);
        folder.all_old();
        assert_eq!(folder.store().redo("turn", 5).unwrap().status, TurnStatus::Complete);
        assert_eq!(folder.text("f5.txt").as_deref(), Some("nou 5"));
        assert!(!folder.at("sters.txt").exists());
    }
}

#[test]
fn an_edit_made_after_the_crash_is_kept_and_the_rest_goes_back() {
    for point in POINTS {
        let folder = Folder::new("edit");
        folder.turn();
        folder.stopped(undo, point);
        fs::write(folder.at("f3.txt"), "scris de om").unwrap();
        let store = folder.store();
        store.begin("next", 4).unwrap();
        assert_eq!(folder.text("f3.txt").as_deref(), Some("scris de om"), "{point}");
        assert_eq!(folder.text("f2.txt").as_deref(), Some("vechi 2"));
        assert_eq!(folder.text("sters.txt").as_deref(), Some("vechi"));
        assert!(!folder.at("dosar").exists());
        let turn = store.record("turn").unwrap().unwrap();
        assert_eq!(turn.status, TurnStatus::Undone);
        if point != "restore:manifest-durable" {
            assert!(!turn.undone_selection.contains(Path::new("f3.txt")));
            assert!(turn.undone_selection.contains(Path::new("f2.txt")));
        }
    }
}

#[test]
fn a_new_folder_the_person_worked_in_after_the_crash_stays_with_their_file() {
    for (file, mine) in [("dosar/a.txt", "scris de om"), ("dosar/al-meu.txt", "al meu")] {
        let folder = Folder::new("folder");
        folder.turn();
        folder.stopped(undo, "restore:intent-durable");
        fs::write(folder.at(file), mine).unwrap();
        folder.store().begin("next", 4).unwrap();
        assert_eq!(folder.text(file).as_deref(), Some(mine));
        assert!(!folder.at("dosar/b.txt").exists());
        assert_eq!(folder.text("f1.txt").as_deref(), Some("vechi 1"));
    }
}

#[test]
fn a_file_put_where_a_folder_was_to_come_back_stays() {
    let folder = Folder::new("place");
    fs::create_dir(folder.at("vechi")).unwrap();
    fs::write(folder.at("vechi/x.txt"), "x").unwrap();
    fs::write(folder.at("alt.txt"), "vechi").unwrap();
    let store = folder.store();
    store.begin("turn", 1).unwrap();
    fs::remove_dir_all(folder.at("vechi")).unwrap();
    fs::write(folder.at("alt.txt"), "nou").unwrap();
    store.finish("turn", 2).unwrap();
    folder.stopped(undo, "restore:intent-durable");
    fs::write(folder.at("vechi"), "un fisier al omului").unwrap();
    folder.store().begin("next", 4).unwrap();
    assert_eq!(folder.text("vechi").as_deref(), Some("un fisier al omului"));
    assert_eq!(folder.text("alt.txt").as_deref(), Some("vechi"));
}

#[test]
fn when_every_file_was_edited_after_the_crash_nothing_counts_as_undone() {
    let folder = Folder::new("all");
    fs::write(folder.at("unul.txt"), "vechi").unwrap();
    let store = folder.store();
    store.begin("turn", 1).unwrap();
    fs::write(folder.at("unul.txt"), "nou").unwrap();
    store.finish("turn", 2).unwrap();
    folder.stopped(undo, "restore:intent-durable");
    fs::write(folder.at("unul.txt"), "scris de om").unwrap();
    let store = folder.store();
    store.begin("next", 4).unwrap();
    assert_eq!(folder.text("unul.txt").as_deref(), Some("scris de om"));
    let turn = store.record("turn").unwrap().unwrap();
    assert_eq!((turn.status, turn.undone_selection), (TurnStatus::Complete, BTreeSet::new()));
}

#[test]
fn an_interrupted_redo_also_ends_and_keeps_a_later_edit() {
    let folder = Folder::new("redo");
    folder.turn();
    folder.store().undo("turn", 3).unwrap();
    folder.stopped(|store| drop(store.redo("turn", 4).unwrap()), "restore:publish:f2.txt");
    fs::write(folder.at("f4.txt"), "scris de om").unwrap();
    folder.store().begin("next", 5).unwrap();
    assert_eq!(folder.text("f4.txt").as_deref(), Some("scris de om"));
    assert_eq!(folder.text("f5.txt").as_deref(), Some("nou 5"));
    assert_eq!(folder.text("dosar/b.txt").as_deref(), Some("nou b"));
    assert_eq!(folder.store().record("turn").unwrap().unwrap().status, TurnStatus::Complete);
}

#[test]
fn redo_brings_back_all_that_the_resumed_undo_took_away() {
    for (file, mine) in [("f3.txt", "scris de om"), ("dosar/al-meu.txt", "al meu")] {
        let folder = Folder::new("redo-kept");
        folder.turn();
        folder.stopped(undo, "restore:publish:f2.txt");
        fs::create_dir_all(folder.at(file).parent().unwrap()).unwrap();
        fs::write(folder.at(file), mine).unwrap();
        let store = folder.store();
        store.settle_interrupted_restore(4).unwrap();
        assert_eq!(folder.text("f2.txt").as_deref(), Some("vechi 2"));
        assert_eq!(store.redo("turn", 5).unwrap().status, TurnStatus::Complete);
        assert_eq!(folder.text(file).as_deref(), Some(mine));
        assert_eq!(folder.text("f2.txt").as_deref(), Some("nou 2"));
        assert_eq!(folder.text("dosar/a.txt").as_deref(), Some("nou a"));
        assert_eq!(folder.text("dosar/b.txt").as_deref(), Some("nou b"));
        assert!(!folder.at("sters.txt").exists());
    }
}

#[test]
fn a_turn_whose_undo_was_just_ended_is_not_opened_again() {
    let folder = Folder::new("same");
    folder.turn();
    folder.stopped(undo, "restore:publish:f2.txt");
    let store = folder.store();
    assert!(store.begin("turn", 4).is_err());
    folder.all_old();
    assert_eq!(store.redo("turn", 5).unwrap().changes.len(), 10);
    assert_eq!(folder.text("f2.txt").as_deref(), Some("nou 2"));
}

#[test]
fn a_renamed_file_edited_after_the_crash_stays_one_file() {
    let folder = Folder::new("rename");
    fs::write(folder.at("a.txt"), "acelasi continut").unwrap();
    fs::write(folder.at("alt.txt"), "vechi").unwrap();
    let store = folder.store();
    store.begin("turn", 1).unwrap();
    fs::rename(folder.at("a.txt"), folder.at("b.txt")).unwrap();
    fs::write(folder.at("alt.txt"), "nou").unwrap();
    store.finish("turn", 2).unwrap();
    folder.stopped(undo, "restore:intent-durable");
    fs::write(folder.at("b.txt"), "scris de om").unwrap();
    folder.store().begin("next", 4).unwrap();
    assert_eq!(folder.text("b.txt").as_deref(), Some("scris de om"));
    assert!(!folder.at("a.txt").exists());
    assert_eq!(folder.text("alt.txt").as_deref(), Some("vechi"));
}
/// Killed after the Undo was written down as done and before its note went away: what the person
/// did since, even back to the agent's own words or a file removed again, is theirs.
#[test]
fn an_undo_already_written_down_as_done_is_not_done_again_over_the_person() {
    for asked_again in [false, true] {
        let folder = Folder::new("done");
        folder.turn();
        folder.stopped(undo, "restore:manifest-durable");
        folder.all_old();
        fs::write(folder.at("f0.txt"), "nou 0").unwrap();
        fs::remove_file(folder.at("f1.txt")).unwrap();
        let store = folder.store();
        if asked_again {
            assert_eq!(store.undo("turn", 4).unwrap().status, TurnStatus::Undone);
        } else {
            store.begin("next", 4).unwrap();
        }
        assert_eq!((folder.text("f0.txt").as_deref(), folder.text("f1.txt")), (Some("nou 0"), None));
        assert!(!store.restore_pending("turn").unwrap());
        assert_eq!(store.record("turn").unwrap().unwrap().status, TurnStatus::Undone);
    }
}

//! The app was killed while an agent worked, and the person went on in the folder: neither Restore
//! nor any Undo may take back what cannot be told to be the agent's.
use codevalanche_fs_journal::turn::{TurnRecord, TurnStatus, TurnStore};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
struct F {
    base: PathBuf,
    store: TurnStore,
    sign: i64,
}
fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}
/// Until the disk stamps a new file later than this moment: it counts time in steps.
fn tick() {
    let (started, folder) = (now(), std::env::temp_dir().join(format!("turn-tick-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst))));
    fs::create_dir(&folder).unwrap();
    let stamped = |n: u32| {
        let file = folder.join(n.to_string());
        fs::write(&file, "").unwrap();
        fs::metadata(file).unwrap().modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
    };
    assert!((0..1_000_000).any(|n| stamped(n) > started + 1), "the disk's clock stands still");
    fs::remove_dir_all(folder).unwrap();
}
impl F {
    /// The agent changed `agent.txt`, made `made/by-agent.txt` and removed `gone.txt`; then the app was killed.
    fn crashed() -> Self {
        let base = std::env::temp_dir().join(format!("turn-crashed-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        let root = base.join("root");
        fs::create_dir_all(root.join("docs")).unwrap();
        for name in ["agent.txt", "other.txt", "docs/gone.txt"] {
            fs::write(root.join(name), "before").unwrap();
        }
        let store = TurnStore::open(&root, &base.join("state")).unwrap();
        tick();
        store.begin_with_owner("crashed", now(), 0).unwrap();
        tick();
        fs::write(root.join("agent.txt"), "agent").unwrap();
        fs::create_dir(root.join("made")).unwrap();
        fs::write(root.join("made/by-agent.txt"), "agent").unwrap();
        fs::remove_file(root.join("docs/gone.txt")).unwrap();
        tick();
        let sign = now();
        tick();
        Self { base, store, sign }
    }
    fn at(&self, name: &str) -> PathBuf {
        self.base.join("root").join(name)
    }
    fn text(&self, name: &str) -> Option<String> {
        fs::read_to_string(self.at(name)).ok()
    }
    fn turn(&self) -> TurnRecord {
        self.store.record("crashed").unwrap().unwrap()
    }
    fn restore(&self, sign: Option<i64>) -> TurnRecord {
        self.store.recover_turn(&self.turn(), now(), true, sign).unwrap()
    }
}
impl Drop for F {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}
fn paths(names: &[&str]) -> Vec<PathBuf> {
    names.iter().map(PathBuf::from).collect()
}

#[test]
fn restore_takes_back_the_agents_files_and_redo_returns_them() {
    let f = F::crashed();
    let turn = f.restore(Some(f.sign));
    assert_eq!((turn.status, turn.kept.len()), (TurnStatus::Undone, 0));
    assert_eq!((f.text("agent.txt").as_deref(), f.text("docs/gone.txt").as_deref()), (Some("before"), Some("before")));
    assert!(!f.at("made").exists());
    f.store.redo("crashed", now()).unwrap();
    assert_eq!((f.text("agent.txt").as_deref(), f.text("docs/gone.txt")), (Some("agent"), None));
    assert_eq!(f.text("made/by-agent.txt").as_deref(), Some("agent"));
}

#[test]
fn what_the_person_wrote_after_the_crash_stays_and_is_named() {
    for restore in [true, false] {
        let f = F::crashed();
        fs::write(f.at("other.txt"), "person").unwrap();
        fs::write(f.at("notes.txt"), "person").unwrap();
        let turn = if restore {
            f.restore(Some(f.sign))
        } else {
            // The next message closes the turn; Undo comes later.
            f.store.close_crashed(&f.turn(), now(), Some(f.sign)).unwrap();
            f.store.undo("crashed", now()).unwrap()
        };
        assert_eq!(turn.status, TurnStatus::Undone);
        assert_eq!((f.text("other.txt").as_deref(), f.text("notes.txt").as_deref()), (Some("person"), Some("person")));
        assert_eq!(f.text("agent.txt").as_deref(), Some("before"), "the agent's own change still goes back");
        assert!(turn.kept.contains(&"other.txt".into()) && turn.kept.contains(&"notes.txt".into()), "{:?}", turn.kept);
        assert!(!turn.kept.contains(&"agent.txt".into()));
        f.store.redo("crashed", now()).unwrap();
        assert_eq!((f.text("other.txt").as_deref(), f.text("notes.txt").as_deref()), (Some("person"), Some("person")));
        assert_eq!(f.text("agent.txt").as_deref(), Some("agent"));
    }
}

#[test]
fn a_file_the_agent_and_then_the_person_changed_stays_as_the_person_left_it() {
    let f = F::crashed();
    fs::write(f.at("agent.txt"), "agent and person").unwrap();
    fs::write(f.at("made/note.txt"), "person").unwrap();
    let turn = f.restore(Some(f.sign));
    assert_eq!(f.text("agent.txt").as_deref(), Some("agent and person"));
    // The folder the agent made holds the person's file: it stays whole.
    assert_eq!(f.text("made/note.txt").as_deref(), Some("person"));
    assert_eq!(f.text("made/by-agent.txt").as_deref(), Some("agent"));
    assert_eq!(turn.kept, paths(&["agent.txt", "made/by-agent.txt", "made/note.txt"]));
    assert_eq!(f.text("docs/gone.txt").as_deref(), Some("before"));
}

#[test]
fn a_file_the_person_removed_or_renamed_after_the_crash_does_not_come_back() {
    let f = F::crashed();
    fs::remove_file(f.at("other.txt")).unwrap();
    let turn = f.restore(Some(f.sign));
    assert!(!f.at("other.txt").exists());
    assert!(turn.kept.contains(&"other.txt".into()), "{:?}", turn.kept);

    let f = F::crashed();
    fs::rename(f.at("other.txt"), f.at("renamed.txt")).unwrap();
    let turn = f.restore(Some(f.sign));
    assert_eq!((f.text("renamed.txt").as_deref(), f.at("other.txt").exists()), (Some("before"), false));
    assert!(turn.kept.contains(&"other.txt".into()) && turn.kept.contains(&"renamed.txt".into()), "{:?}", turn.kept);
}

#[test]
fn an_old_file_moved_in_after_the_crash_stays() {
    let outside = |f: &F| f.base.join("outside.txt");
    let f = F::crashed();
    // Written while the agent worked, elsewhere; its date comes along.
    let file = fs::File::create(outside(&f)).unwrap();
    file.set_modified(UNIX_EPOCH + Duration::from_millis(f.sign as u64 - 30)).unwrap();
    drop(file);
    fs::rename(outside(&f), f.at("moved.txt")).unwrap();
    let turn = f.restore(Some(f.sign));
    assert!(f.at("moved.txt").exists());
    assert!(turn.kept.contains(&"moved.txt".into()), "{:?}", turn.kept);
}

#[test]
fn a_document_prepared_during_the_turn_but_saved_over_an_existing_file_after_it_stays() {
    let f = F::crashed();
    let draft = f.base.join("draft.txt");
    fs::write(&draft, "saved by the editor\r\n").unwrap();
    tick();
    let last_sign = now();
    tick();
    fs::rename(draft, f.at("other.txt")).unwrap();
    let turn = f.restore(Some(last_sign));
    assert_eq!(f.text("other.txt").as_deref(), Some("saved by the editor\r\n"));
    assert!(turn.kept.contains(&PathBuf::from("other.txt")));
    assert_eq!(f.text("agent.txt").as_deref(), Some("before"));
    f.store.redo("crashed", now()).unwrap();
    assert_eq!(f.text("other.txt").as_deref(), Some("saved by the editor\r\n"));
    assert_eq!(f.text("agent.txt").as_deref(), Some("agent"));
}

#[test]
fn without_a_sure_time_nothing_is_taken_back() {
    // Nobody can say when the agent was last heard, or the clock went back since.
    for sign in [None, Some(now() + 3_600_000)] {
        let f = F::crashed();
        let turn = f.restore(sign);
        assert_eq!((turn.status, turn.changes.len()), (TurnStatus::Complete, 0));
        assert_eq!((f.text("agent.txt").as_deref(), f.text("docs/gone.txt")), (Some("agent"), None));
        assert_eq!(turn.kept, paths(&["agent.txt", "docs/gone.txt", "made/by-agent.txt"]));
    }
}

#[test]
fn closing_a_crashed_turn_before_another_undo_changes_only_that_other_turn() {
    let f = F::crashed();
    // An older turn that ended as it should.
    f.store.close_crashed(&f.turn(), now(), Some(f.sign)).unwrap();
    f.store.begin("a", now()).unwrap();
    fs::write(f.at("a.txt"), "a").unwrap();
    f.store.finish("a", now()).unwrap();
    f.store.begin_with_owner("b", now(), 0).unwrap();
    fs::write(f.at("b.txt"), "b").unwrap();
    fs::write(f.at("notes.txt"), "person").unwrap();
    let b = f.store.record("b").unwrap().unwrap();
    f.store.settle_crashed(&b, now(), Some(f.sign)).unwrap();
    f.store.undo("a", now()).unwrap();
    assert!(!f.at("a.txt").exists());
    assert_eq!((f.text("b.txt").as_deref(), f.text("notes.txt").as_deref()), (Some("b"), Some("person")));
    assert_eq!(f.text("agent.txt").as_deref(), Some("agent"));
    assert!(Path::new(&f.at("made/by-agent.txt")).exists());
}

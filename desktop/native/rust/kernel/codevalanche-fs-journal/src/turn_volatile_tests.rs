//! 26 Dec 2026, read in the code: a busy `Notes` that came back as `notes` was the agent's, and
//! Undo deleted what the person had put in it. Runs with the comparison of Windows everywhere.
use super::*;
use crate::turn::{TurnObserver, TurnStore};
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};

struct Folder(PathBuf);
impl Folder {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir().join(format!("cv-turn-case-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(base.join("root")).unwrap();
        CASE_IS_IGNORED.with(|ignored| ignored.set(true));
        Self(base)
    }
    fn at(&self, path: &str) -> PathBuf {
        self.0.join("root").join(path)
    }
    fn text(&self, path: &str) -> String {
        fs::read_to_string(self.at(path)).unwrap_or_else(|error| error.kind().to_string())
    }
    fn store(&self) -> TurnStore {
        TurnStore::open(&self.0.join("root"), &self.0.join("state")).unwrap()
    }
    /// `Notes` leaves between the two opening passes and returns as a folder `notes` after them.
    fn begin(&self) {
        fs::write(self.at("Notes"), "early").unwrap();
        fs::write(self.at("a.txt"), "before").unwrap();
        let mut store = self.store();
        let root = self.0.join("root");
        store.set_observer(Some(TurnObserver::new(move |step| match step {
            "capture:first-pass" => fs::remove_file(root.join("Notes")).unwrap(),
            "capture:verified" => {
                fs::create_dir(root.join("notes")).unwrap();
                fs::write(root.join("notes/human.txt"), "keep").unwrap();
            }
            _ => {}
        })));
        store.begin("turn", 1).unwrap();
        fs::write(self.at("a.txt"), "agent").unwrap();
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        CASE_IS_IGNORED.with(|ignored| ignored.set(false));
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_busy_name_that_returns_in_another_case_stays_out_of_undo() {
    let folder = Folder::new();
    folder.begin();
    let record = folder.store().finish("turn", 2).unwrap();
    assert_eq!(record.changes.iter().map(|change| change.path.as_path()).collect::<Vec<_>>(), [Path::new("a.txt")]);
    folder.store().undo("turn", 3).unwrap();
    assert_eq!([folder.text("a.txt"), folder.text("notes/human.txt")], ["before", "keep"]);
    folder.store().redo("turn", 4).unwrap();
    assert_eq!([folder.text("a.txt"), folder.text("notes/human.txt")], ["agent", "keep"]);
}

/// The app before this repair wrote the note of an Undo and died; this one takes it to its end.
#[test]
fn an_undo_an_older_version_left_halfway_leaves_that_name_alone_too() {
    let folder = Folder::new();
    folder.begin();
    CASE_IS_IGNORED.with(|ignored| ignored.set(false));
    folder.store().finish("turn", 2).unwrap();
    let mut store = folder.store();
    store.set_observer(Some(TurnObserver::new(|step| assert_ne!(step, "restore:intent-durable", "simulated crash"))));
    assert!(catch_unwind(AssertUnwindSafe(|| store.undo("turn", 3))).is_err());
    drop(store);
    CASE_IS_IGNORED.with(|ignored| ignored.set(true));
    folder.store().settle_interrupted_restore(4).unwrap();
    assert_eq!([folder.text("a.txt"), folder.text("notes/human.txt")], ["before", "keep"]);
}

#[test]
fn only_names_the_volume_takes_as_one_are_one() {
    for (one, other) in [("Straße", "STRASSE"), ("ﬃ", "FFI"), ("Σ", "ς"), ("I", "ı"), ("ſ", "S"), ("Notes", "Notes-old")] {
        assert_ne!(key(Path::new(one)), key(Path::new(other)), "{one} and {other}");
    }
    for (one, other) in [("Notes", "nOTES"), ("ÉTAT", "état"), ("Σ", "σ"), ("ȘTIRI", "știri")] {
        assert_eq!(key(Path::new(one)), key(Path::new(other)), "{one} and {other}");
    }
}

#[test]
fn the_names_are_kept_on_disk_as_they_were_read() {
    let _folder = Folder::new();
    let written = br#"["Dir/\u00c9tat","Notes"]"#;
    let mut busy: Volatile = serde_json::from_slice(written).unwrap();
    assert!(busy.covers(Path::new("dir/état/a")) && !busy.covers(Path::new("dir")));
    assert_eq!(serde_json::to_string(&busy).unwrap(), r#"["Dir/État","Notes"]"#);
    busy.insert("Later".into());
    assert!(busy.covers(Path::new("later")));
    busy.extend([PathBuf::from("More")]);
    assert!(busy.covers(Path::new("more/nested")));
    CASE_IS_IGNORED.with(|ignored| ignored.set(false));
    assert_eq!(busy.covers(Path::new("later")), cfg!(windows), "elsewhere they are two files");
}

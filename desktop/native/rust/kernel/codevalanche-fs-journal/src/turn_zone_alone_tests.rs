//! n11696 (Maintainer's re-grade on 1.1.69.5): Undo of a new file an agent wrote in
//! its zone of a large shared folder. The Creator folder is too large for a
//! turn's opening snapshot, and a zone turn still stamped every file outside
//! its zone, so it hit the same limit and the agent ran with no Undo at all.
//! A zone turn that does not watch the rest of the folder walks only the
//! zone and the folders above it; its Undo removes a file that did not exist.
use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT: AtomicU64 = AtomicU64::new(0);
struct Fixture {
    base: PathBuf,
    root: PathBuf,
    state: PathBuf,
}
impl Fixture {
    /// A folder with more entries outside the zone than the walk may visit.
    fn large() -> Self {
        let base = std::env::temp_dir().join(format!("cv-turn-zone-alone-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let root = base.join("workspace");
        let state = base.join("profile");
        fs::create_dir_all(root.join("_build/lab-undo")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        for n in 0..80 {
            fs::write(root.join(format!("node_modules/m{n}.js")), b"x").unwrap();
        }
        fs::write(root.join("_build/lab-undo/kept.txt"), b"kept").unwrap();
        Self { base, root, state }
    }
    fn store(&self) -> TurnStore {
        let mut store = TurnStore::open(&self.root, &self.state).unwrap();
        store.limits.max_walk_entries = 40;
        store
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

#[test]
fn n11696_a_zone_turn_in_a_folder_too_large_to_stamp_still_undoes_a_new_file() {
    let f = Fixture::large();
    let store = f.store();
    let zone = vec![PathBuf::from("_build/lab-undo")];
    // Today's zone turn stamps the whole folder and fails like a whole-folder turn.
    let error = store.begin_scoped("watched", 1, std::process::id(), &zone).unwrap_err();
    assert_eq!(error.code, FsErrorCode::LimitExceeded, "{error:?}");

    let turn = store.begin_zone_alone("run-1", 2, std::process::id(), &zone).unwrap();
    assert_eq!(turn.scope, zone);
    // The agent writes a NEW file in its zone, and a file elsewhere.
    fs::write(f.root.join("_build/lab-undo/a.txt"), b"ORIGINAL").unwrap();
    fs::write(f.root.join("node_modules/m0.js"), b"changed").unwrap();
    let done = store.finish("run-1", 3).unwrap();
    assert_eq!(done.changes.iter().map(|c| c.path.clone()).collect::<Vec<_>>(), vec![PathBuf::from("_build/lab-undo/a.txt")]);
    assert!(done.outside_changes.is_empty(), "the rest of the folder is not watched");

    // Undo of that one file: it did not exist before, so it is removed.
    store.restore_path("run-1", "undo-a", Path::new("_build/lab-undo/a.txt"), 4).unwrap();
    assert!(!f.root.join("_build/lab-undo/a.txt").exists());
    assert_eq!(fs::read(f.root.join("_build/lab-undo/kept.txt")).unwrap(), b"kept");
    assert_eq!(fs::read(f.root.join("node_modules/m0.js")).unwrap(), b"changed", "nothing outside the zone is touched");
}

#[test]
fn n11696_a_zone_alone_survives_a_restart_as_written() {
    let f = Fixture::large();
    let zone = vec![PathBuf::from("_build/lab-undo")];
    f.store().begin_zone_alone("run-2", 1, std::process::id(), &zone).unwrap();
    fs::write(f.root.join("_build/lab-undo/b.txt"), b"new").unwrap();
    // A new store (the app restarted) finishes the same turn without walking the folder.
    let done = f.store().finish("run-2", 2).unwrap();
    assert_eq!(done.changes.len(), 1);
}

//! A name changed only in upper and lower case, in turns an older version kept.
use super::*;

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn fixture(label: &str) -> (Fixture, PathBuf, TurnStore) {
    let base = std::env::temp_dir().join(format!("cv-turn-nodes-{label}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let root = base.join("p");
    fs::create_dir_all(root.join("Src")).unwrap();
    fs::write(root.join("Note.txt"), "text").unwrap();
    fs::write(root.join("Src/a.txt"), "a").unwrap();
    fs::write(root.join("other.txt"), "old").unwrap();
    let store = TurnStore::open(&root, &base.join("s")).unwrap();
    (Fixture(base), root, store)
}

#[cfg(windows)]
mod where_case_does_not_count {
    use super::*;
    const TWINS: [(&str, &str); 3] = [("Note.txt", "note.txt"), ("Src", "src"), ("Src/a.txt", "src/a.txt")];
    fn agent(root: &Path) {
        fs::rename(root.join("Note.txt"), root.join("note.txt")).unwrap();
        fs::rename(root.join("Src"), root.join("src")).unwrap();
        fs::write(root.join("other.txt"), "new").unwrap();
    }
    fn texts(root: &Path) -> [Option<String>; 3] {
        ["Note.txt", "Src/a.txt", "other.txt"].map(|name| fs::read_to_string(root.join(name)).ok())
    }
    fn went_back(root: &Path) -> bool {
        texts(root) == ["text", "a", "old"].map(|text| Some(text.to_owned()))
    }
    /// Both names, as the end of the turn used to read them.
    fn doubled(tree: &mut Tree) {
        for (old, new) in TWINS {
            let node = tree[Path::new(old)].clone();
            tree.insert(new.into(), node);
        }
    }
    fn kept_by_an_older_version(store: &TurnStore, root: &Path) -> Snapshot {
        store.begin("turn", 1).unwrap();
        agent(root);
        store.finish("turn", 2).unwrap();
        let mut snapshot = store.read("turn").unwrap();
        let after = snapshot.after.as_mut().unwrap();
        doubled(after);
        snapshot.record.changes = diff(&snapshot.before, after, &snapshot.volatile);
        assert!(snapshot.record.changes.iter().any(|change| change.kind == "created"));
        store.save(&snapshot).unwrap();
        snapshot
    }

    #[test]
    fn undo_and_redo_keep_the_files() {
        let (_base, root, store) = fixture("old-undo");
        kept_by_an_older_version(&store, &root);
        store.undo("turn", 3).unwrap();
        assert!(went_back(&root), "{:?}", texts(&root));
        store.redo("turn", 4).unwrap();
        assert_eq!(texts(&root), ["text", "a", "new"].map(|text| Some(text.to_owned())));
        store.undo("turn", 5).unwrap();
        assert!(went_back(&root), "{:?}", texts(&root));
    }

    #[test]
    fn a_chosen_undo_keeps_the_file() {
        let (_base, root, store) = fixture("old-chosen");
        kept_by_an_older_version(&store, &root);
        let choices = store.undo_choices("turn").unwrap();
        let index = choices.changes.iter().position(|change| change.path == Path::new("note.txt")).unwrap();
        let _ = store.undo_selected("turn", 3, &choices.revision, &[index]);
        assert_eq!(texts(&root), ["text", "a", "new"].map(|text| Some(text.to_owned())));
    }

    #[test]
    fn a_restore_left_halfway_keeps_the_files() {
        for status in [TurnStatus::Undone, TurnStatus::Interrupted] {
            let (_base, root, store) = fixture(&format!("old-pending-{status:?}"));
            let mut snapshot = kept_by_an_older_version(&store, &root);
            let source = snapshot.after.clone().unwrap();
            if status == TurnStatus::Interrupted {
                snapshot.after = None;
                snapshot.record.status = TurnStatus::Active;
                store.save(&snapshot).unwrap();
            }
            let intent = RestoreIntent {
                existing_stages: BTreeSet::new(),
                id: "turn".into(),
                paths: restore_paths(&source, &snapshot.before, &snapshot.volatile),
                source,
                target: snapshot.before,
                status,
                selection: BTreeSet::new(),
                at_ms: 3,
                volatile: Volatile::new(),
            };
            store.persist_restore(intent).unwrap();
            store.recover(4).unwrap();
            assert!(went_back(&root), "{status:?} {:?}", texts(&root));
        }
    }
}

/// Where a folder tells the two apart, they stay two files.
#[cfg(target_os = "linux")]
#[test]
fn two_files_that_differ_only_in_case_stay_two() {
    let (_base, root, store) = fixture("two");
    store.begin("turn", 1).unwrap();
    fs::write(root.join("note.txt"), "agent").unwrap();
    store.finish("turn", 2).unwrap();
    let held = || ["Note.txt", "note.txt"].map(|name| fs::read_to_string(root.join(name)).ok());
    store.undo("turn", 3).unwrap();
    assert_eq!(held(), [Some("text".into()), None]);
    store.redo("turn", 4).unwrap();
    assert_eq!(held(), [Some("text".into()), Some("agent".into())]);
}

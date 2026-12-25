use codevalanche_fs_journal::turn::{TurnObserver, TurnStatus, TurnStore};
use std::{fs, sync::atomic::{AtomicUsize, Ordering}};

fn scenario(run: impl FnOnce(&std::path::Path, &std::path::Path, TurnStore)) {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("cv-selection-{}-{}-{}",
        std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    fs::create_dir(&dir).unwrap();
    let root = dir.join("root");
    let state = dir.join("state");
    fs::create_dir(&root).unwrap();
    let store = TurnStore::open(&root, &state).unwrap();
    fs::write(root.join("a"), "before").unwrap();
    fs::write(root.join("b"), "before").unwrap();
    fs::write(root.join("old"), b"rename").unwrap();
    store.begin("selected", 1).unwrap();
    fs::write(root.join("a"), "agent a").unwrap();
    fs::write(root.join("b"), "agent b").unwrap();
    fs::rename(root.join("old"), root.join("renamed")).unwrap();
    fs::write(root.join("image"), [0, 255, 1]).unwrap();
    store.finish("selected", 2).unwrap();
    run(&root, &state, store);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn selective_undo_and_redo_preserve_later_human_edits_and_both_sides_of_a_rename() {
    scenario(|root, state, store| {
        let options = store.undo_choices("selected").unwrap();
        assert_eq!(options.changes.len(), 4);
        fs::write(root.join("b"), "my edit").unwrap();
        let record = store.undo_selected("selected", 3, &options.revision, &[0, 2, 3]).unwrap();
        assert_eq!(record.status, TurnStatus::Undone);
        assert_eq!(record.undone_selection.len(), 3);
        assert_eq!(fs::read(root.join("a")).unwrap(), b"before");
        assert_eq!(fs::read(root.join("b")).unwrap(), b"my edit");
        assert_eq!(fs::read(root.join("old")).unwrap(), b"rename");
        assert!(!root.join("renamed").exists());
        assert!(!root.join("image").exists());
        drop(store);
        let reopened = TurnStore::open(root, state).unwrap();
        assert_eq!(reopened.record("selected").unwrap(), Some(record));
        let result = reopened.redo("selected", 4).unwrap();
        assert!(result.undone_selection.is_empty());
        assert_eq!(fs::read(root.join("a")).unwrap(), b"agent a");
        assert_eq!(fs::read(root.join("b")).unwrap(), b"my edit");
        assert!(!root.join("old").exists());
        assert_eq!(fs::read(root.join("renamed")).unwrap(), b"rename");
        assert_eq!(fs::read(root.join("image")).unwrap(), [0, 255, 1]);
    });
}

#[test]
fn invalid_stale_and_conflicting_selections_touch_nothing() {
    scenario(|root, _, store| {
        let options = store.undo_choices("selected").unwrap();
        for indexes in [vec![], vec![0, 0], vec![0, 4], vec![usize::MAX]] {
            assert!(store.undo_selected("selected", 3, &options.revision, &indexes).is_err());
        }
        store.begin("selected", 3).unwrap();
        fs::write(root.join("a"), "resumed").unwrap();
        store.finish("selected", 4).unwrap();
        assert!(store.undo_selected("selected", 5, &options.revision, &[0]).is_err());
        let next = store.undo_choices("selected").unwrap();
        fs::write(root.join("b"), "new edit").unwrap();
        assert!(store.undo_selected("selected", 5, &next.revision, &[0, 1]).is_err());
        assert_eq!(fs::read(root.join("a")).unwrap(), b"resumed");
        assert_eq!(fs::read(root.join("b")).unwrap(), b"new edit");
        assert_eq!(store.record("selected").unwrap().unwrap().status, TurnStatus::Complete);
    });
}

#[test]
fn recovery_remembers_exactly_which_paths_were_chosen() {
    scenario(|root, state, mut store| {
        let options = store.undo_choices("selected").unwrap();
        store.set_observer(Some(TurnObserver::new(|point| {
            if point == "restore:intent-durable" {
                panic!("interrupted");
            }
        })));
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| store.undo_selected(
            "selected",
            3,
            &options.revision,
            &[0]
        )))
        .is_err());
        drop(store);
        fs::write(root.join("b"), "independent").unwrap();
        let reopened = TurnStore::open(root, state).unwrap();
        reopened.recover(4).unwrap();
        assert_eq!(fs::read(root.join("a")).unwrap(), b"before");
        assert_eq!(reopened.record("selected").unwrap().unwrap().undone_selection.len(), 1);
        reopened.redo("selected", 5).unwrap();
        assert_eq!(fs::read(root.join("a")).unwrap(), b"agent a");
        assert_eq!(fs::read(root.join("b")).unwrap(), b"independent");
    });
}

#[test]
fn selecting_a_structural_change_never_removes_a_folder_or_part_of_it() {
    scenario(|root, _, store| {
        store.begin("folder", 5).unwrap();
        fs::create_dir(root.join("dir")).unwrap();
        fs::write(root.join("dir/file"), "keep").unwrap();
        store.finish("folder", 6).unwrap();
        let options = store.undo_choices("folder").unwrap();
        assert!(options.selectable.is_empty());
        for i in [0, 1] {
            assert!(store.undo_selected("folder", 7, &options.revision, &[i]).is_err());
        }
        assert_eq!(fs::read(root.join("dir/file")).unwrap(), b"keep");
    });
}

#[test]
fn the_durable_plan_does_not_duplicate_unselected_workspace_entries() {
    scenario(|root, state, mut store| {
        let count = std::env::var("CV_INTENT_FILES").map(|v| v.parse().unwrap()).unwrap_or(32usize);
        assert!(count <= 10000);
        for i in 0..count {
            fs::write(root.join(format!("unchanged-{i:05}.txt")), b"untouched").unwrap();
        }
        store.begin("small", 11).unwrap();
        fs::write(root.join("a"), b"small change").unwrap();
        fs::write(root.join("b"), b"keep this").unwrap();
        store.finish("small", 12).unwrap();
        let options = store.undo_choices("small").unwrap();
        let home = fs::read_dir(state.join("agent-turns")).unwrap().next().unwrap().unwrap().path();
        let lengths = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = lengths.clone();
        store.set_observer(Some(TurnObserver::new(move |point| {
            if point == "restore:intent-durable" {
                let body = fs::read_to_string(home.join("restore.json")).unwrap();
                captured.lock().unwrap().push((body.len(), body.contains("unchanged-")));
            }
        })));
        store.undo_selected("small", 13, &options.revision, &[0]).unwrap();
        assert_eq!(fs::read(root.join("a")).unwrap(), b"agent a");
        assert_eq!(fs::read(root.join("b")).unwrap(), b"keep this");
        store.redo("small", 14).unwrap();
        store.undo("small", 15).unwrap();
        store.redo("small", 16).unwrap();
        assert_eq!(fs::read(root.join("a")).unwrap(), b"small change");
        assert_eq!(fs::read(root.join("b")).unwrap(), b"keep this");
        let plans = lengths.lock().unwrap();
        eprintln!("restore intents for {count} unrelated files: {plans:?}");
        assert_eq!(plans.len(), 4);
        assert!(plans.iter().all(|(bytes, unrelated)| *bytes < 2048 && !unrelated));
    });
}

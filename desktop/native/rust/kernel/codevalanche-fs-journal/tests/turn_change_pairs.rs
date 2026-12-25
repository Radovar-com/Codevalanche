use codevalanche_fs_journal::turn::TurnStore;
use std::fs;

fn scenario(run: impl FnOnce(&std::path::Path, &TurnStore)) {
    // Tests start side by side, and the clock may give two of them the same moment.
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!(
        "cv-pair-{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    fs::create_dir(&dir).unwrap();
    let root = dir.join("root");
    fs::create_dir(&root).unwrap();
    let store = TurnStore::open(&root, &dir.join("state")).unwrap();
    run(&root, &store);
    drop(store);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn each_original_can_explain_only_one_rename_even_if_several_copies_are_identical() {
    for old in ["a", "m", "z"] {
        scenario(|root, store| {
            fs::write(root.join(old), "same").unwrap();
            store.begin("selected", 1).unwrap();
            fs::remove_file(root.join(old)).unwrap();
            for new in ["b", "y"] {
                fs::write(root.join(new), "same").unwrap();
            }
            let changes = store.finish("selected", 2).unwrap().changes;
            let kinds: Vec<_> =
                changes.iter().map(|c| (c.path.to_str().unwrap(), c.kind.as_str())).collect();
            assert_eq!(kinds, [("b", "renamed"), ("y", "created")], "original {old}");
            assert_eq!(changes[0].from_path.as_deref().unwrap().to_str().unwrap(), old);
            store.undo("selected", 3).unwrap();
            assert_eq!(fs::read(root.join(old)).unwrap(), b"same");
            store.redo("selected", 4).unwrap();
            assert_eq!(fs::read(root.join("y")).unwrap(), b"same");
        });
    }
}

#[test]
fn identical_empty_directories_are_never_mistaken_for_a_file_rename() {
    scenario(|root, store| {
        fs::create_dir(root.join("old")).unwrap();
        store.begin("selected", 1).unwrap();
        fs::remove_dir(root.join("old")).unwrap();
        fs::create_dir(root.join("new")).unwrap();
        let changes = store.finish("selected", 2).unwrap().changes;
        let kinds: Vec<_> =
            changes.iter().map(|c| (c.path.to_str().unwrap(), c.kind.as_str())).collect();
        assert_eq!(kinds, [("new", "created"), ("old", "deleted")]);
    });
}

#[test]
fn later_siblings_in_a_retained_folder_do_not_block_undo_or_redo() {
    scenario(|root, store| {
        fs::create_dir(root.join("src")).unwrap();
        fs::write(root.join("src/work"), "original").unwrap();
        store.begin("selected", 1).unwrap();
        fs::write(root.join("src/work"), "agent").unwrap();
        store.finish("selected", 2).unwrap();
        fs::write(root.join("src/new"), "human").unwrap();
        store.undo("selected", 3).unwrap();
        assert_eq!(fs::read(root.join("src/work")).unwrap(), b"original");
        store.redo("selected", 4).unwrap();
        assert_eq!(fs::read(root.join("src/work")).unwrap(), b"agent");
        assert_eq!(fs::read(root.join("src/new")).unwrap(), b"human");
    });
}

#[test]
fn later_siblings_still_protect_a_folder_that_would_be_removed() {
    scenario(|root, store| {
        store.begin("selected", 1).unwrap();
        fs::create_dir(root.join("src")).unwrap();
        fs::write(root.join("src/work"), "agent").unwrap();
        store.finish("selected", 2).unwrap();
        fs::write(root.join("src/new"), "human").unwrap();
        assert!(store.undo("selected", 3).is_err());
        assert_eq!(fs::read(root.join("src/work")).unwrap(), b"agent");
        assert_eq!(fs::read(root.join("src/new")).unwrap(), b"human");
    });
}

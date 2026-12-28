use codevalanche_fs_journal::turn::{TurnStatus, TurnStore};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn fixture() -> (PathBuf, PathBuf) {
    let p = std::env::temp_dir().join(format!(
        "turn-test-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(p.join("root")).unwrap();
    (p.join("root"), p.join("state"))
}
#[test]
fn external_writes_roundtrip_with_binary_unicode_names_and_renames() {
    let (root, state) = fixture();
    fs::write(root.join("înainte file.bin"), [0, 255, 3]).unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("first", 1).unwrap();
    fs::rename(root.join("înainte file.bin"), root.join("după file.bin")).unwrap();
    fs::write(root.join("new"), b"created").unwrap();
    let r = s.finish("first", 2).unwrap();
    assert_eq!(r.status, TurnStatus::Complete);
    assert!(r.changes.iter().any(|x| x.kind == "renamed"));
    s.undo("first", 3).unwrap();
    assert_eq!(fs::read(root.join("înainte file.bin")).unwrap(), [0, 255, 3]);
    assert!(!root.join("new").exists());
    assert!(!root.join("după file.bin").exists());
    s.redo("first", 4).unwrap();
    assert_eq!(fs::read(root.join("după file.bin")).unwrap(), [0, 255, 3]);
    assert_eq!(fs::read(root.join("new")).unwrap(), b"created");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn human_conflict_refuses_entire_undo_and_preserves_unrelated_edits() {
    let (root, state) = fixture();
    fs::write(root.join("a"), b"old").unwrap();
    fs::write(root.join("b"), b"old").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("first", 1).unwrap();
    fs::write(root.join("a"), b"agent").unwrap();
    fs::write(root.join("b"), b"agent").unwrap();
    s.finish("first", 2).unwrap();
    fs::write(root.join("a"), b"human").unwrap();
    assert!(s.undo("first", 3).is_err());
    assert_eq!(fs::read(root.join("a")).unwrap(), b"human");
    assert_eq!(fs::read(root.join("b")).unwrap(), b"agent");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn interrupted_turn_recovers_deleted_modified_and_created_files() {
    let (root, state) = fixture();
    fs::write(root.join("a"), b"old").unwrap();
    fs::write(root.join("b"), b"old").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("first", 1).unwrap();
    fs::write(root.join("a"), b"agent").unwrap();
    fs::remove_file(root.join("b")).unwrap();
    fs::write(root.join("c"), b"created").unwrap();
    drop(s);
    let s = TurnStore::open(&root, &state).unwrap();
    let r = s.recover_with_dead_owners(3, &[std::process::id()]).unwrap();
    assert_eq!(r.interrupted, vec!["first"]);
    assert_eq!(fs::read(root.join("a")).unwrap(), b"old");
    assert_eq!(fs::read(root.join("b")).unwrap(), b"old");
    assert!(!root.join("c").exists());
    assert_eq!(s.list().unwrap()[0].status, TurnStatus::Interrupted);
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}

#[test]
fn resumed_logical_turn_preserves_earliest_before_image() {
    let (root, state) = fixture();
    fs::write(root.join("a"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("same", 1).unwrap();
    s.begin("same", 2).unwrap();
    fs::write(root.join("a"), b"partial").unwrap();
    s.finish("same", 3).unwrap();
    s.begin("same", 4).unwrap();
    fs::write(root.join("a"), b"final").unwrap();
    s.finish("same", 5).unwrap();
    s.undo("same", 6).unwrap();
    assert_eq!(fs::read(root.join("a")).unwrap(), b"before");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn recovery_never_rolls_back_a_live_owner() {
    let (root, state) = fixture();
    fs::write(root.join("a"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("live", 1).unwrap();
    fs::write(root.join("a"), b"active").unwrap();
    assert_eq!(s.recover(2).unwrap().active, vec!["live"]);
    assert_eq!(fs::read(root.join("a")).unwrap(), b"active");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn undo_keeps_existing_documents_that_only_became_visible_during_the_turn() {
    for mode in ["whole", "zone", "handoff"] {
        let (root, state) = fixture();
        let docs = root.join("docs");
        fs::create_dir(&docs).unwrap();
        let s = TurnStore::open(&root, &state).unwrap();
        if mode == "handoff" {
            s.begin("previous", 1).unwrap();
        }
        fs::write(docs.join(".gitignore"), "notes.txt\narchive/\n").unwrap();
        fs::write(docs.join("notes.txt"), "mine\r\n").unwrap();
        fs::create_dir(docs.join("archive")).unwrap();
        fs::write(docs.join("archive/plan final.bin"), [0xff, 0xfe, 65, 0]).unwrap();
        let owner = std::process::id();
        match mode {
            "handoff" => s.handoff("previous", "edit", 2, owner),
            "zone" => s.begin_zone_alone("edit", 2, owner, &[PathBuf::from("docs")]),
            _ => s.begin("edit", 2),
        }.unwrap();
        fs::write(docs.join(".gitignore"), "# now visible\n").unwrap();
        fs::write(docs.join("new.txt"), "new").unwrap();
        let turn = s.finish("edit", 3).unwrap();
        s.undo("edit", 4).unwrap();
        assert_eq!(fs::read(docs.join("notes.txt")).ok().as_deref(), Some(&b"mine\r\n"[..]), "{mode}");
        assert_eq!(fs::read(docs.join("archive/plan final.bin")).unwrap(), [0xff, 0xfe, 65, 0]);
        assert!(!docs.join("new.txt").exists());
        assert_eq!(fs::read(docs.join(".gitignore")).unwrap(), b"notes.txt\narchive/\n");
        assert_eq!(turn.changes.len(), 2);
        s.redo("edit", 5).unwrap();
        assert_eq!(fs::read(docs.join("new.txt")).unwrap(), b"new");
        drop(s);
        fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }
}
#[test]
fn undo_keeps_an_ignored_document_that_became_visible_when_its_folder_moved() {
    let temp = std::env::temp_dir();
    let base = temp.join(format!("turn-moved-ignored-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    fs::create_dir(&base).unwrap();
    let (root, state) = (base.join("root"), base.join("state"));
    fs::create_dir(&root).unwrap();
    let old = root.join("drafts");
    let new = root.join("docs");
    fs::create_dir(&old).unwrap();
    fs::write(root.join(".gitignore"), "/drafts/note.txt\n").unwrap();
    fs::write(old.join("note.txt"), "mine\r\n").unwrap();
    fs::write(old.join("guide.txt"), "guide\n").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("move", 1).unwrap();
    fs::rename(&old, &new).unwrap();
    let turn = s.finish("move", 2).unwrap();
    assert_eq!(fs::read(new.join("note.txt")).unwrap(), b"mine\r\n");

    // Refusing a move without a complete baseline is safe too.
    let result = s.undo("move", 3);
    let note = fs::read(new.join("note.txt")).or_else(|_| fs::read(old.join("note.txt")));
    if result.is_err() {
        assert_eq!(fs::read(new.join("guide.txt")).unwrap(), b"guide\n");
        assert!(!old.exists());
        assert!(!s.restore_pending("move").unwrap());
    }
    drop(s);
    assert_eq!(base.parent(), Some(temp.as_path()));
    assert!(fs::symlink_metadata(&base).unwrap().is_dir());
    fs::remove_dir_all(&base).unwrap();
    assert_eq!(note.ok().as_deref(), Some(&b"mine\r\n"[..]), "{:?}, {result:?}", turn.changes);
}
#[test]
fn removing_an_ignored_cache_keeps_an_unrelated_creation_and_a_known_move_undoable() {
    let temp = std::env::temp_dir();
    let base = temp.join(format!("turn-missing-cache-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    fs::create_dir(&base).unwrap();
    let root = base.join("root");
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join(".gitignore"), "/cache.tmp\n").unwrap();
    fs::write(root.join("cache.tmp"), "temporary").unwrap();
    fs::write(root.join("guide.txt"), "guide\n").unwrap();
    let s = TurnStore::open(&root, &base.join("state")).unwrap();
    s.begin("edit", 1).unwrap();
    fs::remove_file(root.join("cache.tmp")).unwrap();
    fs::write(root.join("independent.md"), "new\n").unwrap();
    fs::rename(root.join("guide.txt"), root.join("docs/cache.tmp")).unwrap();
    let turn = s.finish("edit", 2).unwrap();
    assert!(turn.changes.iter().any(|change| change.from_path.is_some()));
    s.undo("edit", 3).unwrap();
    assert_eq!(fs::read(root.join("guide.txt")).unwrap(), b"guide\n");
    assert!(!root.join("docs/cache.tmp").exists());
    assert!(!root.join("independent.md").exists());
    drop(s);
    assert_eq!(base.parent(), Some(temp.as_path()));
    assert!(fs::symlink_metadata(&base).unwrap().is_dir());
    fs::remove_dir_all(&base).unwrap();
}
#[test]
fn changing_ignore_rules_keeps_baseline_files_in_the_completed_snapshot() {
    let (root, state) = fixture();
    fs::write(root.join("tracked"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("ignore", 1).unwrap();
    fs::write(root.join(".gitignore"), b"tracked\n").unwrap();
    fs::write(root.join("tracked"), b"agent").unwrap();
    s.finish("ignore", 2).unwrap();
    s.undo("ignore", 3).unwrap();
    assert_eq!(fs::read(root.join("tracked")).unwrap(), b"before");
    assert!(!root.join(".gitignore").exists());
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn sweep_preserves_live_preimages_and_prunes_expired_completed_history() {
    use codevalanche_fs_journal::turn::TurnPolicy;
    let (root, state) = fixture();
    fs::write(root.join("file"), b"before").unwrap();
    let mut s = TurnStore::open(&root, &state).unwrap();
    s.begin("done", 1).unwrap();
    fs::write(root.join("file"), b"after").unwrap();
    s.finish("done", 2).unwrap();
    s.begin("active", 3).unwrap();
    fs::write(root.join("file"), b"unfinished").unwrap();
    s.set_policy(TurnPolicy { max_turns: 0, max_age_ms: 0, max_bytes: 8 * 1024 * 1024 * 1024 });
    let report = s.sweep(10).unwrap();
    assert_eq!(report.removed_turns, vec!["done"]);
    assert_eq!(report.retained_turns, 1);
    s.recover_with_dead_owners(11, &[std::process::id()]).unwrap();
    assert_eq!(fs::read(root.join("file")).unwrap(), b"after");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn quota_rejection_does_not_leave_unreferenced_snapshot_blobs_on_disk() {
    use codevalanche_fs_journal::turn::TurnPolicy;
    let (root, state) = fixture();
    fs::write(root.join("too-large"), [7; 4096]).unwrap();
    let mut s = TurnStore::open(&root, &state).unwrap();
    s.set_policy(TurnPolicy { max_turns: 100, max_age_ms: 1000, max_bytes: 32 });
    assert!(s.begin("too-large", 1).is_err());
    let report = s.sweep(2).unwrap();
    assert_eq!(report.freed_bytes, 0, "rejected capture must clean unpublished blobs immediately");
    assert_eq!(report.retained_bytes, 0);
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn recovery_ends_an_interrupted_undo_without_overwriting_a_human_edit() {
    use codevalanche_fs_journal::turn::TurnObserver;
    let (root, state) = fixture();
    fs::write(root.join("a"), b"before").unwrap();
    let mut s = TurnStore::open(&root, &state).unwrap();
    s.begin("turn", 1).unwrap();
    fs::write(root.join("a"), b"agent").unwrap();
    s.finish("turn", 2).unwrap();
    s.set_observer(Some(TurnObserver::new(|point| {
        if point == "restore:publish:a" {
            panic!("simulated process death")
        }
    })));
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| s.undo("turn", 3)));
    drop(s);
    fs::write(root.join("a"), b"human after crash").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.recover(4).unwrap();
    assert_eq!(fs::read(root.join("a")).unwrap(), b"human after crash");
    // Nothing went back, so the turn is not undone, and the project works on.
    assert_eq!(s.list().unwrap()[0].status, TurnStatus::Complete);
    s.begin("next", 5).unwrap();
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[cfg(unix)]
#[test]
fn directory_permissions_are_undone_and_redone() {
    use std::os::unix::fs::PermissionsExt;
    let (root, state) = fixture();
    fs::create_dir(root.join("folder")).unwrap();
    fs::set_permissions(root.join("folder"), fs::Permissions::from_mode(0o755)).unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("permissions", 1).unwrap();
    fs::set_permissions(root.join("folder"), fs::Permissions::from_mode(0o700)).unwrap();
    s.finish("permissions", 2).unwrap();
    s.undo("permissions", 3).unwrap();
    assert_eq!(fs::metadata(root.join("folder")).unwrap().permissions().mode() & 0o777, 0o755);
    s.redo("permissions", 4).unwrap();
    assert_eq!(fs::metadata(root.join("folder")).unwrap().permissions().mode() & 0o777, 0o700);
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn failed_finish_is_terminal_and_never_rolls_back_the_completed_provider_run() {
    use codevalanche_fs_journal::turn::TurnPolicy;
    let (root, state) = fixture();
    fs::write(root.join("a"), b"before").unwrap();
    let mut s = TurnStore::open(&root, &state).unwrap();
    s.begin("quota", 1).unwrap();
    fs::write(root.join("a"), [7; 8192]).unwrap();
    s.set_policy(TurnPolicy { max_turns: 100, max_age_ms: 1000, max_bytes: 128 });
    assert!(s.finish("quota", 2).is_err());
    assert_eq!(s.list().unwrap()[0].status, TurnStatus::Unavailable);
    s.recover_with_dead_owners(3, &[std::process::id()]).unwrap();
    assert_eq!(fs::read(root.join("a")).unwrap(), [7; 8192]);
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn folder_to_file_kind_change_roundtrips_all_children() {
    let (root, state) = fixture();
    fs::create_dir(root.join("thing")).unwrap();
    fs::write(root.join("thing/child"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("kind", 1).unwrap();
    fs::remove_dir_all(root.join("thing")).unwrap();
    fs::write(root.join("thing"), b"after").unwrap();
    s.finish("kind", 2).unwrap();
    s.undo("kind", 3).unwrap();
    assert_eq!(fs::read(root.join("thing/child")).unwrap(), b"before");
    s.redo("kind", 4).unwrap();
    assert_eq!(fs::read(root.join("thing")).unwrap(), b"after");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[cfg(unix)]
#[test]
fn directory_to_symlink_restores_children_without_reading_link_target() {
    use std::os::unix::fs::symlink;
    let (root, state) = fixture();
    fs::create_dir(root.join("thing")).unwrap();
    fs::write(root.join("thing/child"), b"before").unwrap();
    let outside = root.parent().unwrap().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("precious"), b"never touch").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("link-kind", 1).unwrap();
    fs::remove_dir_all(root.join("thing")).unwrap();
    symlink(&outside, root.join("thing")).unwrap();
    s.finish("link-kind", 2).unwrap();
    s.undo("link-kind", 3).unwrap();
    assert_eq!(fs::read(root.join("thing/child")).unwrap(), b"before");
    s.redo("link-kind", 4).unwrap();
    assert_eq!(fs::read_link(root.join("thing")).unwrap(), outside);
    assert_eq!(fs::read(outside.join("precious")).unwrap(), b"never touch");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn undo_preserves_preexisting_user_name_that_resembles_owned_stage() {
    use codevalanche_fs_journal::meta::hash_bytes;
    let (root, state) = fixture();
    let name = format!(".creator-turn-{}-123-456", &hash_bytes(b"turn")[..32]);
    fs::write(root.join(&name), b"human").unwrap();
    fs::write(root.join("a"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("turn", 1).unwrap();
    fs::write(root.join("a"), b"after").unwrap();
    s.finish("turn", 2).unwrap();
    s.undo("turn", 3).unwrap();
    assert_eq!(fs::read(root.join(&name)).unwrap(), b"human");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[cfg(unix)]
#[test]
fn crash_after_republishing_private_directory_recovers_its_exact_mode() {
    use codevalanche_fs_journal::turn::TurnObserver;
    use std::os::unix::fs::PermissionsExt;
    let (root, state) = fixture();
    fs::create_dir(root.join("private")).unwrap();
    fs::set_permissions(root.join("private"), fs::Permissions::from_mode(0o777)).unwrap();
    fs::write(root.join("private/file"), b"secret").unwrap();
    let mut s = TurnStore::open(&root, &state).unwrap();
    s.begin("private-mode", 1).unwrap();
    fs::remove_dir_all(root.join("private")).unwrap();
    s.finish("private-mode", 2).unwrap();
    s.set_observer(Some(TurnObserver::new(|point| {
        if point == "restore:publish:private" {
            panic!("simulate death after directory publish")
        }
    })));
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| s.undo("private-mode", 3)));
    drop(s);
    let s = TurnStore::open(&root, &state).unwrap();
    s.recover(4).unwrap();
    assert_eq!(fs::read(root.join("private/file")).unwrap(), b"secret");
    assert_eq!(fs::metadata(root.join("private")).unwrap().permissions().mode() & 0o777, 0o777);
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn a_turn_whose_owner_died_is_restored_without_any_writer_proof() {
    let (root, state) = fixture();
    fs::write(root.join("a"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin_with_owner("production", 1, std::process::id()).unwrap();
    fs::write(root.join("a"), b"interrupted").unwrap();
    let report = s.recover_with_dead_owners(2, &[std::process::id()]).unwrap();
    assert_eq!(report.interrupted, vec!["production"]);
    assert_eq!(fs::read(root.join("a")).unwrap(), b"before");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn sweep_cleans_abandoned_private_manifest_staging_files() {
    use codevalanche_fs_journal::meta::hash_bytes;
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    let key = hash_bytes(fs::canonicalize(&root).unwrap().to_string_lossy().as_bytes());
    let private = state.join("agent-turns").join(key);
    let orphan = private.join("turns/.creator-tmp-123456-1");
    fs::write(&orphan, b"incomplete manifest").unwrap();
    s.sweep(2).unwrap();
    assert!(!orphan.exists());
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
fn assert_contents_refused(store: &TurnStore, id: &str, detail: &str) {
    let stream = store.open_contents(id, 1024).err().expect("stream opened");
    let eager = store.change_contents(id, 1024).unwrap_err();
    for error in [stream, eager] {
        assert_eq!(error.code, codevalanche_fs_journal::FsErrorCode::TransactionState);
        assert_eq!(error.detail, detail);
    }
}

#[test]
fn native_finish_enables_undo_redo() {
    let (root, state) = fixture();
    fs::write(root.join("a"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin_with_owner("native", 1, std::process::id()).unwrap();
    fs::write(root.join("a"), b"after").unwrap();
    assert_contents_refused(&s, "native", "only completed turns have change contents");
    let active = s.undo("native", 2).unwrap_err();
    assert_eq!(active.code, codevalanche_fs_journal::FsErrorCode::TransactionState);
    assert_eq!(active.detail, "turn is not in the requested undo or redo state");
    assert_eq!(fs::read(root.join("a")).unwrap(), b"after");
    s.finish("native", 2).unwrap();
    assert_eq!(s.change_contents("native", 1024).unwrap().len(), 1);
    s.undo("native", 3).unwrap();
    assert_eq!(fs::read(root.join("a")).unwrap(), b"before");
    s.redo("native", 4).unwrap();
    assert_eq!(fs::read(root.join("a")).unwrap(), b"after");

    // Reopening an interval must not make its previous after-image usable.
    s.begin_with_owner("native", 5, std::process::id()).unwrap();
    fs::write(root.join("a"), b"resumed").unwrap();
    drop(s);
    let s = TurnStore::open(&root, &state).unwrap();
    assert_contents_refused(&s, "native", "only completed turns have change contents");
    assert_eq!(s.undo("native", 6).unwrap_err().detail, active.detail);
    assert_eq!(fs::read(root.join("a")).unwrap(), b"resumed");
    s.finish("native", 7).unwrap();
    s.undo("native", 8).unwrap();
    assert_eq!(fs::read(root.join("a")).unwrap(), b"before");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
/// A turn's record changed on disk by anything else: Undo refuses it whole, and nothing outside the project is touched.
#[test]
fn a_record_that_names_another_turn_an_unknown_state_or_a_path_outside_is_never_undone() {
    use codevalanche_fs_journal::meta::hash_bytes;
    let (root, state) = fixture();
    let outside = root.parent().unwrap().join("outside.txt");
    fs::write(root.join("a"), b"before").unwrap();
    fs::write(&outside, b"after").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("one", 1).unwrap();
    fs::write(root.join("a"), b"after").unwrap();
    s.finish("one", 2).unwrap();
    let key = hash_bytes(fs::canonicalize(&root).unwrap().to_string_lossy().as_bytes());
    let manifest = state.join("agent-turns").join(key).join("turns/one.json");
    let whole: serde_json::Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    let mut wrong = vec![];
    for (field, value) in [("id", "another"), ("status", "imaginary")] {
        let mut changed = whole.clone();
        changed["record"][field] = value.into();
        changed["id"].is_string().then(|| changed["id"] = changed["record"]["id"].clone());
        wrong.push(changed);
    }
    let mut changed = whole.clone();
    changed["record"]["status"] = serde_json::json!(["complete"]);
    wrong.push(changed);
    let mut changed = whole.clone();
    for side in ["before", "after"] {
        let tree = changed[side].as_object_mut().unwrap();
        let node = tree.remove("a").unwrap();
        tree.insert("../outside.txt".into(), node);
    }
    changed["record"]["changes"][0]["path"] = "../outside.txt".into();
    wrong.push(changed);
    for changed in wrong {
        fs::write(&manifest, serde_json::to_vec(&changed).unwrap()).unwrap();
        assert!(s.undo("one", 3).is_err(), "{}", changed["record"]);
        assert_eq!(fs::read(root.join("a")).unwrap(), b"after");
        assert_eq!(fs::read(&outside).unwrap(), b"after");
    }
    fs::write(&manifest, serde_json::to_vec(&whole).unwrap()).unwrap();
    s.undo("one", 3).unwrap();
    assert_eq!(fs::read(root.join("a")).unwrap(), b"before");
    drop(s);
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
/// History written by earlier versions carries writer-custody fields. It still
/// loads, and a turn that was waiting for a closure proof can be undone.
#[test]
fn history_with_old_custody_fields_still_loads_and_undoes() {
    use codevalanche_fs_journal::meta::hash_bytes;
    let (root, state) = fixture();
    fs::write(root.join("a"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin_with_owner("legacy", 1, std::process::id()).unwrap();
    fs::write(root.join("a"), b"after").unwrap();
    s.finish("legacy", 2).unwrap();
    let key = hash_bytes(fs::canonicalize(&root).unwrap().to_string_lossy().as_bytes());
    let manifest = state.join("agent-turns").join(key).join("turns/legacy.json");
    let mut old: serde_json::Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    let reference = serde_json::json!({"turnId": "a".repeat(64), "binding": {"generation": "g", "operationId": "o", "runId": "legacy", "requestSha256": "b".repeat(64)}, "ticket": "00000000-0000-4000-8000-000000000001", "kind": "guardian"});
    old["recoveryRequiresContainment"] = true.into();
    old["producerRevoked"] = false.into();
    old["record"]["recoveryRequiresContainment"] = true.into();
    old["record"]["custodyRefs"] = serde_json::json!([reference]);
    fs::write(&manifest, serde_json::to_vec(&old).unwrap()).unwrap();
    drop(s);
    let s = TurnStore::open(&root, &state).unwrap();
    assert_eq!(s.list().unwrap()[0].id, "legacy");
    s.undo("legacy", 3).unwrap();
    assert_eq!(fs::read(root.join("a")).unwrap(), b"before");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
#[test]
fn a_turn_another_run_wrote_beside_finishes_without_undo() {
    // 13 Nov: a Coordinator turn held the folder while a task agent wrote in it
    // without its own turn. Undoing the Coordinator's turn reverted the agent's
    // files too. Such a turn now finishes with nothing to undo.
    let (root, state) = fixture();
    fs::write(root.join("kept.txt"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    assert!(!s.share_active(1).unwrap(), "no active turn, nothing to mark");
    s.begin("coordinator", 2).unwrap();
    fs::write(root.join("coordinator.txt"), b"mine").unwrap();
    assert!(s.share_active(3).unwrap());
    fs::write(root.join("agent.txt"), b"the agent's").unwrap();
    let finished = s.finish("coordinator", 4).unwrap();
    assert_eq!(finished.status, TurnStatus::Complete);
    assert!(finished.changes.is_empty(), "nothing is offered for undo");
    assert!(s.undo("coordinator", 5).is_err());
    drop(s);
    let s = TurnStore::open(&root, &state).unwrap();
    let (record, shared) = s.record_with_overlap("coordinator").unwrap().unwrap();
    assert_eq!(record.status, TurnStatus::Complete);
    assert!(shared);
    assert_contents_refused(&s, "coordinator", "completed turn has no after snapshot");
    let refused = s.undo("coordinator", 5).unwrap_err();
    assert_eq!(refused.code, codevalanche_fs_journal::FsErrorCode::TransactionState);
    assert_eq!(refused.detail, "turn has no completed snapshot");
    assert_eq!(fs::read(root.join("agent.txt")).unwrap(), b"the agent's");
    assert_eq!(fs::read(root.join("coordinator.txt")).unwrap(), b"mine");
    // A later turn alone in the folder keeps its undo.
    s.begin("next", 6).unwrap();
    fs::write(root.join("next.txt"), b"x").unwrap();
    assert!(!s.finish("next", 7).unwrap().changes.is_empty());
    s.undo("next", 8).unwrap();
    assert!(!root.join("next.txt").exists());
    drop(s);
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}

#[test]
fn mismatched_manifest_identity_must_not_undo_or_retire_another_turn() {
    let (root, state) = fixture();
    let store = TurnStore::open(&root, &state).unwrap();
    store.begin("selected", 1).unwrap();
    fs::write(root.join("work"), "keep this").unwrap();
    store.finish("selected", 2).unwrap();
    let folder = fs::read_dir(state.join("agent-turns")).unwrap().next().unwrap().unwrap().path().join("turns");
    fs::copy(folder.join("selected.json"), folder.join("wrong.json")).unwrap();
    let undo = store.undo("wrong", 3);
    assert_eq!(fs::read(root.join("work")).ok().as_deref(), Some(b"keep this".as_slice()));
    assert!(undo.is_err());
    assert!(store.sweep(i64::MAX).is_err());
    assert!(folder.join("selected.json").exists());
    drop(store);
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}

/// The app was killed during a turn and later runs worked in the same folder without a turn of
/// their own: neither Restore nor an Undo of another turn may take their work away.
#[test]
fn a_crashed_turn_whose_folder_later_runs_wrote_in_is_closed_without_touching_a_file() {
    for restore in [true, false] {
        let (root, state) = fixture();
        fs::write(root.join("a"), b"before").unwrap();
        fs::write(root.join("b"), b"before").unwrap();
        let s = TurnStore::open(&root, &state).unwrap();
        s.begin("older", 1).unwrap();
        fs::write(root.join("b"), b"older").unwrap();
        s.finish("older", 2).unwrap();
        let crashed = s.begin_with_owner("crashed", 3, 0).unwrap();
        fs::write(root.join("a"), b"partial").unwrap();
        assert!(s.share_active(4).unwrap());
        fs::write(root.join("a"), b"later run").unwrap();
        fs::write(root.join("new"), b"later run").unwrap();
        if restore {
            s.recover_turn(&crashed, 5, true, None).unwrap();
        } else {
            s.recover_with_dead_owners(5, &[0]).unwrap();
        }
        assert_eq!(fs::read(root.join("a")).unwrap(), b"later run");
        assert_eq!(fs::read(root.join("new")).unwrap(), b"later run");
        let (record, shared) = s.record_with_overlap("crashed").unwrap().unwrap();
        assert_eq!((record.status, record.changes.len(), shared), (TurnStatus::Complete, 0, true));
        s.undo("older", 6).unwrap();
        assert_eq!(fs::read(root.join("b")).unwrap(), b"before");
        assert_eq!(fs::read(root.join("a")).unwrap(), b"later run");
    }
}

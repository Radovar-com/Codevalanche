#[path = "../../../../src-tauri/src/commands/authorities/update_fn3_crash_capture.rs"]
mod capture;
use codevalanche_agent_runtime::AgentError;
use codevalanche_fs_journal::turn::{TurnStatus, TurnStore};
/// The agent was heard until now.
fn last_sign() -> Option<i64> {
    Some(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64)
}
fn fixture(
    owner: u32,
) -> (
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
    TurnStore,
) {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("owned synthetic fixture root");
    let temporary = tempfile::tempdir_in(base).unwrap();
    let root = temporary.path().join("workspace");
    let profile = temporary.path().join("profile");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("file.txt"), b"before\n").unwrap();
    let turns = TurnStore::open(&root, &profile).unwrap();
    turns.begin_with_owner("old-run", 1, owner).unwrap();
    std::fs::write(root.join("file.txt"), b"committed partial\r\n").unwrap();
    (temporary, root, profile, turns)
}
#[test]
fn closed_dead_capture_preserves_partial_bytes_and_undo_before_admitting_once() {
    let (_temporary, root, profile, turns) = fixture(0);
    let calls = std::cell::Cell::new(0);
    capture::begin_after_closed_crash(&turns, "new-run", 2, std::process::id(), &[], true, |old: &codevalanche_fs_journal::turn::TurnRecord| {
        assert_eq!((old.id.as_str(), old.owner_pid), ("old-run", 0));
        calls.set(calls.get() + 1);
        Ok(last_sign())
    })
    .expect("a verified dead producer's closed partial capture must not block the new run");
    assert_eq!(calls.get(), 1);
    assert_eq!(
        std::fs::read(root.join("file.txt")).unwrap(),
        b"committed partial\r\n"
    );
    assert_eq!(
        turns
            .list()
            .unwrap()
            .iter()
            .find(|t| t.id == "old-run")
            .unwrap()
            .status,
        TurnStatus::Complete
    );
    let reopened = TurnStore::open(&root, &profile).unwrap();
    capture::begin_after_closed_crash(&reopened, "new-run", 3, std::process::id(), &[], true, |_| {
        panic!("replay grants no second closure or tool execution")
    })
    .unwrap();
    assert_eq!(reopened.list().unwrap().len(), 2);
    reopened.finish("new-run", 4).unwrap();
    reopened.undo("old-run", 5).unwrap();
    assert_eq!(std::fs::read(root.join("file.txt")).unwrap(), b"before\n");
    reopened.redo("old-run", 6).unwrap();
    assert_eq!(
        std::fs::read(root.join("file.txt")).unwrap(),
        b"committed partial\r\n"
    );
}
#[test]
fn live_or_unproved_producer_keeps_its_active_capture_and_partial_files() {
    let (_temporary, root, _profile, turns) = fixture(std::process::id());
    let refused =
        capture::begin_after_closed_crash(&turns, "new-run", 2, std::process::id(), &[], true, |_| {
            panic!("same live owner must stay blocked")
        })
        .unwrap_err();
    assert_eq!(refused.code, "lock_busy");
    assert_eq!(
        std::fs::read(root.join("file.txt")).unwrap(),
        b"committed partial\r\n"
    );
    let (_temporary, root, _profile, turns) = fixture(0);
    let refused =
        capture::begin_after_closed_crash(&turns, "new-run", 2, std::process::id(), &[], true, |_| {
            Err(AgentError::new(
                409,
                "turn_custody_writer_alive",
                "turn_custody_writer_alive",
            ))
        })
        .unwrap_err();
    assert_eq!(refused.code, "turn_custody_writer_alive");
    assert_eq!(turns.list().unwrap()[0].status, TurnStatus::Active);
    assert_eq!(
        std::fs::read(root.join("file.txt")).unwrap(),
        b"committed partial\r\n"
    );
}
#[test]
fn uncertain_restore_intent_is_not_bypassed_or_rolled_back_by_new_capture() {
    let (_temporary, root, profile, turns) = fixture(0);
    let state = std::fs::read_dir(profile.join("agent-turns"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    std::fs::write(state.join("restore.json"), b"uncertain restore fixture").unwrap();
    let refused =
        capture::begin_after_closed_crash(&turns, "new-run", 2, std::process::id(), &[], true, |_| Ok(last_sign()))
            .unwrap_err();
    assert_eq!(refused.code, "transaction_state");
    assert_eq!(
        std::fs::read(root.join("file.txt")).unwrap(),
        b"committed partial\r\n"
    );
    assert_eq!(turns.list().unwrap()[0].status, TurnStatus::Active);
}

#[test]
fn concurrent_seal_is_idempotent_and_never_captures_later_human_edits() {
    let (_temporary, root, _profile, turns) = fixture(0);
    capture::begin_after_closed_crash(&turns, "new-run", 4, std::process::id(), &[], true, |old: &codevalanche_fs_journal::turn::TurnRecord| {
        turns.close_crashed(old, 2, last_sign()).unwrap();
        std::fs::write(root.join("file.txt"), b"later human edit\n").unwrap();
        Ok(last_sign())
    })
    .unwrap();
    assert_eq!(
        std::fs::read(root.join("file.txt")).unwrap(),
        b"later human edit\n"
    );
    turns.finish("new-run", 5).unwrap();
    assert_eq!(
        turns.undo("old-run", 6).unwrap_err().code,
        codevalanche_fs_journal::FsErrorCode::StaleBaseline
    );
    assert_eq!(
        std::fs::read(root.join("file.txt")).unwrap(),
        b"later human edit\n"
    );
    assert_eq!(turns.list().unwrap().len(), 2);
}
#[test]
fn stale_closure_proof_never_finishes_a_resumed_live_interval() {
    let (_temporary, root, _profile, turns) = fixture(0);
    let refused =
        capture::begin_after_closed_crash(&turns, "new-run", 4, std::process::id(), &[], true, |old: &codevalanche_fs_journal::turn::TurnRecord| {
            turns.close_crashed(old, 2, last_sign()).unwrap();
            turns
                .begin_with_owner("old-run", 3, std::process::id())
                .unwrap();
            std::fs::write(root.join("file.txt"), b"live owner bytes\n").unwrap();
            Ok(last_sign())
        })
        .unwrap_err();
    assert_eq!(refused.code, "stale_baseline");
    let active = turns.list().unwrap().remove(0);
    assert_eq!(active.status, TurnStatus::Active);
    assert_eq!(active.owner_pid, std::process::id());
    assert_eq!(
        std::fs::read(root.join("file.txt")).unwrap(),
        b"live owner bytes\n"
    );
}
#[test]
fn missing_unknown_or_transferred_custody_cannot_finalize_a_crashed_capture() {
    for code in [
        "fn3_custody_missing",
        "turn_custody_owner_unknown",
        "turn_custody_writer_alive",
    ] {
        let (_temporary, root, _profile, turns) = fixture(0);
        let refused =
            capture::begin_after_closed_crash(&turns, "new-run", 2, std::process::id(), &[], true, |_| {
                Err(AgentError::new(409, code, code))
            })
            .unwrap_err();
        assert_eq!(refused.code, code);
        assert_eq!(turns.list().unwrap().len(), 1);
        assert_eq!(turns.list().unwrap()[0].status, TurnStatus::Active);
        assert_eq!(
            std::fs::read(root.join("file.txt")).unwrap(),
            b"committed partial\r\n"
        );
    }
}

#[path = "../../../../src-tauri/src/commands/authorities/update_fn3_spawn_diagnostic.rs"]
mod diagnostic;
#[test]
fn reconciliation_journal_reasons_are_bounded_and_do_not_copy_closure_error_details() {
    for code in [
        "fn3_custody_missing",
        "turn_custody_owner_unknown",
        "turn_custody_closed_proof_invalid",
        "stale_baseline",
        "closed_capture_preserved",
    ] {
        assert_eq!(
            diagnostic::details("run_bound", diagnostic::Phase::Snapshot, code)["reason"],
            code
        );
    }
    let row = diagnostic::details(
        "run_bound",
        diagnostic::Phase::Snapshot,
        "turn_custody_writer_alive:private OS path must never be copied",
    );
    assert_eq!(row["reason"], "turn_custody_writer_alive");
    assert!(!row.to_string().contains("private OS"));
}

#[test]
fn mission_worker_snapshots_use_separate_checkouts_but_same_checkout_stays_exclusive() {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("owned synthetic fixture root");
    let temporary = tempfile::tempdir_in(base).unwrap();
    let project = temporary.path().join("workspace");
    let profile = temporary.path().join("profile");
    let checkout_a = project.join(".creator-worktrees/worker-a");
    let checkout_b = project.join(".creator-worktrees/worker-b");
    for root in [&project, &checkout_a, &checkout_b] {
        std::fs::create_dir_all(root).unwrap();
        std::fs::write(root.join("file.txt"), b"before\n").unwrap();
    }
    let owner = std::process::id();
    assert_eq!(capture::snapshot_root(&project, None), project.as_path());
    let store = |checkout: &std::path::Path| {
        TurnStore::open(capture::snapshot_root(&project, Some(checkout)), &profile).unwrap()
    };
    let first = store(&checkout_a);
    capture::begin_after_closed_crash(&first, "worker-a", 1, owner, &[], true, |_| {
        panic!("the first checkout has no old owner")
    }).unwrap();

    let same = store(&checkout_a);
    let refused = capture::begin_after_closed_crash(&same, "duplicate", 2, owner, &[], true, |_| {
        panic!("a live writer cannot be reconciled")
    }).unwrap_err();
    assert_eq!(refused.code, "lock_busy");

    let second = store(&checkout_b);
    capture::begin_after_closed_crash(&second, "worker-b", 3, owner, &[], true, |_| {
        panic!("the second checkout has no old owner")
    }).expect("distinct authorized worker checkouts must admit two simultaneous snapshots");

    std::fs::write(checkout_a.join("file.txt"), b"worker A\n").unwrap();
    std::fs::write(checkout_b.join("file.txt"), b"worker B\n").unwrap();
    first.finish("worker-a", 4).unwrap();
    second.finish("worker-b", 4).unwrap();
    store(&checkout_a).undo("worker-a", 5).unwrap();
    assert_eq!(std::fs::read(checkout_a.join("file.txt")).unwrap(), b"before\n");
    assert_eq!(std::fs::read(checkout_b.join("file.txt")).unwrap(), b"worker B\n");
    assert_eq!(std::fs::read(project.join("file.txt")).unwrap(), b"before\n");
}
#[test]
fn a_restore_cut_off_by_a_second_crash_ends_before_the_next_message() {
    use codevalanche_fs_journal::turn::TurnObserver;
    let (_temporary, root, profile, mut turns) = fixture(0);
    let dead = turns.record("old-run").unwrap().unwrap();
    turns.set_observer(Some(TurnObserver::new(|point| assert!(point != "restore:intent-durable", "simulated crash"))));
    let restore = std::panic::AssertUnwindSafe(|| turns.recover_turn(&dead, 2, true, last_sign()));
    assert!(std::panic::catch_unwind(restore).is_err());
    drop(turns);
    let turns = TurnStore::open(&root, &profile).unwrap();
    capture::begin_after_closed_crash(&turns, "new-run", 3, std::process::id(), &[], true, |_| Ok(last_sign())).unwrap();
    assert_eq!(std::fs::read(root.join("file.txt")).unwrap(), b"before\n");
    assert_eq!(turns.record("old-run").unwrap().unwrap().status, TurnStatus::Undone);
    assert_eq!(turns.record("new-run").unwrap().unwrap().status, TurnStatus::Active);
}
/// The app came back after a crash with the process number it had. The dead process' turn is
/// closed like any other dead owner's, and only with the closure proof.
#[test]
#[cfg(any(windows, target_os = "linux"))]
fn a_dead_turn_with_this_process_own_number_is_closed_only_with_its_proof() {
    let owner = std::process::id();
    let (_temporary, _root, profile, turns) = fixture(owner);
    let manifest = std::fs::read_dir(profile.join("agent-turns")).unwrap()
        .map(|state| state.unwrap().path().join("turns/old-run.json")).find(|path| path.exists()).unwrap();
    let mut saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    saved["ownerStart"] = "0".repeat(64).into();
    std::fs::write(&manifest, saved.to_string()).unwrap();
    let refused = capture::begin_after_closed_crash(&turns, "new-run", 2, owner, &[], true, |_| {
        Err(AgentError::new(409, "turn_custody_writer_alive", "a writer is left"))
    }).unwrap_err();
    assert_eq!(refused.code, "turn_custody_writer_alive");
    assert_eq!(turns.record("old-run").unwrap().unwrap().status, TurnStatus::Active);
    capture::begin_after_closed_crash(&turns, "new-run", 3, owner, &[], true, |_| Ok(last_sign())).unwrap();
    assert_eq!(turns.record("old-run").unwrap().unwrap().status, TurnStatus::Complete);
    assert_eq!(turns.record("new-run").unwrap().unwrap().status, TurnStatus::Active);
}
/// 25 Dec 2026: everything killed at once on Linux, the guardian too, so nobody is left to say the old
/// writer ended. Every later message in that project was refused. It is a folder somebody else holds:
/// the run goes on without Undo (`turn_limit.rs`), and the old turn stays as it is, with its files.
#[test]
fn a_turn_whose_guardian_died_with_the_app_leaves_the_next_one_without_undo_instead_of_refusing_it() {
    let (_temporary, root, _profile, turns) = fixture(0);
    let code = "turn_guardian_writer_not_closed";
    let refused = capture::begin_after_closed_crash(&turns, "new-run", 2, std::process::id(), &[], true, |_| {
        Err(AgentError::new(409, code, code))
    }).unwrap_err();
    assert_eq!(refused.code, "lock_busy");
    assert_eq!(turns.list().unwrap().len(), 1);
    assert_eq!(turns.record("old-run").unwrap().unwrap().status, TurnStatus::Active);
    assert_eq!(std::fs::read(root.join("file.txt")).unwrap(), b"committed partial\r\n");
}

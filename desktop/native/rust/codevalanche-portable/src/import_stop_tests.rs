//! An import stopped before each of its writes leaves the destination as it was.
//! The last step is one rename, after which the profile is whole.
use super::*;
use codevalanche_missions::{AgentState, MissionsStore, NewAgent, NewProject, Settings};
use codevalanche_store::{Store, StoreOptions};
use std::cell::RefCell;
use std::panic::{catch_unwind, AssertUnwindSafe};

thread_local! {
    /// The steps seen, and the one to stop at.
    static STEPS: RefCell<(Vec<String>, Option<usize>)> = const { RefCell::new((Vec::new(), None)) };
}

pub(super) fn reached(name: &str) {
    let stop = STEPS.with_borrow_mut(|(seen, at)| {
        seen.push(name.to_owned());
        *at == Some(seen.len())
    });
    if stop {
        panic!("stopped at {name}");
    }
}

/// Runs an import that stops at the `at`-th step; the steps it reached.
fn import(archive: &Path, dest: &Path, at: Option<usize>) -> (bool, Vec<String>) {
    STEPS.set((Vec::new(), at));
    let done = catch_unwind(AssertUnwindSafe(|| transfer(false, archive, dest)))
        .is_ok_and(|result| result.is_ok());
    let (seen, _) = STEPS.take();
    (done, seen)
}

fn missions(root: &Path) -> MissionsStore {
    let options = StoreOptions { backup_interval: None, ..Default::default() };
    let (db, report) = Store::open(root.join("codevalanche-store/codevalanche.db"), options).unwrap();
    MissionsStore::after_open(std::sync::Arc::new(db), &report).unwrap()
}

/// Every setting, project, agent and message is there, and the agent is held.
fn assert_whole(root: &Path) {
    assert!(root.join(paths::SETTINGS).exists() && root.join("harness-choices.json").exists());
    let store = missions(root);
    assert_eq!(store.project("ws1").unwrap().unwrap().settings.goal, "Invented goal");
    assert_eq!(store.agent("a1").unwrap().unwrap().state, AgentState::Cancelled);
    assert!(store.pending_inbox("ws1", "a1").unwrap().is_empty());
    let kept: i64 = store
        .transaction(|db, _| {
            Ok(db.query_row("SELECT count(*) FROM missions_inbox WHERE body='Invented note'", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(kept, 1);
}

#[test]
fn an_import_stopped_anywhere_leaves_the_destination_absent_or_whole() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join(paths::SETTINGS), b"{}").unwrap();
    fs::write(source.join("harness-choices.json"), b"{}").unwrap();
    let store = missions(&source);
    store
        .ensure_project(NewProject {
            workspace_id: "ws1".into(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            coordinator_conversation_id: "chat1".into(),
            model_id: None,
            settings: Settings { goal: "Invented goal".into(), ..Settings::default() },
            migrated_from: None,
        })
        .unwrap();
    store
        .insert_agents(vec![NewAgent {
            agent_id: "a1".into(),
            workspace_id: "ws1".into(),
            conversation_id: "chat2".into(),
            title: "Example".into(),
            instructions: "Invented task".into(),
            state: AgentState::Queued,
            worktree_path: None,
        }])
        .unwrap();
    store.push_inbox("ws1", "a1", "message", "Invented note").unwrap();
    drop(store);
    let archive = dir.path().join("archive");
    transfer(true, &source, &archive).unwrap();
    let bytes = fs::read(&archive).unwrap();

    let (done, steps) = import(&archive, &dir.path().join("whole"), None);
    assert!(done);
    assert_whole(&dir.path().join("whole"));
    for wanted in ["database", "empty-database", "rows", "mark", "committed", "publish", "published"] {
        assert!(steps.iter().any(|s| s == wanted), "{wanted} not in {steps:?}");
    }

    for at in 1..=steps.len() {
        let dest = dir.path().join(format!("dest-{at}"));
        let (done, seen) = import(&archive, &dest, Some(at));
        assert!(!done);
        assert_eq!(seen, steps[..at]);
        if steps[at - 1] == "published" {
            assert_whole(&dest);
            continue;
        }
        assert!(!dest.exists(), "stopped at {}", steps[at - 1]);
        // The archive is untouched and the same import still works.
        assert_eq!(fs::read(&archive).unwrap(), bytes);
        assert!(import(&archive, &dest, None).0);
        assert_whole(&dest);
    }

    // An empty folder chosen by the owner stays empty until everything is verified.
    let publish = steps.iter().position(|s| s == "publish").unwrap() + 1;
    for at in 1..=publish {
        let dest = dir.path().join(format!("empty-{at}"));
        fs::create_dir(&dest).unwrap();
        assert!(!import(&archive, &dest, Some(at)).0);
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 0, "stopped at {}", steps[at - 1]);
        assert!(import(&archive, &dest, None).0);
        assert_whole(&dest);
    }
}

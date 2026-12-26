//! What an imported profile starts by itself: nothing. The real transfer, store
//! and engine; only the agents' runtime is simulated.
use codevalanche_missions::*;
use codevalanche_store::{Store, StoreOptions};
use std::{
    fs,
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
};

const WS: &str = "ws1";

#[derive(Default)]
struct Host {
    /// (conversation, prompt) of every turn the engine asked for.
    started: Mutex<Vec<(String, String)>>,
}

impl Host {
    fn started(&self) -> Vec<(String, String)> {
        self.started.lock().unwrap().clone()
    }
    fn carrying(&self, words: &str) -> usize {
        self.started().iter().filter(|(_, prompt)| prompt.contains(words)).count()
    }
}

impl Ports for Host {
    fn now_ms(&self) -> i64 {
        1_800_000_000_000
    }
    fn create_conversation(&self, _: &Project, _: &str, key: &str) -> MissionsResult<String> {
        Ok(format!("chat-{key}"))
    }
    fn create_worktree(&self, _: &Project, conversation: &str) -> MissionsResult<String> {
        Ok(format!("copy-{conversation}"))
    }
    fn start_run(&self, _: &Project, start: &RunStart) -> MissionsResult<String> {
        self.started
            .lock()
            .unwrap()
            .push((start.conversation_id.clone(), start.prompt.clone()));
        Ok(format!("run-{}", start.key))
    }
    fn expected_run_id(&self, start: &RunStart) -> Option<String> {
        Some(format!("run-{}", start.key))
    }
    fn lookup_admission(&self, _: &Project, _: &RunStart, _: &str) -> MissionsResult<Option<String>> {
        Ok(None)
    }
    fn observe(&self, _: &str) -> Option<Observation> {
        Some(Observation { phase: Phase::Running, answer: String::new(), error: None, seq: 1 })
    }
    fn steer(&self, _: &str, _: &str) -> bool {
        false
    }
    fn cancel(&self, _: &str) {}
    fn post(&self, _: &Project, _: &str, _: &str) -> MissionsResult<()> {
        Ok(())
    }
    fn append_memory(&self, _: &Project, file: &str, _: &str) -> MissionsResult<String> {
        Ok(file.into())
    }
}

/// Opens the profile the way the desktop does.
fn open(root: &Path) -> (Missions, Arc<Host>) {
    let (db, report) = Store::open(
        root.join("codevalanche-store/codevalanche.db"),
        StoreOptions { backup_interval: None, ..Default::default() },
    )
    .unwrap();
    let host = Arc::new(Host::default());
    let store = MissionsStore::after_open(Arc::new(db), &report).unwrap();
    store.reconcile_restore(|| Ok(vec![])).unwrap();
    let engine = Missions::new(store, host.clone());
    engine.set_launch_on_poll(true);
    (engine, host)
}

fn owner_writes(engine: &Missions, run: &str, words: &str) {
    engine
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            coordinator_conversation_id: "chat-coordinator".into(),
            run_id: run.into(),
            model_id: None,
            words: words.into(),
            by_missions: false,
        })
        .unwrap();
}

fn transfer(action: &str, input: &Path, output: &Path) {
    let exe = std::env::var_os("PORTABLE_TEST_SHELL")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_codevalanche-portable").into());
    assert!(Command::new(exe).arg(action).arg(input).arg(output).status().unwrap().success());
}

/// A project with one agent still in the queue, and words for it and for the
/// Coordinator that nobody has read yet.
fn queued_profile(root: &Path) {
    fs::create_dir_all(root).unwrap();
    fs::write(root.join("settings.json"), "{}").unwrap();
    let (engine, _) = open(root);
    owner_writes(&engine, "run-before", "Prepare the invented report");
    engine
        .store
        .insert_agents(vec![NewAgent {
            agent_id: "a1".into(),
            workspace_id: WS.into(),
            conversation_id: "chat-agent".into(),
            title: "Report".into(),
            instructions: "OLD-TASK: send the invented letter".into(),
            state: AgentState::Queued,
            worktree_path: None,
        }])
        .unwrap();
    engine.store.push_inbox(WS, "a1", "message", "OLD-NOTE for the agent").unwrap();
    engine.store.push_inbox(WS, COORDINATOR, "message", "OLD-NOTE for the coordinator").unwrap();
    let read = engine.store.push_inbox(WS, "a1", "message", "READ-NOTE").unwrap();
    engine.store.mark_delivered(vec![read], Some("run-earlier".into())).unwrap();
}

fn inbox(engine: &Missions) -> Vec<(String, Option<String>)> {
    engine
        .store
        .transaction(|db, _| {
            let mut query = db.prepare("SELECT body,delivered_run_id FROM missions_inbox ORDER BY id")?;
            let rows = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .unwrap()
}

#[test]
fn an_unrelated_question_after_an_import_starts_no_agent_and_sends_no_old_words() {
    let tmp = tempfile::tempdir().unwrap();
    let (source, archive, target) =
        (tmp.path().join("source"), tmp.path().join("p.cvprofile"), tmp.path().join("target"));
    queued_profile(&source);
    transfer("--profile-export", &source, &archive);
    transfer("--profile-import", &archive, &target);

    for boot in 0..2 {
        let (engine, host) = open(&target);
        engine.tick(WS).unwrap();
        owner_writes(&engine, &format!("run-new-{boot}"), "An unrelated question");
        engine.tick(WS).unwrap();
        engine.tick(WS).unwrap();
        assert_eq!(
            (host.carrying("OLD-TASK"), host.carrying("OLD-NOTE"), host.started().len()),
            (0, 0, 0),
            "old agent turns, old words sent, all turns"
        );
        // Nothing is lost: the agent, its task and every message are still there.
        let agent = engine.store.agent("a1").unwrap().unwrap();
        assert_eq!(agent.instructions, "OLD-TASK: send the invented letter");
        let words = inbox(&engine);
        for old in ["OLD-NOTE for the agent", "OLD-NOTE for the coordinator"] {
            assert_eq!(words.iter().filter(|(body, _)| body == old).count(), 1);
            assert!(words.contains(&(old.into(), Some("held_after_restore".into()))), "{words:?}");
        }
        assert!(words.contains(&("READ-NOTE".into(), Some("run-earlier".into()))));
    }

    // The owner writing to that agent is what starts it, once.
    let (engine, host) = open(&target);
    engine.message_agent(WS, "a1", "NEW-WORDS from the owner", false).unwrap();
    engine.tick(WS).unwrap();
    engine.tick(WS).unwrap();
    assert_eq!((host.carrying("NEW-WORDS"), host.started().len()), (1, 1), "{:?}", host.started());
}

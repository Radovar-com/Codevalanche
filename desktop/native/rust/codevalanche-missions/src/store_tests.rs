use std::sync::Arc;

use codevalanche_store::{Store, StoreOptions};

use crate::*;

#[test]
fn committed_mission_work_wakes_once_after_commit_and_never_on_rollback() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static WAKES: AtomicUsize = AtomicUsize::new(0);
    let temp = tempfile::tempdir().unwrap();
    let store = open(&temp);
    let route = store.clone();
    store.on_mission_change(|| { WAKES.fetch_add(1, Ordering::SeqCst); });
    route.ensure_project(project("queued")).unwrap();
    assert_eq!(WAKES.load(Ordering::SeqCst), 1);
    assert!(store.project("queued").unwrap().is_some());
    route.transaction(|_, _| Ok(())).unwrap();
    let failed: MissionsResult<()> = route.transaction(|conn, _| {
        conn.execute("UPDATE missions_projects SET revision = revision + 1", [])?;
        Err(MissionsError::new(409, "rollback", "rollback"))
    });
    assert!(failed.is_err());
    assert_eq!(WAKES.load(Ordering::SeqCst), 1);
}

pub(crate) fn open(dir: &tempfile::TempDir) -> MissionsStore {
    let options = StoreOptions {
        backup_interval: None,
        ..StoreOptions::default()
    };
    let path = dir.path().join("codevalanche.db");
    // The store's OS lock is held by an open file. A test that reopens its
    // store can find the lock still held for a moment by a child process that
    // another test thread is starting (`git`): between fork and exec the
    // child shares every open file, the lock file included, until exec closes
    // it. Seen under load as `AlreadyOpen` on the test's own private folder.
    // So the reopen waits for that moment to pass; a store that is really
    // still open somewhere keeps failing after the wait.
    let deadline = std::time::Instant::now() + REOPEN_WAIT;
    loop {
        match Store::open(&path, options.clone()) {
            Ok((store, _)) => return MissionsStore::new(Arc::new(store)),
            Err(codevalanche_store::StoreError::AlreadyOpen(_)) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(e) => panic!("open the test store: {e:?}"),
        }
    }
}

/// How long `open` waits for a lock held only by a child between fork and exec.
const REOPEN_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

#[test]
fn a_store_that_is_really_still_open_is_still_refused_after_the_wait() {
    let dir = tempfile::tempdir().unwrap();
    let held = open(&dir);
    let started = std::time::Instant::now();
    let refused = std::panic::catch_unwind(|| open(&dir));
    assert!(refused.is_err(), "a second opener never gets the store");
    assert!(started.elapsed() >= REOPEN_WAIT, "it gave up only after the wait");
    drop(held);
    drop(open(&dir));
}

pub(crate) fn project(ws: &str) -> NewProject {
    NewProject {
        workspace_id: ws.into(),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        coordinator_conversation_id: format!("cwc_coord_{ws}"),
        model_id: Some("claude-sonnet".into()),
        settings: Settings {
            goal: "Ship the shop".into(),
            ..Settings::default()
        },
        migrated_from: None,
    }
}

pub(crate) fn agent(ws: &str, id: &str) -> NewAgent {
    NewAgent {
        agent_id: id.into(),
        workspace_id: ws.into(),
        conversation_id: format!("cwc_{id}"),
        title: format!("Agent {id}"),
        instructions: "Do the thing.".into(),
        state: AgentState::Queued,
        worktree_path: None,
    }
}

#[test]
fn project_is_created_once_and_keeps_its_first_values() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    let first = store.ensure_project(project("ws1")).unwrap();
    assert_eq!(first.lifecycle, Lifecycle::Active);
    assert_eq!(first.settings.goal, "Ship the shop");
    assert_eq!(first.revision, 1);
    let mut again = project("ws1");
    again.settings.goal = "Other".into();
    let second = store.ensure_project(again).unwrap();
    assert_eq!(second, first);
    assert_eq!(store.projects().unwrap().len(), 1);
}

#[test]
fn project_update_bumps_revision_only_on_change_and_rolls_back_on_refusal() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    store.ensure_project(project("ws1")).unwrap();
    let same = store.update_project("ws1", |_| Ok(())).unwrap();
    assert_eq!(same.revision, 1);
    let changed = store
        .update_project("ws1", |p| {
            p.settings.goal = "Changed".into();
            p.settings_revision += 1;
            Ok(())
        })
        .unwrap();
    assert_eq!((changed.revision, changed.settings_revision, changed.settings.goal.as_str()), (2, 1, "Changed"));
    let refused = store.update_project("ws1", |p| {
        p.lifecycle = Lifecycle::Archived;
        Err(MissionsError::conflict("projects_settings_revision_stale", "stale"))
    });
    assert_eq!(refused.unwrap_err().code, "projects_settings_revision_stale");
    assert_eq!(store.project("ws1").unwrap().unwrap().lifecycle, Lifecycle::Active);
    assert_eq!(
        store.update_project("missing", |_| Ok(())).unwrap_err().code,
        "projects_mode_unavailable"
    );
}

#[test]
fn agents_insert_idempotently_and_keep_revisions() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    store.ensure_project(project("ws1")).unwrap();
    let made = store.insert_agents(vec![agent("ws1", "a1"), agent("ws1", "a2")]).unwrap();
    assert_eq!(made.len(), 2);
    assert!(made.iter().all(|a| a.state == AgentState::Queued && a.revision == 1 && a.unread));
    let again = store.insert_agents(vec![agent("ws1", "a1")]).unwrap();
    assert_eq!(again[0], made[0]);
    assert_eq!(store.agents("ws1").unwrap().len(), 2);
    assert_eq!(
        store.agent_by_conversation("ws1", "cwc_a2").unwrap().unwrap().agent_id,
        "a2"
    );

    let working = store
        .update_agent("a1", None, |a| {
            a.state = AgentState::Working;
            a.run_id = Some("run_1".into());
            Ok(())
        })
        .unwrap();
    assert_eq!((working.state, working.revision), (AgentState::Working, 2));
    let stale = store.update_agent("a1", Some(1), |a| {
        a.state = AgentState::Done;
        Ok(())
    });
    assert_eq!(stale.unwrap_err().code, "projects_task_revision_stale");
    let done = store
        .update_agent("a1", Some(2), |a| {
            a.state = AgentState::Done;
            Ok(())
        })
        .unwrap();
    assert_eq!(done.revision, 3);
    assert_eq!(
        store.update_agent("nope", None, |_| Ok(())).unwrap_err().code,
        "missions_agent_not_found"
    );
}

#[test]
fn an_agent_needs_its_project() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    assert!(store.insert_agents(vec![agent("ws-none", "a1")]).is_err());
}

#[test]
fn only_the_eight_states_can_be_stored() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    store.ensure_project(project("ws1")).unwrap();
    store.insert_agents(vec![agent("ws1", "a1")]).unwrap();
    let bad = store.transaction(|conn, _| {
        conn.execute("UPDATE missions_agents SET state = 'paused' WHERE agent_id = 'a1'", [])?;
        Ok(())
    });
    assert!(bad.is_err());
    for state in AgentState::ALL {
        assert_eq!(AgentState::parse(state.as_str()), Some(state));
        store
            .update_agent("a1", None, move |a| {
                a.state = state;
                Ok(())
            })
            .unwrap();
    }
    assert_eq!(AgentState::parse("paused"), None);
}

#[test]
fn inbox_delivers_in_order_once() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    store.ensure_project(project("ws1")).unwrap();
    let a = store.push_inbox("ws1", "a1", "queue", "first").unwrap();
    let b = store.push_inbox("ws1", "a1", "correction", "second").unwrap();
    store.push_inbox("ws1", COORDINATOR, "result", "for the coordinator").unwrap();
    let pending = store.pending_inbox("ws1", "a1").unwrap();
    assert_eq!(pending.iter().map(|i| i.body.as_str()).collect::<Vec<_>>(), ["first", "second"]);
    assert_eq!(store.mark_delivered(vec![a], Some("run_9".into())).unwrap(), 1);
    assert_eq!(store.mark_delivered(vec![a, b], Some("run_10".into())).unwrap(), 1);
    assert!(store.pending_inbox("ws1", "a1").unwrap().is_empty());
    assert_eq!(store.pending_inbox("ws1", COORDINATOR).unwrap().len(), 1);
    store.push_inbox("ws1", "a1", "queue", "dropped").unwrap();
    assert_eq!(store.discard_pending("ws1", "a1").unwrap(), 1);
    assert!(store.pending_inbox("ws1", "a1").unwrap().is_empty());
}

#[test]
fn posts_are_recorded_once_and_survive_reopen() {
    let dir = tempfile::tempdir().unwrap();
    {
        let store = open(&dir);
        store.ensure_project(project("ws1")).unwrap();
        assert!(store.record_post("p1", "ws1", "a1", Some("run_1"), "result", "m1").unwrap());
        assert!(!store.record_post("p1", "ws1", "a1", Some("run_1"), "result", "m1").unwrap());
    }
    let store = open(&dir);
    assert!(store.has_post("p1").unwrap());
    assert!(!store.has_post("p2").unwrap());
    assert_eq!(store.posts("ws1").unwrap().len(), 1);
}

#[test]
fn settings_read_old_rows_with_defaults() {
    let parsed: Settings = serde_json::from_str(
        r#"{"goal":"g","localAccess":false,"preapprovedFolderPaths":["/x"],"useWorktrees":true}"#,
    )
    .unwrap();
    // n10 A2 (K14): 20 minutes to the nudge.
    assert_eq!(parsed.nudge_after_seconds, 1_200);
    assert_eq!(parsed.restart_after_seconds, 300);
    assert_eq!(parsed.give_up_after_seconds, 600);
    assert!(parsed.use_worktrees && !parsed.local_access);
}

/// 8 Dec 2026: the Coordinator and its agents have no level chip any more, so
/// the two settings that served the chips are gone. A project saved by a build
/// that had them still reads, and they are not written back.
#[test]
fn settings_saved_with_the_old_level_chips_still_read() {
    let parsed: Settings = serde_json::from_str(
        r#"{"goal":"g","localAccess":true,"coordinatorModeHarness":"claude-code","agentModesWritten":{"cwc_a":"acceptEdits"}}"#,
    )
    .unwrap();
    assert!(parsed.local_access);
    assert_eq!(parsed.goal, "g");
    let back = serde_json::to_value(&parsed).unwrap();
    assert!(back.get("coordinatorModeHarness").is_none() && back.get("agentModesWritten").is_none(), "{back}");
}

#[test]
fn a_run_usage_is_recorded_once_and_replaced_by_its_later_report() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir);
    let record = |total: u64, at: i64| UsageRecord {
        run_id: "run_1".into(),
        workspace_id: "ws1".into(),
        conversation_id: "cwc_1".into(),
        model_id: Some("m".into()),
        input: Some(total - 1),
        output: Some(1),
        cache_read: None,
        cache_write: None,
        total,
        recorded_at_ms: at,
    };
    store.record_usage(&record(10, 1)).unwrap();
    store.record_usage(&record(30, 2)).unwrap();
    // The new numbers, at the first report's time: a report told again never
    // moves old use into a later period or budget (F09).
    assert_eq!(store.usage("ws1").unwrap(), vec![record(30, 1)]);
    assert!(store.usage("ws2").unwrap().is_empty());
}

#[test]
fn missing_database_recovers_coordinator_and_five_agents_across_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("codevalanche.db");
    let store = open(&dir);
    let mission = store.ensure_project(project("team")).unwrap();
    let agents = store.insert_agents((1..=5).map(|id| agent("team", &format!("a{id}"))).collect()).unwrap();
    let copy = store.database().backup_now().unwrap();
    drop(store);
    std::fs::rename(&path, dir.path().join("detached.db")).unwrap();

    for attempt in 0..3 {
        let (db, report) = Store::open_with_pre_migration_observer(
            &path, StoreOptions::default(), |_, _| panic!("unexpected migration"),
        ).unwrap();
        let store = MissionsStore::new(Arc::new(db));
        assert_eq!(store.project("team").unwrap().as_ref(), Some(&mission));
        assert!(!report.created);
        if attempt == 0 {
            assert_eq!(report.recovery.unwrap().restored_from.as_ref(), Some(&copy));
        } else {
            assert!(report.recovery.is_none());
        }
        assert_eq!(store.agents("team").unwrap().len(), 5);
        for expected in &agents {
            assert_eq!(store.agent(&expected.agent_id).unwrap().as_ref(), Some(expected));
        }
    }
}

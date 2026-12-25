//! Real online backups, store open reports and polls. Only the host is simulated.
use crate::engine_tests::{setup, start, Fake, WS};
use crate::{AgentState, Lifecycle, Missions, MissionsStore, Phase, COORDINATOR};
use codevalanche_store::{OpenReport, RecoveryCode, Store, StoreOptions};
use std::sync::Arc;
use tempfile::TempDir;

fn reopen(dir: &TempDir, host: &Fake) -> (Missions, OpenReport) {
    let path = dir.path().join("codevalanche.db");
    let (db, report) = Store::open(
        path,
        StoreOptions {
            backup_interval: None,
            ..Default::default()
        },
    )
    .unwrap();
    let store = MissionsStore::after_open(Arc::new(db), &report).unwrap();
    let engine = Missions::new(store, Arc::new(host.clone()));
    engine.set_launch_on_poll(true);
    (engine, report)
}

fn damage(dir: &TempDir) {
    std::fs::write(
        dir.path().join("codevalanche.db"),
        b"broken synthetic store",
    )
    .unwrap();
}

fn poll_together(engine: &Missions) {
    let barrier = std::sync::Barrier::new(4);
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| {
                barrier.wait();
                assert!(engine.tick_all().is_empty());
            });
        }
    });
}

#[test]
fn old_queue_does_not_repeat_five_completed_operations() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    engine.set_launch_on_poll(true);
    assert_eq!(start(&engine, "before", 5)["ok"], true);
    let queued = engine.store.agents(WS).unwrap();
    assert_eq!(queued.len(), 5);
    let mut ids = std::collections::HashSet::new();
    for a in &queued {
        assert_eq!(a.state, AgentState::Queued);
        ids.insert(
            engine
                .store
                .push_inbox(WS, &a.agent_id, "message", "Write it once.")
                .unwrap(),
        );
    }
    let copy = engine.store.database().backup_now().unwrap();
    host.advance_for_tests(1);
    engine.tick(WS).unwrap();
    assert_eq!(host.started_len(), 5);
    for i in 1..=5 {
        host.set(
            &format!("run_{i}"),
            Phase::Finished,
            &format!("saved {i}"),
            4,
        );
        std::fs::write(
            dir.path().join(format!("part-{i}")),
            format!("new result {i}"),
        )
        .unwrap();
    }
    engine.tick(WS).unwrap();
    let messages = host.w().posts.clone();
    assert!(messages.len() >= 5);
    let started = host.started_len();
    drop(engine);
    damage(&dir);
    host.advance_for_tests(-900_000);
    let mut revision = None;
    for boot in 0..=3 {
        let (engine, report) = reopen(&dir, &host);
        if boot == 0 {
            let recovery = report.recovery.unwrap();
            assert_eq!(recovery.code, RecoveryCode::RestoredFromBackup);
            assert_eq!(recovery.restored_from, Some(copy.clone()));
        } else {
            assert!(report.recovery.is_none());
        }
        host.advance_for_tests(30 * 60 * 1000 + 1);
        poll_together(&engine);
        assert_eq!(
            host.started_len(),
            started,
            "duplicate operation on boot {boot}"
        );
        assert_eq!(host.w().posts, messages);
        assert!(host.w().cancels.is_empty());
        let project = engine.store.project(WS).unwrap().unwrap();
        assert_eq!(project.lifecycle, Lifecycle::Stopped);
        assert_eq!(*revision.get_or_insert(project.revision), project.revision);
        for (i, a) in queued.iter().enumerate() {
            assert_eq!(
                std::fs::read_to_string(dir.path().join(format!("part-{}", i + 1))).unwrap(),
                format!("new result {}", i + 1)
            );
            assert!(!engine
                .may_resume_after_restart(WS, &a.conversation_id)
                .unwrap());
            assert!(engine
                .store
                .pending_inbox(WS, &a.agent_id)
                .unwrap()
                .is_empty());
            assert!(engine
                .store
                .delivered_to(WS, &a.agent_id)
                .unwrap()
                .is_empty());
            let retained = engine.store.inbox_items(WS, &a.agent_id, &ids).unwrap();
            assert_eq!(retained.len(), 1);
            assert_eq!(retained[0].body, "Write it once.");
        }
    }
}

#[test]
fn idle_resume_and_old_inbox_are_not_authority_after_restore() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    start(&engine, "idle", 1);
    host.finish("run_1");
    engine.tick(WS).unwrap();
    let a = engine.store.agents(WS).unwrap().remove(0);
    assert!(engine
        .may_resume_after_restart(WS, &a.conversation_id)
        .unwrap());
    engine.store.database().backup_now().unwrap();
    engine
        .task_action(WS, &a.agent_id, None, "stop", None)
        .unwrap();
    drop(engine);
    damage(&dir);
    let (engine, report) = reopen(&dir, &host);
    assert_eq!(
        report.recovery.unwrap().code,
        RecoveryCode::RestoredFromBackup
    );
    assert!(!engine
        .may_resume_after_restart(WS, &a.conversation_id)
        .unwrap());
    assert!(!engine
        .may_resume_interrupted_after_restart(WS, "cwc_coord", "run_coord_1")
        .unwrap());
    assert!(engine
        .may_resume_after_restart(WS, "ordinary_chat")
        .unwrap());
    assert!(engine
        .store
        .pending_inbox(WS, COORDINATOR)
        .unwrap()
        .is_empty());
}

#[test]
fn a_tool_requests_words_held_by_a_restore_do_not_count_as_told() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    start(&engine, "before", 1);
    let a = engine.store.agents(WS).unwrap().remove(0);
    engine.message_agent_identified(WS, &a.agent_id, "Then the docs.", false, Some("call")).unwrap();
    engine.store.database().backup_now().unwrap();
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    assert!(engine.store.pending_inbox(WS, &a.agent_id).unwrap().is_empty());
    assert!(engine.store.delivered_to(WS, &a.agent_id).unwrap().is_empty());
}

#[test]
fn normal_open_keeps_queued_work_and_revision() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    engine.set_launch_on_poll(true);
    start(&engine, "fresh", 5);
    let saved = engine.store.project(WS).unwrap().unwrap();
    engine.store.database().backup_now().unwrap();
    drop(engine);
    let (engine, report) = reopen(&dir, &host);
    assert!(report.recovery.is_none());
    engine
        .store
        .reconcile_restore(|| panic!("ordinary opening scanned the journal"))
        .unwrap();
    assert_eq!(engine.store.project(WS).unwrap().unwrap(), saved);
    engine.tick(WS).unwrap();
    assert_eq!(host.started_len(), 5);
}

#[test]
fn interrupted_restore_without_a_source_path_is_still_a_restore() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    engine.set_launch_on_poll(true);
    start(&engine, "interrupted", 5);
    let copy = engine.store.database().backup_now().unwrap();
    drop(engine);
    std::fs::copy(copy, dir.path().join("codevalanche.db.restore-tmp")).unwrap();
    std::fs::rename(
        dir.path().join("codevalanche.db"),
        dir.path().join("quarantine"),
    )
    .unwrap();
    let (engine, report) = reopen(&dir, &host);
    let recovery = report.recovery.unwrap();
    assert_eq!(recovery.code, RecoveryCode::RestoredFromBackup);
    assert!(recovery.restored_from.is_none());
    poll_together(&engine);
    assert_eq!(host.started_len(), 0);
    assert_eq!(engine.store.agents(WS).unwrap().len(), 5);
}

// The coordinator, agents and conversations were ALL created after the last
// good copy. Only verified runtime observations and current visible chats survive.
#[test]
fn empty_snapshot_recovers_visible_conversations_after_another_crash() {
    let dir = tempfile::tempdir().unwrap();
    let empty = crate::store_tests::open(&dir);
    empty.database().backup_now().unwrap();
    drop(empty);
    let (engine, host) = setup(&dir);
    host.advance_for_tests(1_799_999);
    assert_eq!(start(&engine, "after-copy", 5)["ok"], true);
    for i in 1..=5 {
        host.set(
            &format!("run_{i}"),
            Phase::Finished,
            &format!("answer {i}"),
            4,
        );
    }
    engine.tick(WS).unwrap();
    let live = engine.store.agents(WS).unwrap();
    let owner = engine.store.project(WS).unwrap().unwrap();
    assert_eq!(live.len(), 5);
    let starts = host.started_len();
    let messages = host.w().posts.clone();
    let external = dir.path().join("outside.sqlite.txt");
    std::fs::write(&external, b"user edited after all five agents").unwrap();
    drop(engine);
    damage(&dir);

    let (restored, report) = reopen(&dir, &host);
    assert_eq!(
        report.recovery.unwrap().code,
        RecoveryCode::RestoredFromBackup
    );
    assert!(restored.store.project(WS).unwrap().is_none());
    // Simulate process loss before the runtime's independent journal is verified.
    drop(restored);
    host.advance_for_tests(-1_800_000);
    let mut revision = None;
    for _ in 0..3 {
        let (engine, report) = reopen(&dir, &host);
        assert!(report.recovery.is_none());
        let collected = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|s| {
            for _ in 0..4 {
                s.spawn(|| {
                    engine
                        .store
                        .reconcile_restore(|| {
                            use crate::restore::{VisibleAgent, VisibleMission};
                            collected.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                            Ok(vec![VisibleMission {
                                workspace: WS.into(),
                                tenant: owner.tenant_id.clone(),
                                owner: owner.owner_id.clone(),
                                coordinator: owner.coordinator_conversation_id.clone(),
                                coordinator_run: owner.coordinator_run_id.clone().unwrap(),
                                goal: owner.settings.goal.clone(),
                                agents: live
                                    .iter()
                                    .map(|a| VisibleAgent {
                                        conversation: a.conversation_id.clone(),
                                        title: a.title.clone(),
                                        run: a.run_id.clone().unwrap(),
                                        answer: a.last_answer.clone(),
                                        earlier_runs: Vec::new(),
                                    })
                                    .collect(),
                            }])
                        })
                        .unwrap();
                });
            }
        });
        assert_eq!(collected.into_inner(), usize::from(revision.is_none()));
        assert!(!engine.store.restore_pending().unwrap());
        poll_together(&engine);
        let recovered = engine
            .store
            .project(WS)
            .unwrap()
            .expect("project created after snapshot");
        assert_eq!(
            recovered.coordinator_conversation_id,
            owner.coordinator_conversation_id
        );
        assert_eq!(recovered.settings.goal, owner.settings.goal);
        assert_eq!(recovered.lifecycle, Lifecycle::Stopped);
        assert_eq!(
            *revision.get_or_insert(recovered.revision),
            recovered.revision
        );
        let agents = engine.store.agents(WS).unwrap();
        assert_eq!(agents.len(), 5);
        for original in &live {
            let agent = agents
                .iter()
                .find(|a| a.conversation_id == original.conversation_id)
                .unwrap();
            assert_eq!(agent.title, original.title);
            assert_eq!(agent.run_id, original.run_id);
            assert_eq!(agent.last_answer, original.last_answer);
            assert!(!engine
                .may_resume_after_restart(WS, &agent.conversation_id)
                .unwrap());
        }
        assert_eq!(host.started_len(), starts);
        assert_eq!(host.w().posts, messages);
        assert_eq!(
            std::fs::read(&external).unwrap(),
            b"user edited after all five agents"
        );
    }
}

#[test]
fn pending_restore_vetoes_orphan_mission_resumes_only() {
    let dir = tempfile::tempdir().unwrap();
    let empty = crate::store_tests::open(&dir);
    empty.database().backup_now().unwrap();
    drop(empty);
    let (engine, host) = setup(&dir);
    start(&engine, "after-copy", 5);
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    assert!(engine.store.restore_pending().unwrap());
    assert!(engine.may_resume_after_restart(WS, "cwc_owner").unwrap());
    let id = format!("cwc_idem_{}", "a".repeat(48));
    assert!(!engine.may_resume_after_restart(WS, &id).unwrap());
    assert!(!engine
        .may_resume_interrupted_after_restart(WS, &id, "run_orphan")
        .unwrap());
    assert!(engine
        .store
        .reconcile_restore(|| Err(crate::MissionsError::conflict("unavailable", "test")))
        .is_err());
    assert!(engine.store.restore_pending().unwrap());
    engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
    assert!(engine.may_resume_after_restart(WS, &id).unwrap());
}

#[test]
fn pending_internal_turn_cannot_reopen_a_restored_mission() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    engine.store.database().backup_now().unwrap();
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    let turn = |automatic| crate::CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(),
        run_id: if automatic { "run_old" } else { "run_new" }.into(),
        model_id: None,
        words: "Owner message".into(),
        by_missions: automatic,
    };
    let before = engine.store.project(WS).unwrap().unwrap();
    let _ = engine.on_coordinator_turn(turn(true));
    assert_eq!(engine.store.project(WS).unwrap().unwrap(), before);
    assert_eq!(
        engine.on_coordinator_turn(turn(false)).unwrap().lifecycle,
        Lifecycle::Active
    );
}

fn fresh_owner_turn(engine: &Missions) {
    engine
        .on_coordinator_turn(crate::CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: "run_after_restore".into(),
            model_id: None,
            words: "A new, unrelated question".into(),
            by_missions: false,
        })
        .unwrap();
}

#[test]
fn pending_routine_already_removed_outside_sqlite_is_not_created_again() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    let proposal = engine
        .propose_routine(
            WS,
            Some("run_coord_1"),
            "Old task",
            "Do it once.",
            &serde_json::json!({"preset":"daily","time":"09:00"}),
        )
        .unwrap();
    host.w().fail_routine_after_create = true;
    assert!(engine
        .answer_routine_proposal(WS, &proposal.request_id, true)
        .is_err());
    assert_eq!(host.w().routines.len(), 1);
    engine.store.database().backup_now().unwrap();
    // Between the backup and the loss of SQLite the owner removed that task.
    host.w().routines.clear();
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
    fresh_owner_turn(&engine);
    engine.tick(WS).unwrap();
    assert_eq!(
        host.w().routine_create_calls,
        1,
        "an old proposal cannot recreate an effect"
    );
    assert!(host.w().routines.is_empty());
    assert_eq!(
        engine.routine_proposals(WS).unwrap()[0].request_id,
        proposal.request_id
    );
    // A genuinely new, explicitly approved request still works.
    let new = engine
        .propose_routine(
            WS,
            Some("run_after_restore"),
            "Different task",
            "New work",
            &serde_json::json!({"preset":"daily","time":"10:00"}),
        )
        .unwrap();
    engine
        .answer_routine_proposal(WS, &new.request_id, true)
        .unwrap();
    assert_eq!(host.w().routine_create_calls, 2);
}

#[test]
fn pending_prepared_request_is_not_sent_by_an_unrelated_owner_turn() {
    use crate::{Role, RunStart};
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    let project = engine.store.project(WS).unwrap().unwrap();
    let event = engine
        .store
        .push_inbox(WS, COORDINATOR, "notice", "Old event")
        .unwrap();
    let prepared = engine
        .store
        .prepare_wake(
            &project,
            vec![event],
            RunStart {
                role: Role::Coordinator,
                key: String::new(),
                conversation_id: "cwc_coord".into(),
                prompt: "Old effect".into(),
                display_prompt: "Old effect".into(),
                workspace_root: None,
                zone: Vec::new(),
            },
        )
        .unwrap();
    engine.store.database().backup_now().unwrap();
    host.finish("run_coord_1");
    engine.tick(WS).unwrap();
    assert_eq!(host.started_len(), 1, "effect occurred after snapshot");
    host.finish("run_1");
    drop(engine);
    damage(&dir);
    for boot in 0..=3 {
        let (engine, _) = reopen(&dir, &host);
        engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
        if boot == 0 {
            fresh_owner_turn(&engine);
        }
        host.finish("run_after_restore");
        host.advance_for_tests(1_800_001);
        poll_together(&engine);
        assert_eq!(host.started_len(), 1, "original request was launched again");
        assert_eq!(engine.store.open_wake(WS).unwrap().unwrap().id, prepared.id);
    }
}

#[test]
fn pending_incomplete_journal_never_downgrades_a_known_answer() {
    use crate::restore::{VisibleAgent, VisibleMission};
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    start(&engine, "later", 1);
    host.set("run_1", Phase::Finished, "Newest answer", 40);
    engine.tick(WS).unwrap();
    let current = engine.store.agents(WS).unwrap().remove(0);
    engine.store.database().backup_now().unwrap();
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    engine
        .store
        .reconcile_restore(|| {
            Ok(vec![VisibleMission {
                workspace: WS.into(),
                tenant: "t".into(),
                owner: "o".into(),
                coordinator: "cwc_coord".into(),
                coordinator_run: "run_coord_old".into(),
                goal: "Stale title".into(),
                agents: vec![VisibleAgent {
                    conversation: current.conversation_id.clone(),
                    title: "Stale".into(),
                    run: "run_prior".into(),
                    answer: Some("Older".into()),
                    earlier_runs: Vec::new(),
                }],
            }])
        })
        .unwrap();
    let saved = engine.store.agent(&current.agent_id).unwrap().unwrap();
    assert_eq!(saved.run_id, current.run_id);
    assert_eq!(saved.last_answer, current.last_answer);
}

#[test]
fn pending_owner_message_wins_while_lost_agent_links_are_recovered() {
    use crate::restore::{VisibleAgent, VisibleMission};
    let dir = tempfile::tempdir().unwrap();
    let empty = crate::store_tests::open(&dir);
    empty.database().backup_now().unwrap();
    drop(empty);
    let (engine, host) = setup(&dir);
    start(&engine, "old", 5);
    let before = engine.store.agents(WS).unwrap();
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    engine
        .store
        .reconcile_restore(|| {
            // Journal verification finished late. The owner is already writing.
            fresh_owner_turn(&engine);
            Ok(vec![VisibleMission {
                workspace: WS.into(),
                tenant: "t".into(),
                owner: "o".into(),
                coordinator: "cwc_coord".into(),
                coordinator_run: "run_coord_1".into(),
                goal: "Old summary".into(),
                agents: before
                    .iter()
                    .map(|a| VisibleAgent {
                        conversation: a.conversation_id.clone(),
                        title: a.title.clone(),
                        run: a.run_id.clone().unwrap(),
                        answer: None,
                        earlier_runs: Vec::new(),
                    })
                    .collect(),
            }])
        })
        .unwrap();
    let after = engine.store.project(WS).unwrap().unwrap();
    assert_eq!(
        after.coordinator_run_id.as_deref(),
        Some("run_after_restore")
    );
    assert_eq!(after.lifecycle, Lifecycle::Active);
    assert_eq!(after.settings.goal, "A new, unrelated question");
    assert_eq!(engine.store.agents(WS).unwrap().len(), 5);
    host.advance_for_tests(1_800_001);
    poll_together(&engine);
    assert_eq!(host.started_len(), 5);
}

#[test]
fn pending_new_message_after_rollback_cannot_alias_an_already_executed_start() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    engine.set_launch_on_poll(true);
    host.set("run_coord_1", Phase::Running, "", 1);
    start(&engine, "same-team", 1);
    engine.tick(WS).unwrap();
    host.finish("run_1");
    engine.tick(WS).unwrap();
    let agent = engine.store.agents(WS).unwrap().remove(0);
    engine.store.database().backup_now().unwrap();
    let send = |engine: &Missions, body: &str| {
        engine
            .message_agent(WS, &agent.agent_id, body, false)
            .unwrap();
        let id = engine.store.pending_inbox(WS, &agent.agent_id).unwrap()[0].id;
        engine.tick(WS).unwrap();
        let w = host.w();
        let (run, start) = w
            .started
            .iter()
            .rev()
            .find(|(_, s)| s.role == crate::Role::Agent)
            .unwrap();
        assert_eq!(start.display_prompt, body);
        (id, run.clone(), start.key.clone())
    };
    let (previous, run, key) = send(&engine, "Already executed");
    host.finish(&run);
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
    fresh_owner_turn(&engine);
    host.set("run_after_restore", Phase::Running, "", 1);
    let (next, _, other) = send(&engine, "New owner request");
    assert_ne!(other, key, "the host deduplicates by that key");
    assert_ne!(previous, next, "the agent chat deduplicates by this id");
    assert!((1..=9_007_199_254_740_991).contains(&next));
}

#[path = "restore_generation_tests.rs"]
mod generation;

#[path = "restore_late_tests.rs"]
mod late;

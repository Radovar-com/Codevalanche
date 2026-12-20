//! Effects waiting inside an old snapshot stay historical after the owner
//! asks a fresh question. No synthetic operation is sent to a real service.
use super::*;
use crate::{turns::TurnOrigin, NewAgent};

#[test]
fn old_owner_turn_closed_on_first_poll_cannot_replace_a_newer_answer_or_post_again() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    let agent = engine
        .store
        .insert_agents(vec![NewAgent {
            workspace_id: WS.into(),
            agent_id: "helper".into(),
            conversation_id: "helper_chat".into(),
            title: "Assistant".into(),
            instructions: "Original".into(),
            state: AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap()
        .remove(0);
    engine
        .on_agent_turn_started(
            WS,
            &agent.conversation_id,
            "run_old_owner",
            TurnOrigin::Owner,
            None,
        )
        .unwrap();
    engine
        .store
        .update_agent(&agent.agent_id, None, |a| {
            a.run_id = Some("run_old_owner".into());
            Ok(())
        })
        .unwrap();
    engine.store.database().backup_now().unwrap();
    host.set("run_old_owner", Phase::Finished, "Earlier answer", 3);
    engine.tick(WS).unwrap();
    let posts = host.w().posts.clone();
    host.set("run_latest", Phase::Finished, "Latest answer", 5);
    drop(engine);
    damage(&dir);
    for boot in 0..=3 {
        let (engine, _) = reopen(&dir, &host);
        engine
            .store
            .reconcile_restore(|| {
                Ok(vec![crate::restore::VisibleMission {
                    workspace: WS.into(),
                    tenant: "t".into(),
                    owner: "o".into(),
                    coordinator: "cwc_coord".into(),
                    coordinator_run: "run_coord_1".into(),
                    goal: "Original".into(),
                    agents: vec![crate::restore::VisibleAgent {
                        conversation: agent.conversation_id.clone(),
                        title: agent.title.clone(),
                        run: "run_latest".into(),
                        answer: Some("Latest answer".into()),
                        earlier_runs: vec!["run_old_owner".into()],
                    }],
                }])
            })
            .unwrap();
        if boot == 0 {
            fresh_owner_turn(&engine);
        }
        host.set("run_after_restore", Phase::Running, "", 1);
        poll_together(&engine);
        let saved = engine.store.agent(&agent.agent_id).unwrap().unwrap();
        assert_eq!(saved.run_id.as_deref(), Some("run_latest"));
        assert_eq!(saved.last_answer.as_deref(), Some("Latest answer"));
        assert_eq!(host.w().posts, posts);
        let turn = engine.store.turn_of_run("run_old_owner").unwrap().unwrap();
        assert_eq!(turn.answer.as_deref(), Some("Earlier answer"));
        assert!(engine.store.pending_follow_ups(WS).unwrap().is_empty());
    }
}

#[test]
fn late_automatic_turn_is_still_held_after_the_catalog_was_consumed() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    engine.store.database().backup_now().unwrap();
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
    let snapshot = engine.store.project(WS).unwrap();
    drop(engine);
    let (engine, _) = reopen(&dir, &host);
    let _ = engine.on_coordinator_turn(crate::CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_delayed".into(),
        model_id: None,
        words: "automatic dispatch".into(),
        by_missions: true,
    });
    assert_eq!(engine.store.project(WS).unwrap(), snapshot);
    fresh_owner_turn(&engine);
    assert_eq!(
        engine.store.project(WS).unwrap().unwrap().lifecycle,
        Lifecycle::Active
    );
}

#[test]
fn restored_merge_waiting_for_a_clean_tree_never_retries_old_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    start(&engine, "old", 1);
    host.set("run_1", Phase::Finished, "Done", 2);
    engine.tick(WS).unwrap();
    let agent = engine.store.agents(WS).unwrap().remove(0);
    let id = agent.agent_id.clone();
    engine.store.update_project(WS,move |p| {
        p.settings.agent_checks.insert(id.clone(),serde_json::json!({"outcome":"passed","atMs":1,"note":"legacy"}));
        p.settings.agent_merges.insert(id,serde_json::json!({"state":"waiting","reason":"dirty","stage":"deliver","branch":"synth","candidate":{},"triedMs":0,"atMs":0}));
        Ok(())
    }).unwrap();
    engine.store.database().backup_now().unwrap();
    drop(engine);
    damage(&dir);
    let (engine, _) = reopen(&dir, &host);
    engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
    fresh_owner_turn(&engine);
    host.advance_for_tests(1_800_001);
    let read = || {
        engine
            .store
            .project(WS)
            .unwrap()
            .unwrap()
            .settings
            .agent_merges[&agent.agent_id]
            .clone()
    };
    let before = read();
    assert_eq!(before["branch"], "synth");
    // Invalid synthetic candidate intentionally has no filesystem location.
    engine.tick(WS).unwrap();
    assert_eq!(
        before,
        read(),
        "must not rerun or rewrite a restored delivery"
    );
}

#[test]
fn restored_legacy_goal_does_not_rewrite_newer_instructions() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    engine
        .store
        .update_project(WS, |p| {
            p.migrated_from = Some("project-control:ws1@1".into());
            p.settings.goal = "Retired instructions".into();
            Ok(())
        })
        .unwrap();
    let file = dir.path().join("instructions.txt");
    std::fs::write(&file, b"Initial").unwrap();
    let migrate = |engine: &Missions| {
        engine
            .move_goal_into_instructions(
                WS,
                |_| std::fs::read_to_string(&file).map(|body| (body, 1)),
                |_, text, _| std::fs::write(&file, text),
            )
            .unwrap();
    };
    engine.store.database().backup_now().unwrap();
    migrate(&engine);
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "Retired instructions\nInitial"
    );
    std::fs::write(&file, b"Newer owner decision").unwrap();
    drop(engine);
    damage(&dir);
    for boot in 0..=3 {
        let (engine, _) = reopen(&dir, &host);
        engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
        if boot == 1 {
            fresh_owner_turn(&engine);
        }
        migrate(&engine);
        assert_eq!(std::fs::read(&file).unwrap(), b"Newer owner decision");
        assert_eq!(
            engine.store.project(WS).unwrap().unwrap().settings.goal,
            "Retired instructions"
        );
    }
    // The hold belongs to that old goal only. A later explicit edit is eligible.
    let (engine, _) = reopen(&dir, &host);
    engine.store.update_project(WS, |p| {
        p.settings.goal = "Updated task".into();
        Ok(())
    }).unwrap();
    migrate(&engine);
    assert_eq!(std::fs::read(&file).unwrap(), b"Updated task\nNewer owner decision");
    assert!(engine.store.project(WS).unwrap().unwrap().settings.goal.is_empty());
}

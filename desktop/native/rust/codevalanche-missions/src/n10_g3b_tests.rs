//! G3b policy through the actual Missions store/engine. Windows process and
//! filesystem behavior have separate native integration tests.
use super::*;

#[test]
fn n10_g3b_02_agent_env_applied_values_not_logged() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let saved = missions.set_settings(
        WS,
        0,
        &json!({"agentEnv":{"CACHE_ROOT":"synthetic-private-value"},
        "heavyCommands":["cargo"],"setupCommand":"npm ci","minFreeGb":30}),
    );
    assert!(
        saved.is_ok(),
        "the owner's G3b project settings must be accepted: {saved:?}"
    );
    let saved = saved.unwrap();
    let view = crate::views::settings_json(&saved);
    assert_eq!(view["agentEnvNames"], json!(["CACHE_ROOT"]));
    assert_eq!(view["heavyCommands"], json!(["cargo"]));
    assert!(!serde_json::to_string(&saved)
        .unwrap()
        .contains("synthetic-private-value"));
    assert!(!format!("{saved:?}").contains("synthetic-private-value"));
    assert!(!view.to_string().contains("synthetic-private-value"));
    start(&missions, "g3b-env", 1);
    assert!(fake
        .prompts()
        .iter()
        .all(|p| !p.contains("synthetic-private-value")));
    drop(missions);
    let from_disk = open(&dir).project(WS).unwrap().unwrap();
    assert_eq!(
        crate::views::settings_json(&from_disk)["agentEnvNames"],
        json!(["CACHE_ROOT"]),
        "names survive a fresh store"
    );
}

#[test]
fn n10_g3b_19_app_close_keeps_worktree() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert_eq!(start_isolated(&missions, "g3b-keep", 1)["ok"], true);
    let before = missions.list_agents(WS).unwrap().remove(0);
    fake.finish(before.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    let (closed, skipped) = missions
        .close_agents(WS, &[before.agent_id.clone()], false)
        .unwrap();
    assert!(skipped.is_empty());
    assert_eq!(
        closed[0].worktree_path, before.worktree_path,
        "Coordinator close must retain even an unchanged copy"
    );
    assert!(
        fake.w().removed_worktrees.is_empty(),
        "Coordinator close must not request checkout cleanup"
    );
    missions.archive(WS).unwrap();
    assert_eq!(
        missions
            .store
            .agent(&before.agent_id)
            .unwrap()
            .unwrap()
            .worktree_path,
        before.worktree_path
    );
    assert!(fake.w().removed_worktrees.is_empty());
}

#[test]
fn n10_g3b_08_failed_start_removes_new_worktree() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().refuse_start = true;
    let receipt = start_isolated(&missions, "g3b-start-refused", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(receipt["ok"], false, "{receipt}");
    assert_eq!(receipt["results"][0]["id"], agent.agent_id);
    assert_eq!(receipt["results"][0]["status"], "error");
    assert_eq!(receipt["results"][0]["error"], "the model is not available");
    assert_eq!(fake.agent_starts_since(0), 0);
    assert_eq!(agent.state, AgentState::Failed);
    assert!(
        agent.worktree_path.is_none(),
        "a confirmed never-admitted, unchanged new checkout must be compensated"
    );
    assert_eq!(fake.w().removed_worktrees.len(), 1);
}

#[test]
fn n10_g3b_06_owner_close_removes_unchanged_copy() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    assert_eq!(start_isolated(&m, "g3b-owner", 1)["ok"], true);
    let a = m.list_agents(WS).unwrap().remove(0);
    f.finish(a.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let (closed, skipped) = m.close_agents_by_owner(WS, &[a.agent_id]).unwrap();
    assert!(skipped.is_empty());
    assert!(closed[0].worktree_path.is_none());
    assert_eq!(f.w().removed_worktrees.len(), 1);
}
#[test]
fn n10_g3b_07_owner_close_keeps_changes() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    assert_eq!(start_isolated(&m, "g3b-owner-dirty", 1)["ok"], true);
    let a = m.list_agents(WS).unwrap().remove(0);
    f.w()
        .changed_worktrees
        .push(a.worktree_path.clone().unwrap());
    f.finish(a.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let (closed, _) = m.close_agents_by_owner(WS, &[a.agent_id]).unwrap();
    assert_eq!(closed[0].worktree_path, a.worktree_path);
}
#[test]
fn n10_g3b_settings_patch_does_not_erase_other_private_values() {
    let dir = tempfile::tempdir().unwrap();
    let (m, _) = setup(&dir);
    let a = m
        .set_settings(
            WS,
            0,
            &json!({"agentEnv":{"A":"private-a","B":"private-b"}}),
        )
        .unwrap();
    let b = m
        .set_settings(
            WS,
            a.settings_revision,
            &json!({"agentEnv":{"A":null,"C":"private-c"}}),
        )
        .unwrap();
    assert_eq!(
        b.settings
            .agent_env
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        vec!["B", "C"]
    );
    drop(m);
    let restored = open(&dir).project(WS).unwrap().unwrap();
    assert_eq!(restored.settings.agent_env["B"], "private-b");
}

#[test]
fn n10_g3b_failed_first_turn_keeps_a_reused_copy_without_creation_proof() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    assert_eq!(start_isolated(&m, "g3b-reused", 1)["ok"], true);
    let a = m.list_agents(WS).unwrap().remove(0);
    f.finish(a.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    m.store
        .update_agent(&a.agent_id, None, |a| {
            a.run_id = None;
            a.state = AgentState::Idle;
            a.worktree_path = Some("/repo/.creator-worktrees/legacy-uncertain".into());
            Ok(())
        })
        .unwrap();
    f.w().refuse_start = true;
    let _ = m.message_agent(WS, &a.agent_id, "try once", false);
    let saved = m.store.agent(&a.agent_id).unwrap().unwrap();
    assert_eq!(
        saved.worktree_path.as_deref(),
        Some("/repo/.creator-worktrees/legacy-uncertain"),
        "missing run_id is not proof that this operation created the copy"
    );
    assert!(!f
        .w()
        .removed_worktrees
        .iter()
        .any(|p| p.ends_with("legacy-uncertain")));
}

/// RV4 G3b-F1: on "ask" the setup command waits for the owner's yes on D1's
/// card, one card per command however many agents start; nothing is
/// refused. After the yes it may run; on full it may at once, with no card.
#[test]
fn n10_g3b_f1_setup_on_ask_asks_once_per_command_and_refuses_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    missions.store.update_project(WS, |p| { p.settings.local_access = false; p.settings.setup_command = Some("npm ci".into()); Ok(()) }).unwrap();
    assert_eq!(missions.setup_command_approved(WS, "npm ci").unwrap(), false, "not yet approved");
    assert_eq!(missions.setup_command_approved(WS, "npm ci").unwrap(), false, "a second agent's start");
    let requests = missions.store.project(WS).unwrap().unwrap().settings.check_requests;
    assert_eq!(requests.len(), 1, "one card per command: {requests:?}");
    assert_eq!((requests[0]["command"].as_str(), requests[0]["kind"].as_str()), (Some("npm ci"), Some("setup")));
    let id = requests[0]["id"].as_str().unwrap().to_owned();
    missions.check_action(WS, "check_approve", &json!({"requestId": id})).unwrap();
    assert!(missions.setup_command_approved(WS, "npm ci").unwrap(), "the owner said yes to this exact text");
    // RV4 N1: the approved entry stays a setup command, never an ordinary check.
    let checks = missions.store.project(WS).unwrap().unwrap().settings.checks;
    assert_eq!(checks.iter().filter(|c| c["command"] == "npm ci").map(|c| c["kind"].as_str()).collect::<Vec<_>>(), vec![Some("setup")], "{checks:?}");
    assert!(!missions.setup_command_approved(WS, "npm ci --force").unwrap(), "another text is another card");
    assert_eq!(missions.store.project(WS).unwrap().unwrap().settings.check_requests.len(), 1);
    // On full: no card, it runs.
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    missions.store.update_project(WS, |p| { p.settings.local_access = true; Ok(()) }).unwrap();
    assert!(missions.setup_command_approved(WS, "npm ci").unwrap());
    assert!(missions.store.project(WS).unwrap().unwrap().settings.check_requests.is_empty());
}

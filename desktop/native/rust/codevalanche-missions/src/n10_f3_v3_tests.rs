//! F3-V3 (RV2 B1 on F3-V2): a project whose saved settings cannot be read is
//! never run on permissive defaults, starts no new agents, and the owner has
//! a way out: a confirmed reset from the settings screen, the old text kept
//! beside the new settings.
use serde_json::{json, Value};

use crate::engine::Phase;
use crate::engine_tests::{setup, start, WS};
use crate::*;

const BROKEN: &str = "{\"goal\":5,\"useWorktrees\":\"yes\",\"localAccess\":false}";

fn damage(missions: &Missions) {
    missions
        .store
        .transaction(|conn, _| {
            conn.execute("UPDATE missions_projects SET settings=?2 WHERE workspace_id=?1", [WS, BROKEN])?;
            Ok(())
        })
        .unwrap();
}

fn raw(missions: &Missions) -> String {
    missions
        .store
        .transaction(|conn, _| Ok(conn.query_row("SELECT settings FROM missions_projects WHERE workspace_id=?1", [WS], |r| r.get::<_, String>(0))?))
        .unwrap()
}

#[test]
fn n10_f3_v3_unreadable_settings_take_the_most_restrictive_values() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    damage(&missions);
    let project = missions.store.project(WS).unwrap().unwrap();
    let view = views::settings_json(&project);
    assert_eq!(view["localAccess"], false, "unreadable settings ran with folder access on (F3-V3): {view}");
    assert_eq!(view["preapprovedFolderPaths"], json!([]));
    // RV2 T2: "continue after the limit" stays on; it grants no access.
    assert_eq!(view["resumeAfterLimit"], true);
    assert_eq!(view["unreadable"], true, "the settings screen is told: {view}");
}

#[test]
fn n10_f3_v3_no_new_agent_starts_while_settings_are_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    damage(&missions);
    let answer = start(&missions, "call_f3v3", 1);
    assert_ne!(answer["ok"], true, "an agent was started on unreadable settings (F3-V3): {answer}");
    assert!(answer["error"].as_str().is_some_and(|e| e.contains("cannot be read") && e.contains("reset")), "the coordinator is told why and what the owner can do: {answer}");
    assert!(missions.store.agents(WS).unwrap().is_empty());
    assert_eq!(raw(&missions), BROKEN);
}

#[test]
fn n10_f3_v3_the_owner_resets_with_a_confirmation_and_the_old_text_is_kept() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    damage(&missions);
    let revision = missions.store.project(WS).unwrap().unwrap().settings_revision;
    let refused = missions.set_settings(WS, revision, &json!({"goal": "Fresh goal"})).unwrap_err();
    assert_eq!((refused.code, refused.status), ("projects_settings_unreadable", 409), "a save without the confirmation is its own refusal");
    assert_eq!(raw(&missions), BROKEN);
    let reset = missions.set_settings(WS, revision, &json!({"goal": "Fresh goal", "localAccess": false, "resetUnreadableSettings": true})).unwrap();
    assert_eq!(reset.settings.goal, "Fresh goal");
    assert!(!reset.settings.local_access);
    let saved: Value = serde_json::from_str(&raw(&missions)).unwrap();
    assert_eq!(saved["unreadableBackup"], BROKEN, "the old text is kept beside the new settings: {saved}");
    assert_eq!(views::settings_json(&reset)["unreadable"], false);
    // Readable again: engine writes and new agents work as before.
    assert_eq!(start(&missions, "call_after_reset", 1)["ok"], true);
    // The confirmation means nothing on readable settings.
    let normal = missions.set_settings(WS, reset.settings_revision, &json!({"goal": "Again", "resetUnreadableSettings": true})).unwrap();
    assert_eq!(normal.settings.goal, "Again");
    let saved: Value = serde_json::from_str(&raw(&missions)).unwrap();
    assert_eq!(saved["unreadableBackup"], BROKEN, "the backup stays");
}

/// RV2 H1: "running agents are not touched". The owner's saved settings
/// have resume-after-limit ON (the default). The settings become unreadable
/// while an agent works; the agent then reaches its usage limit. With the
/// locked values (resume_after_limit = false) the engine STOPS it.
#[test]
fn rv2_f3_v3_h1_a_working_agent_is_not_stopped_because_settings_became_unreadable() {
    use crate::engine_tests::Fake;
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake): (Missions, Fake) = setup(&dir);
    assert_eq!(start(&missions, "call_1", 1)["ok"], true);
    damage(&missions);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::QuotaPaused, "", 5);
    eprintln!("h1 tick: {:?}", missions.tick(WS).map_err(|e| e.code));
    eprintln!("h1 tick: {:?}", missions.tick(WS).map_err(|e| e.code));
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    let cancels = fake.w().cancels.clone();
    eprintln!("h1: agent state={:?} waiting={:?} cancels={cancels:?}", agent.state, agent.waiting_reason);
    assert!(cancels.is_empty(), "the engine cancelled a working agent's run because the project's settings could not be read: {cancels:?}");
    assert_ne!(agent.state, AgentState::Cancelled);
}

/// RV2 R1: the confirmed reset and the save are two separate writes. When
/// the save is refused after the reset (here: a stale revision, the usual
/// 409 of a settings screen that was open for a while), the reset stays: the
/// project now runs on the plain defaults (folder access ON), new agents
/// start, and the owner was told the save failed.
#[test]
fn rv2_f3_v3_r1_a_refused_save_does_not_leave_the_reset_behind() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    damage(&missions);
    let revision = missions.store.project(WS).unwrap().unwrap().settings_revision;
    let refused = missions.set_settings(WS, revision + 7, &json!({"goal": "Fresh goal", "localAccess": false, "resetUnreadableSettings": true}));
    eprintln!("r1 save with a stale revision: {:?}", refused.as_ref().map(|_| "ok").map_err(|e| (e.status, e.code)));
    assert!(refused.is_err());
    let after = missions.store.project(WS).unwrap().unwrap();
    eprintln!("r1 after the refused save: unreadable={} localAccess={} raw={}", after.settings.unreadable, after.settings.local_access, raw(&missions));
    eprintln!("r1 coordinator starts an agent: {}", start(&missions, "call_r1", 1));
    assert_eq!(raw(&missions), BROKEN, "the save was refused, yet the saved settings were replaced with the plain defaults");
}

/// RV2 P1 (probe, prints): what else moves while the settings are unreadable.
#[test]
fn rv2_f3_v3_p1_probe_what_else_happens_while_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert_eq!(start(&missions, "call_1", 2)["ok"], true);
    damage(&missions);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "first done", 2);
    eprintln!("p1 tick with one agent finishing: {:?}", missions.tick(WS).map_err(|e| (e.status, e.code, e.message)));
    for agent in missions.store.agents(WS).unwrap() {
        eprintln!("p1 agent {} state={:?}", agent.agent_id, agent.state);
    }
    eprintln!("p1 posts={:?}", fake.w().posts.iter().map(|(_, b)| b.chars().take(60).collect::<String>()).collect::<Vec<_>>());
    eprintln!("p1 archive: {:?}", missions.archive(WS).map(|p| p.lifecycle).map_err(|e| (e.status, e.code)));
    assert_eq!(raw(&missions), BROKEN);
}

/// RV1 R2: the reset starts from the locked values the screen showed. A
/// confirmed save that carries only the flag stays on them; the owner's
/// patch turns on only what they chose.
#[test]
fn n10_f3_v3b_a_reset_starts_from_the_locked_values_not_the_permissive_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    damage(&missions);
    let revision = missions.store.project(WS).unwrap().unwrap().settings_revision;
    let only = missions.set_settings(WS, revision, &json!({"resetUnreadableSettings": true})).unwrap();
    assert!(!only.settings.local_access, "a reset with only the flag turned folder access on (RV1 R2)");
    assert!(only.settings.preapproved_folder_paths.is_empty());
    assert!(only.settings.resume_after_limit, "RV2 T2: a flag-only reset must not stop an agent waiting at its limit");
    assert!(!only.settings.unreadable, "readable again");
    let saved: Value = serde_json::from_str(&raw(&missions)).unwrap();
    assert_eq!(saved["unreadableBackup"], BROKEN);
    // The owner's next save turns on what they choose.
    let chosen = missions.set_settings(WS, only.settings_revision, &json!({"localAccess": true})).unwrap();
    assert!(chosen.settings.local_access);
}

/// RV1 R1 (archived twin): a confirmed save refused because the project is
/// archived leaves the unreadable text exactly as it was.
#[test]
fn n10_f3_v3b_a_save_refused_on_an_archived_project_leaves_the_text_as_it_was() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    damage(&missions);
    missions.archive(WS).unwrap();
    let revision = missions.store.project(WS).unwrap().unwrap().settings_revision;
    assert!(missions.set_settings(WS, revision, &json!({"goal": "G", "resetUnreadableSettings": true})).is_err());
    assert_eq!(raw(&missions), BROKEN, "the refused save still replaced the settings (RV1 R1)");
    assert!(missions.store.project(WS).unwrap().unwrap().settings.unreadable);
}

/// RV2 H1 (watchdog twin): while the settings are unreadable the watchdog
/// takes no decision from default timings: a silent agent is never nudged,
/// restarted or given up on.
#[test]
fn n10_f3_v3b_the_watchdog_takes_no_decision_from_unreadable_settings() {
    let mut agent = Agent {
        agent_id: "a".into(),
        workspace_id: WS.into(),
        conversation_id: "cwc_a".into(),
        title: "A".into(),
        instructions: "x".into(),
        state: AgentState::Working,
        run_id: Some("run_1".into()),
        worktree_path: None,
        waiting_reason: None,
        last_answer: None,
        unread: true,
        restarts: 0,
        nudged_at_ms: None,
        observed_seq: 0,
        last_activity_at_ms: Some(0),
        revision: 1,
        created_at_ms: 0,
        updated_at_ms: 0,
        requirement_rev: 1,
        expected: None,
    };
    let locked = Settings::locked();
    let hours = 48 * 3_600_000;
    for (nudged, restarts) in [(None, 0), (Some(0), 0), (None, 1)] {
        agent.nudged_at_ms = nudged;
        agent.restarts = restarts;
        assert_eq!(watchdog::decide(&agent, &locked, hours, false), watchdog::Decision::Wait, "the watchdog acted on unreadable settings: nudged={nudged:?} restarts={restarts}");
    }
}


// ===== RV2 attack tests on F3-V3 v2 (not part of the patch) =====

fn rv2_give_agent_its_own_model(missions: &Missions) -> Agent {
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    let id = agent.agent_id.clone();
    missions
        .store
        .update_project(WS, move |p| {
            p.settings.agent_targets.insert(id, json!({"selectedModelId": "codex:gpt-6-astra", "reasoningEffort": "xhigh"}));
            Ok(())
        })
        .unwrap();
    agent
}

/// RV2 T1: the agent has its own model and effort (the coordinator chose
/// them). The settings become unreadable, then the agent's run fails once.
/// Does the engine start it again, and on which model?
#[test]
fn rv2_f3_v3b_t1_a_failed_run_is_restarted_on_the_coordinators_model_while_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert_eq!(start(&missions, "call_1", 1)["ok"], true);
    let agent = rv2_give_agent_its_own_model(&missions);
    let before = missions.agent_target(&missions.store.project(WS).unwrap().unwrap(), &agent.conversation_id);
    damage(&missions);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Failed, "", 5);
    let started = fake.started_len();
    eprintln!("t1 tick: {:?}", missions.tick(WS).map_err(|e| e.code));
    eprintln!("t1 tick: {:?}", missions.tick(WS).map_err(|e| e.code));
    let project = missions.store.project(WS).unwrap().unwrap();
    let during = missions.agent_target(&project, &agent.conversation_id);
    let now = missions.store.agent(&agent.agent_id).unwrap().unwrap();
    // Only the agent's own runs count: the coordinator is still woken to tell the owner.
    let new_runs = fake.agent_starts_since(started);
    eprintln!("t1: unreadable={} new runs={new_runs} agent state={:?} run={:?} restarts={} target before={before:?} target now={during:?}", project.settings.unreadable, now.state, now.run_id, now.restarts);
    assert!(new_runs == 0 || during == before, "while the settings were unreadable the engine started the agent's run again, and its own model and effort ({before:?}) were not used (target now: {during:?})");
}

/// RV2 T2: the owner had resume-after-limit ON. After the confirmed reset
/// (only the flag) the stored value is OFF, and an agent that waits at its
/// usage limit is stopped by the next poll.
#[test]
fn rv2_f3_v3b_t2_after_the_reset_an_agent_waiting_at_its_limit_is_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert_eq!(start(&missions, "call_1", 1)["ok"], true);
    assert!(missions.store.project(WS).unwrap().unwrap().settings.resume_after_limit, "the owner's value before the damage");
    damage(&missions);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::QuotaPaused, "", 5);
    missions.tick(WS).unwrap();
    assert!(fake.w().cancels.is_empty(), "v2 H1 holds while unreadable");
    let revision = missions.store.project(WS).unwrap().unwrap().settings_revision;
    missions.set_settings(WS, revision, &json!({"resetUnreadableSettings": true})).unwrap();
    eprintln!("t2 tick: {:?}", missions.tick(WS).map_err(|e| e.code));
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    let cancels = fake.w().cancels.clone();
    eprintln!("t2: agent state={:?} waiting={:?} cancels={cancels:?}", agent.state, agent.waiting_reason);
    assert!(cancels.is_empty(), "the reset itself stopped an agent that was waiting at its limit: {cancels:?}");
}


/// RV2 T3: the unreadable text still holds the agent's own model and effort
/// (only one other field has the wrong type). Locked mode and the reset keep
/// it, read field by field; no owner capability is taken from the text.
#[test]
fn n10_f3_v3c_t3_the_agents_own_model_survives_unreadable_settings_and_the_reset() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    assert_eq!(start(&missions, "call_1", 1)["ok"], true);
    let agent = rv2_give_agent_its_own_model(&missions);
    let before = missions.agent_target(&missions.store.project(WS).unwrap().unwrap(), &agent.conversation_id);
    assert!(before.is_some());
    let mut text: Value = serde_json::from_str(&raw(&missions)).unwrap();
    text["nudgeAfterSeconds"] = json!("many");
    text["localAccess"] = json!(true);
    let text = text.to_string();
    missions
        .store
        .transaction(move |conn, _| {
            conn.execute("UPDATE missions_projects SET settings=?2 WHERE workspace_id=?1", [WS, text.as_str()])?;
            Ok(())
        })
        .unwrap();
    let locked = missions.store.project(WS).unwrap().unwrap();
    assert!(locked.settings.unreadable);
    assert!(!locked.settings.local_access, "a capability was taken from the unreadable text");
    assert_eq!(missions.agent_target(&locked, &agent.conversation_id), before, "locked mode lost the agent's own model and effort");
    let revision = locked.settings_revision;
    let project = missions.set_settings(WS, revision, &json!({"resetUnreadableSettings": true})).unwrap();
    assert!(!project.settings.local_access);
    assert_eq!(missions.agent_target(&project, &agent.conversation_id), before, "after the reset the agent's next run goes on the coordinator's model and effort");
}

/// RV2 T1 (general form): while the settings cannot be read, an owner's
/// message to an existing idle agent starts no run either; it waits in the
/// inbox until the settings are readable again.
#[test]
fn n10_f3_v3c_t1_no_follow_up_run_starts_while_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert_eq!(start(&missions, "call_1", 1)["ok"], true);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "done", 5);
    missions.tick(WS).unwrap();
    damage(&missions);
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    let started = fake.started_len();
    let (_, delivery) = missions.message_agent(WS, &agent.agent_id, "one more thing", false).unwrap();
    // RV2 N1: the coordinator is told the message waits for the reset, not "Started".
    assert_eq!(delivery, crate::engine::Delivery::HeldUnreadable);
    let _ = missions.tick(WS);
    let _ = missions.tick(WS);
    let agent_runs = fake.agent_starts_since(started);
    assert_eq!(agent_runs, 0, "an agent run started on settings that cannot be read");
}

/// RV1 P1 on F3-V3 0002: restart() called while the settings cannot be read
/// (a steering nudge refused after the settings broke) neither cancels the
/// working run nor leaves the agent "restarting".
#[test]
fn n10_f3_v3d_restart_while_unreadable_stops_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert_eq!(start(&missions, "call_1", 1)["ok"], true);
    fake.set("run_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    damage(&missions);
    let project = missions.store.project(WS).unwrap().unwrap();
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    let before = agent.state;
    missions.restart(&project, &agent).unwrap();
    let after = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    let cancels = fake.w().cancels.clone();
    assert!(cancels.is_empty(), "a working agent was stopped on settings that cannot be read: {cancels:?}");
    assert_eq!(after.state, before, "the agent was left restarting");
}

/// RV2b N1 on F3-V3 0004: an agent already restarting when the settings
/// broke is never stopped by the restart's later pass (continue_restart's
/// stop after RESTART_STOP_MS); it waits, as a new restart does.
#[test]
fn n10_f3_v3e_a_restart_under_way_stops_nothing_once_settings_are_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert_eq!(start(&missions, "call_1", 1)["ok"], true);
    fake.set("run_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    let project = missions.store.project(WS).unwrap().unwrap();
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    // A run that takes its time to stop: it still runs after the restart's stop.
    fake.w().slow_cancel = true;
    missions.restart(&project, &agent).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Starting, "precondition: the agent is restarting");
    let asked = fake.w().cancels.len();
    // The old run still runs; the settings break; the stop timer passes.
    damage(&missions);
    fake.advance_for_tests(31_000);
    let started = fake.agent_starts_since(0);
    missions.tick(WS).unwrap();
    let cancels = fake.w().cancels.clone();
    assert_eq!(cancels.len(), asked, "a restarting agent was stopped on settings that cannot be read: {cancels:?}");
    assert_eq!(fake.agent_starts_since(0), started, "a run started on settings that cannot be read");
}

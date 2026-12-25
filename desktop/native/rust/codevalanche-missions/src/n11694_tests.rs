//! 1.1.69.4 (live, 16 Nov 2026): missions bugs seen on the owner's installed 1.1.69.3.
use crate::engine_tests::{setup, WS};
use serde_json::{json, Map, Value};

fn args(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap()
}

/// P1 (6): Claude Code numbers its MCP requests from 0 in every process, and
/// the bridge passes that number as the call id. A later coordinator turn
/// (a new process, a resume after a compaction) asks again with a call id an
/// earlier turn used: the new agent must start, not the old one come back.
#[test]
fn n11694_p6_a_later_turn_reusing_an_mcp_request_number_starts_its_own_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let old = crate::tools::call_in_run(&missions, WS, Some("run_14_nov"), "3", "missions_start_agents",
        &args(json!({"agents": [{"title": "Capturi animăluț", "instructions": "Work."}]})));
    assert_eq!(old["ok"], true, "{old}");
    let new = crate::tools::call_in_run(&missions, WS, Some("run_16_nov"), "3", "missions_start_agents",
        &args(json!({"agents": [{"title": "Reevaluare cod: ce s-a reparat", "instructions": "Review."}]})));
    assert_eq!(new["ok"], true, "{new}");
    assert_eq!(new["agents"][0]["title"], "Reevaluare cod: ce s-a reparat", "the new work is not dropped: {new}");
    assert_ne!(new["agents"][0]["id"], old["agents"][0]["id"], "{new}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2);
    // The same request re-delivered within its own turn still starts nothing new.
    let again = crate::tools::call_in_run(&missions, WS, Some("run_16_nov"), "3", "missions_start_agents",
        &args(json!({"agents": [{"title": "Reevaluare cod: ce s-a reparat", "instructions": "Review."}]})));
    assert_eq!(again["agents"][0]["id"], new["agents"][0]["id"], "{again}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2);
}

/// P1 (6), the re-grade: the old agent that came back also had its working
/// folder changed. A call that names an existing agent never changes it.
#[test]
fn n11694_p6_a_call_that_names_an_existing_agent_never_changes_its_folder() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let old = crate::tools::call(&missions, WS, "5", "missions_start_agents",
        &args(json!({"agents": [{"title": "Cercetare Companion", "instructions": "Research."}]})));
    assert_eq!(old["ok"], true, "{old}");
    let id = old["agents"][0]["id"].as_str().unwrap().to_owned();
    let before = missions.store.agent(&id).unwrap().unwrap();
    let again = crate::tools::call(&missions, WS, "5", "missions_start_agents",
        &args(json!({"agents": [{"title": "Cercetare Companion", "instructions": "Research.", "isolation": "worktree", "zone": ["docs"]}]})));
    assert_eq!(again["agents"][0]["id"], json!(id), "{again}");
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(!project.settings.isolated_agents.contains(&id), "no own copy added to an existing agent");
    assert!(!project.settings.agent_zones.contains_key(&id), "no zone added to an existing agent");
    let after = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!(after.worktree_path, before.worktree_path);
    assert_eq!(missions.store.agents(WS).unwrap().len(), 1);
}

/// P8 (8), RENOTARE row 67: agents' "finished" updates waited 13 to 25
/// minutes for the Coordinator's long turn to end. As in Claude's threads
/// and the CLI: while its turn is live, an update goes into that turn (read
/// at its next step); only with no live turn does it start a new one.
#[test]
fn n11694_p8_an_agent_update_reaches_the_coordinators_live_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = crate::engine_tests::start(&missions, "call_1", 1);
    assert_eq!(started["ok"], true, "{started}");
    fake.set("run_coord_1", crate::engine::Phase::Running, "", 1);
    fake.w().steer_ok = true;
    let starts = fake.w().started.len();
    fake.set("run_1", crate::engine::Phase::Finished, "Done.", 2);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(31_000);
    missions.tick(WS).unwrap();
    let steers: Vec<(String, String)> = fake.w().steers.clone();
    assert!(steers.iter().any(|(run, text)| run == "run_coord_1" && text.contains("Task 0")), "the update went into the live turn: {steers:?}");
    assert!(missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().is_empty(), "nothing left waiting for the turn's end");
    assert_eq!(fake.w().started.len(), starts, "no new Coordinator turn while one is live");
    // When the live turn ends, the update is not told a second time.
    fake.set("run_coord_1", crate::engine::Phase::Finished, "Ok.", 3);
    fake.advance_for_tests(31_000);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().started.len(), starts, "the update is not told again: {:?}", fake.w().started.iter().map(|s| &s.1.prompt).collect::<Vec<_>>());
}

/// P8: a turn that does not take the update leaves it for the next turn,
/// as before.
#[test]
fn n11694_p8_an_update_the_live_turn_refuses_waits_for_the_next_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    crate::engine_tests::start(&missions, "call_1", 1);
    fake.set("run_coord_1", crate::engine::Phase::Running, "", 1);
    fake.w().steer_ok = false;
    fake.set("run_1", crate::engine::Phase::Finished, "Done.", 2);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(31_000);
    missions.tick(WS).unwrap();
    assert!(!missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().is_empty(), "it waits for the next turn");
}

/// Round 4 on 1.1.69.8 (Undo after a merge): the Coordinator's first answer
/// after the owner's "Undo" still said Undo was not pressed. The owner's own
/// choices never wake it, but a turn already running takes them.
#[test]
fn n10_r4_07_an_owner_choice_reaches_the_coordinators_live_turn_and_wakes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = crate::engine_tests::start(&missions, "call_1", 1);
    assert_eq!(started["ok"], true, "{started}");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    fake.set("run_coord_1", crate::engine::Phase::Running, "", 1);
    fake.w().steer_ok = true;
    let starts = fake.w().started.len();
    missions.store.push_event(WS, &format!("{}{}", crate::merge::KIND_PREFIX, agent.agent_id),
        "The owner undid the merge of \"Task 0\" into \"main\"; its branch is kept.", crate::model::EventKind::OwnerAction).unwrap();
    missions.tick(WS).unwrap();
    let steers: Vec<(String, String)> = fake.w().steers.clone();
    assert!(steers.iter().any(|(run, text)| run == "run_coord_1" && text.contains("undid the merge")), "the live turn was told: {steers:?}");
    assert!(missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().is_empty());
    // With no live turn, the owner's choice still wakes nothing (K8.1: quiet).
    fake.set("run_coord_1", crate::engine::Phase::Finished, "Ok.", 2);
    missions.tick(WS).unwrap();
    missions.store.push_event(WS, &format!("{}{}", crate::merge::KIND_PREFIX, agent.agent_id),
        "The owner chose not to merge \"Task 0\".", crate::model::EventKind::OwnerAction).unwrap();
    fake.advance_for_tests(31_000);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().started.len(), starts, "no Coordinator turn for a quiet choice");
}

/// 23 Dec 2026: an agent's update that went into the owner's own turn was
/// watched as a wake (there had been none yet), so the app stopped the
/// owner's turn when the owner wrote again, or after five quiet minutes.
#[test]
fn n11902_the_owners_turn_that_took_an_update_is_never_stopped_by_the_app() {
    for writes_again in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        update_in_the_owners_turn(&missions, &fake);
        fake.w().owner_queued = writes_again;
        for _ in 0..3 {
            fake.advance_for_tests(6 * 60_000);
            missions.tick(WS).unwrap();
        }
        assert!(!fake.w().cancels.iter().any(|run| run == "run_coord_1"), "writes again {writes_again}: {:?}", fake.w().cancels);
    }
}

/// 23 Dec 2026: an update taken by the owner's own turn was lost when that
/// turn failed after an earlier wake: nothing looked at it again. It now
/// comes back as a failed wake's updates do.
#[test]
fn n11902_an_update_in_an_owners_turn_that_fails_is_not_lost() {
    for earlier_wake in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        if earlier_wake {
            crate::engine_tests::start(&missions, "call_0", 1);
            fake.set("run_coord_1", crate::engine::Phase::Finished, "Ok.", 1);
            fake.set("run_1", crate::engine::Phase::Finished, "Done.", 2);
            missions.tick(WS).unwrap();
            fake.advance_for_tests(31_000);
            missions.tick(WS).unwrap();
            let wake = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
            assert_ne!(wake, "run_coord_1", "the coordinator was woken");
            fake.set(&wake, crate::engine::Phase::Finished, "Ok.", 3);
            missions.tick(WS).unwrap();
            missions.store.update_project(WS, |p| { p.coordinator_run_id = Some("run_coord_1".into()); Ok(()) }).unwrap();
        }
        update_in_the_owners_turn(&missions, &fake);
        fake.set("run_coord_1", crate::engine::Phase::Failed, "", 9);
        for _ in 0..3 {
            fake.advance_for_tests(31_000);
            missions.tick(WS).unwrap();
        }
        let told_again = fake.w().started.iter().any(|(_, start)| start.role == crate::engine::Role::Coordinator && start.prompt.contains("Late news"));
        let waiting = missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().iter().any(|i| i.body.contains("Late news"));
        assert!(told_again || waiting || !missions.store.open_owner_cards(WS).unwrap().is_empty(), "earlier wake {earlier_wake}: the update waits, is told again or is on the owner's card");
    }
}

/// One update, taken by the owner's live turn (`run_coord_1`).
fn update_in_the_owners_turn(missions: &crate::Missions, fake: &crate::engine_tests::Fake) {
    if missions.store.agents(WS).unwrap().is_empty() {
        crate::engine_tests::start(missions, "call_1", 1);
    }
    let agent = missions.store.agents(WS).unwrap().remove(0);
    fake.set("run_coord_1", crate::engine::Phase::Running, "", 5);
    fake.w().steer_ok = true;
    missions.store.push_event(WS, &format!("{}{}", crate::merge::KIND_PREFIX, agent.agent_id),
        "Late news.", crate::model::EventKind::OwnerAction).unwrap();
    missions.tick(WS).unwrap();
    assert!(fake.w().steers.iter().any(|(run, text)| run == "run_coord_1" && text.contains("Late news")), "the live turn took it: {:?}", fake.w().steers);
}

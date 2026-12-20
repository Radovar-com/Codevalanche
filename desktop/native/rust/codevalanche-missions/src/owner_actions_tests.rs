//! The owner's actions on agents reach the coordinator (SPEC-SINCRONIZARE):
//! a row in its chat now, a note at its next wake, never a wake of their own.

use super::*;
use crate::watch::{TurnEnd, WatchedTurn};

fn wakes(fake: &Fake) -> Vec<RunStart> {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.clone()).collect()
}

fn revision(missions: &Missions, id: &str) -> u64 {
    missions.store.agent(id).unwrap().unwrap().revision
}

// n10 E1 (K8.1): closing and renaming stay quiet notes for the next wake, but
// the owner writing to an agent is a decision event and wakes the coordinator.
// An agent finishing while another still works is information: it waits
// for the next event requiring a decision.
#[test]
fn closing_and_renaming_are_notes_at_the_next_wake_and_writing_directly_wakes_now() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let (a, b) = (started["agents"][0]["id"].as_str().unwrap().to_owned(), started["agents"][1]["id"].as_str().unwrap().to_owned());
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "done a", 3);
    missions.tick(WS).unwrap();
    assert!(wakes(&fake).is_empty(), "a finished while b works: information waits for company");
    fake.advance(crate::engine::INFORM_BATCH_MS);
    missions.tick(WS).unwrap();
    assert!(wakes(&fake).is_empty(), "no wake after the former information deadline");
    let before = wakes(&fake).len();
    let posts_before = fake.w().posts.len();

    missions.task_action(WS, &a, Some(revision(&missions, &a)), "owner_closed", None).unwrap();
    missions.task_action(WS, &a, Some(revision(&missions, &a)), "owner_renamed", Some("Login page fix")).unwrap();
    assert_eq!(missions.store.agent(&a).unwrap().unwrap().title, "Login page fix", "the coordinator names it as the owner does");
    missions.tick(WS).unwrap();
    fake.advance(10 * crate::engine::INFORM_BATCH_MS);
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), before, "the owner's clicks never wake the coordinator by themselves");

    let conversation = missions.store.agent(&b).unwrap().unwrap().conversation_id;
    missions.observe_turn(WS, WatchedTurn { conversation_id: conversation, title: "x".into(), end: TurnEnd::Finished, answer: String::new(), changed_files: vec![] }).unwrap();
    let rows: Vec<String> = fake.w().posts[posts_before..].iter().map(|(_, body)| body.clone()).collect();
    assert_eq!(rows.len(), 3, "{rows:?}");
    assert!(rows[0].ends_with("[codevalanche:missions.ownerClosed]") && rows[1].ends_with("[codevalanche:missions.ownerRenamed]") && rows[2].ends_with("[codevalanche:missions.ownerWrote]"), "{rows:?}");
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), before + 1, "the owner writing to an agent is a decision: it wakes at once");
    let wake = wakes(&fake).last().unwrap().prompt.clone();
    assert!(wake.contains("closed it from the sidebar") && wake.contains("renamed it to \"Login page fix\"") && wake.contains("wrote in its conversation directly"), "{wake}");
    assert!(wake.find("wrote in its conversation directly").unwrap() < wake.find("closed it from the sidebar").unwrap(), "the decision first, the quiet notes after");

    let unknown = missions.task_action(WS, &a, Some(revision(&missions, &a)), "owner_wrote", None);
    assert!(unknown.is_err(), "writing directly is seen by the app, not claimed by the UI");
}

#[test]
fn the_agent_window_knows_who_ended_it_and_a_new_message_forgets_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let (a, b) = (started["agents"][0]["id"].as_str().unwrap().to_owned(), started["agents"][1]["id"].as_str().unwrap().to_owned());
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done a", 2);
    fake.set("run_2", Phase::Finished, "done b", 2);
    missions.tick(WS).unwrap();
    tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": [a.clone()]})));
    missions.task_action(WS, &b, Some(revision(&missions, &b)), "accept_as_is", None).unwrap();
    let by = |missions: &Missions, id: &str| {
        let view = crate::views::overview(&missions.project_of(WS).unwrap(), &missions.list_agents(WS).unwrap(), false);
        let task = view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == id).unwrap().clone();
        let thread = view["threads"].as_array().unwrap().iter().find(|t| t["threadId"] == id).unwrap().clone();
        assert!(thread["why"].is_null(), "who ended it is no reason shown on the card: {thread}");
        task["closedBy"].clone()
    };
    assert_eq!(by(&missions, &a), "coordinator");
    assert_eq!(by(&missions, &b), "owner");
    missions.task_action(WS, &a, Some(revision(&missions, &a)), "reopen", None).unwrap();
    assert!(by(&missions, &a).is_null(), "reopened, it is nobody's ended agent");
}

/// The mounted sidebar regression consumes these actual persisted overview
/// snapshots, rather than inventing a closed conversation flag in JavaScript.
#[test]
fn sidebar_close_projection_survives_reload_and_owner_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "sidebar-close", 3);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter()
        .map(|agent| agent["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "First result stays in the conversation.", 2);
    fake.set("run_2", Phase::Finished, "An ordinary finished task stays open.", 2);
    missions.tick(WS).unwrap();
    let overview = |missions: &Missions| crate::views::overview(
        &missions.project_of(WS).unwrap(), &missions.list_agents(WS).unwrap(), true);
    let before = overview(&missions);
    let conversation = missions.store.agent(&ids[0]).unwrap().unwrap().conversation_id;
    let answer = tools::call(&missions, WS, "close", "missions_close_agents", &args(json!({"agents": [ids[0]]})));
    assert_eq!(answer["ok"], true, "{answer}");

    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let closed = overview(&missions);
    assert_eq!(closed["tasks"][0]["closedBy"], "coordinator");
    assert_eq!(closed["tasks"][0]["activeAssignment"], false);
    assert!(closed["tasks"][1].get("closedBy").is_none(), "finished is not closed");
    assert_eq!(closed["tasks"][1]["activeAssignment"], true);
    let runs_before = fake.started_len();
    missions.task_action(WS, &ids[0], Some(revision(&missions, &ids[0])), "owner_reopened", None).unwrap();

    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let reopened = overview(&missions);
    let agent = missions.store.agent(&ids[0]).unwrap().unwrap();
    assert_eq!(agent.state, AgentState::Idle, "Reopen makes the task open without starting work");
    assert!(agent.waiting_reason.is_none());
    assert_eq!(agent.conversation_id, conversation);
    assert_eq!(agent.last_answer.as_deref(), Some("First result stays in the conversation."));
    assert!(reopened["tasks"][0].get("closedBy").is_none());
    assert_eq!(reopened["tasks"][0]["activeAssignment"], true);
    assert_eq!(fake.started_len(), runs_before, "opening a task never starts a model turn");
    missions.close_agents(WS, &[ids[0].clone()], false).unwrap();
    let reclosed = overview(&missions);
    fake.set("run_direct_owner", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &conversation, "run_direct_owner").unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let direct = overview(&missions);
    assert!(direct["tasks"][0].get("closedBy").is_none());
    assert_eq!(direct["tasks"][0]["activeAssignment"], true);
    println!("MISSION_SIDEBAR_CLOSE_BRIDGE={}", json!({"before": before, "closed": closed, "reopened": reopened, "reclosed": reclosed, "direct": direct}));
}

#[test]
fn owner_reopen_does_not_change_an_agent_that_is_already_working() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "working", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    let before = missions.store.agent(id).unwrap().unwrap();
    missions.task_action(WS, id, Some(before.revision), "owner_reopened", None).unwrap();
    assert_eq!(missions.store.agent(id).unwrap().unwrap(), before);
    assert_eq!(fake.started_len(), 1);
    assert!(fake.w().cancels.is_empty());
}

#[test]
fn a_fresh_direct_turn_reopens_a_closed_agent_but_its_old_run_does_not() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "direct-reopen", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.finish("run_1");
    missions.tick(WS).unwrap();
    missions.close_agents(WS, &[id.to_owned()], false).unwrap();
    let closed = missions.store.agent(id).unwrap().unwrap();
    missions.on_direct_agent_turn(WS, &closed.conversation_id, "run_1").unwrap();
    assert_eq!(missions.store.agent(id).unwrap().unwrap(), closed, "an old stopped run or its approval never reopens the task");
    fake.set("run_direct_owner", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &closed.conversation_id, "run_direct_owner").unwrap();
    let active = missions.store.agent(id).unwrap().unwrap();
    assert_eq!(active.state, AgentState::Idle, "the native run owns its own progress and retries");
    assert_eq!(active.run_id.as_deref(), Some("run_direct_owner"));
    assert!(active.waiting_reason.is_none());
    assert_eq!(active.conversation_id, closed.conversation_id);
    assert_eq!(active.last_answer, closed.last_answer);
    fake.set("run_direct_owner", Phase::Failed, "Direct request failed", 3);
    let starts = fake.started_len();
    missions.tick(WS).unwrap();
    let finished = missions.store.agent(id).unwrap().unwrap();
    assert_eq!(finished.state, AgentState::Idle);
    assert_eq!(fake.started_len(), starts, "Missions must not retry the old assignment with the direct turn's authority");
    assert!(finished.waiting_reason.is_none());
    missions.close_agents(WS, &[id.to_owned()], false).unwrap();
    missions.archive(WS).unwrap();
    missions.on_direct_agent_turn(WS, &closed.conversation_id, "run_direct_while_archived").unwrap();
    assert_eq!(missions.store.agent(id).unwrap().unwrap().state, AgentState::Idle);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Archived, "a direct conversation turn does not turn the coordinator back on");
    assert_eq!(fake.started_len(), starts);
}


fn verification_scope_ready(dir: &tempfile::TempDir) -> (Missions, Fake, String, String) {
    let (missions, fake) = setup(dir);
    let started = start(&missions, "verification-scope-start", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.finish("run_1");
    missions.tick(WS).unwrap();
    missions.verify_agent(WS, &id, "passed", Some("Ran its tests: all green."), Some(2)).unwrap();
    let conversation = missions.store.agent(&id).unwrap().unwrap().conversation_id;
    (missions, fake, id, conversation)
}

fn verification_scope_view(missions: &Missions) -> Value {
    crate::views::overview(&missions.store.project(WS).unwrap().unwrap(), &missions.store.agents(WS).unwrap(), false)
}

fn verification_scope_passed(missions: &Missions, id: &str) -> bool {
    missions.store.project(WS).unwrap().unwrap().settings.agent_checks.get(id).is_some_and(|check| check["outcome"] == "passed")
}

#[test]
fn verification_scope_direct_work_invalidates_the_previous_pass_after_persist_reload() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, conversation) = verification_scope_ready(&dir);
    let before = missions.store.agent(&id).unwrap().unwrap();
    fake.set("run_owner_new", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &conversation, "run_owner_new").unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let working = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!(working.run_id.as_deref(), Some("run_owner_new"));
    assert_eq!(working.state, AgentState::Idle, "the native owner turn stays observational, outside Missions retry/watchdog");
    assert_eq!(working.last_answer, before.last_answer);
    // n10-NATIV B1-A1-revert (Maintainer): the owner's turn alone voids nothing;
    // its end does when the files changed (here unknown: no checkout).
    assert!(verification_scope_passed(&missions, &id));
    fake.set("run_owner_new", Phase::Finished, "New owner result", 3);
    missions.observe_turn(WS, WatchedTurn { conversation_id: conversation, title: "Owner turn".into(), end: TurnEnd::Finished, answer: "New owner result".into(), changed_files: vec![] }).unwrap();
    let starts = fake.started_len();
    missions.tick(WS).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert_ne!(verification_scope_view(&missions)["tasks"][0]["state"], "verified", "a new unverified answer cannot inherit the previous check");
    assert_eq!(fake.started_len(), starts, "observing direct work never retries old instructions");
}

#[test]
fn verification_scope_delegated_reuse_invalidates_only_after_native_acceptance() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, _) = verification_scope_ready(&dir);
    missions.message_agent(WS, &id, "A new delegated task", false).unwrap();
    let run = missions.store.agent(&id).unwrap().unwrap().run_id.unwrap();
    assert_ne!(run, "run_1");
    fake.finish(&run);
    missions.tick(WS).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake));
    assert!(!verification_scope_passed(&missions, &id));
    assert_ne!(verification_scope_view(&missions)["tasks"][0]["state"], "verified");
}

#[test]
fn verification_scope_rejected_foreign_draft_and_identical_run_preserve_the_check() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, conversation) = verification_scope_ready(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    missions.on_direct_agent_turn("foreign-workspace", &conversation, "run_foreign").unwrap();
    missions.on_direct_agent_turn(WS, "foreign-conversation", "run_foreign").unwrap();
    missions.on_direct_agent_turn(WS, &conversation, "run_1").unwrap();
    assert_eq!(missions.store.project(WS).unwrap().unwrap(), project, "reads, drafts, foreign scope and same run are not new accepted work");
    fake.w().refuse_start = true;
    missions.message_agent(WS, &id, "A refused native start", false).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake));
    assert!(verification_scope_passed(&missions, &id), "a refused native start does not erase the prior check");
}

// The native observation becoming terminal does not itself close the
// ledger turn. Studio sends a separate, run-bound completion event.
fn settle_direct_owner_turn(missions: &Missions, id: &str, conversation: &str, answer: &str) {
    let run = "run_owner_new";
    let before = missions.store.agent_checks(WS, id).unwrap().len();
    let err = missions.verify_agent(WS, id, "passed", Some("Premature verification."), Some(3)).unwrap_err();
    assert_eq!(err.code, "verification_turn_outdated");
    assert_eq!(missions.store.agent_checks(WS, id).unwrap().len(), before);
    missions.observe_turn_of_run(WS, run, WatchedTurn {
        conversation_id: conversation.into(), title: "Owner turn".into(),
        end: TurnEnd::Finished, answer: answer.into(), changed_files: vec![],
    }).unwrap();
    let turns = missions.store.agent_turns(WS, id).unwrap();
    let latest = turns.last().unwrap();
    assert_eq!(latest.run_id, run);
    assert_eq!(latest.end, Some(crate::turns::TurnEnd::Finished));
}

#[test]
fn verification_scope_current_check_survives_same_direct_run_replay() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, conversation) = verification_scope_ready(&dir);
    fake.set("run_owner_new", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &conversation, "run_owner_new").unwrap();
    fake.finish("run_owner_new");
    settle_direct_owner_turn(&missions, &id, &conversation, "done");
    pass_or_still_passed(&missions, &id, 3);
    let project = missions.store.project(WS).unwrap().unwrap();
    missions.on_direct_agent_turn(WS, &conversation, "run_owner_new").unwrap();
    assert_eq!(missions.store.project(WS).unwrap().unwrap(), project);
    assert_eq!(verification_scope_view(&missions)["tasks"][0]["state"], "verified");
}

#[test]
fn verification_scope_running_observational_owner_work_cannot_be_verified() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, conversation) = verification_scope_ready(&dir);
    fake.set("run_owner_new", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &conversation, "run_owner_new").unwrap();
    assert!(missions.verify_agent(WS, &id, "passed", Some("Ran its tests: all green."), Some(3)).is_err(), "Idle tracks native owner work without making its active result verifiable");
}

#[test]
fn verification_scope_pending_delivery_cannot_be_checked_before_its_late_receipt() {
    use crate::steering::SteerOutcome;
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, _) = verification_scope_ready(&dir);
    missions.store.update_agent(&id, None, |a| { a.state = AgentState::Working; Ok(()) }).unwrap();
    fake.set("run_1", Phase::Running, "", 4);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.message_agent_identified(WS, &id, "Correction awaiting receipt", true, Some("late-verification-receipt")).unwrap();
    fake.finish("run_1");missions.tick(WS).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Idle);
    let before = missions.store.project(WS).unwrap().unwrap();
    assert!(missions.verify_agent(WS, &id, "passed", Some("Ran its tests: all green."), Some(9)).is_err(), "a terminal run cannot prove whether its pending native input was delivered");
    assert_eq!(missions.store.project(WS).unwrap().unwrap(), before, "refusing an uncertain check preserves the existing check and receipt");
    assert!(missions.store.steer_unconfirmed(WS, &id, "run_1").unwrap());
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    missions.tick(WS).unwrap();
    assert!(verification_scope_passed(&missions, &id), "n10-NATIV B1-A1-revert: an accepted message alone voids no pass");
    pass_or_still_passed(&missions, &id, 9);
    let current = missions.store.project(WS).unwrap().unwrap();
    missions.message_agent_identified(WS, &id, "Correction awaiting receipt", true, Some("late-verification-receipt")).unwrap();
    assert_eq!(missions.store.project(WS).unwrap().unwrap(), current, "resolved receipt replay retains the newly valid check");
    // 1.1.69.4 P8: updates for the Coordinator's live turn are steered too; only the agent's count here.
    assert_eq!(fake.w().steers.iter().filter(|(run, _)| run != "run_coord_1").count(), 1);
    assert!(fake.w().cancels.is_empty());
}

#[test]
fn verification_scope_refused_and_other_run_receipts_do_not_block_current_checks() {
    use crate::steering::SteerOutcome;
    for foreign_pending in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake, id, conversation) = verification_scope_ready(&dir);
        missions.store.update_agent(&id, None, |a| { a.state = AgentState::Working; Ok(()) }).unwrap();
        fake.set("run_1", Phase::Running, "", 4);
        fake.w().steer_outcome = Some(if foreign_pending { SteerOutcome::Unknown } else { SteerOutcome::Refused });
        missions.message_agent_identified(WS, &id, "A different receipt", true, Some("other-verification-receipt")).unwrap();
        assert!(verification_scope_passed(&missions, &id), "unknown and refused delivery do not revoke proof themselves");
        fake.finish("run_1");missions.tick(WS).unwrap();
        let run = if foreign_pending {
            fake.set("run_owner_new", Phase::Finished, "Current owner result", 3);
            missions.on_direct_agent_turn(WS, &conversation, "run_owner_new").unwrap();
            settle_direct_owner_turn(&missions, &id, &conversation, "Current owner result");
            assert!(missions.store.steer_unconfirmed(WS, &id, "run_1").unwrap());
            "run_owner_new".to_owned()
        } else {
            let run = missions.store.agent(&id).unwrap().unwrap().run_id.unwrap();
            assert_ne!(run, "run_1", "refused live input is queued and admitted normally");
            fake.finish(&run);missions.tick(WS).unwrap();
            run
        };
        assert!(!missions.store.steer_unconfirmed(WS, &id, &run).unwrap());
        pass_or_still_passed(&missions, &id, 7);
        assert_eq!(verification_scope_view(&missions)["tasks"][0]["state"], "verified");
        // 1.1.69.4 P8: the Coordinator's live turn gets its updates steered; only the agent's words count here.
        assert_eq!(fake.w().steers.iter().filter(|(run, _)| run != "run_coord_1").count(), 1, "verification never resends native words");
        assert!(fake.w().cancels.is_empty());
    }
}

#[test]
fn verification_scope_unknown_and_replayed_steers_preserve_checks_but_acceptance_invalidates() {
    use crate::steering::SteerOutcome;
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, _) = verification_scope_ready(&dir);
    // A persisted pre-upgrade check can remain alongside a live native turn.
    missions.store.update_agent(&id, None, |a| { a.state = AgentState::Working; Ok(()) }).unwrap();
    fake.set("run_1", Phase::Running, "", 4);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    let (_, delivery) = missions.message_agent_identified(WS, &id, "Accepted correction", true, Some("verification-steer")).unwrap();
    assert_eq!(delivery, Delivery::Unconfirmed);
    assert!(verification_scope_passed(&missions, &id));
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    missions.tick(WS).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert!(verification_scope_passed(&missions, &id), "n10-NATIV B1-A1-revert (Maintainer): an accepted message alone voids no pass");
    fake.finish("run_1");missions.tick(WS).unwrap();
    pass_or_still_passed(&missions, &id, 5);
    let project = missions.store.project(WS).unwrap().unwrap();
    missions.message_agent_identified(WS, &id, "Accepted correction", true, Some("verification-steer")).unwrap();
    assert_eq!(missions.store.project(WS).unwrap().unwrap(), project, "replaying the accepted intent cannot erase a later verification");
}

#[test]
fn verification_scope_bridge_emits_real_persisted_footer_stages() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, conversation) = verification_scope_ready(&dir);
    let before = verification_scope_view(&missions);
    assert_eq!(before["tasks"][0]["state"], "verified");
    fake.set("run_owner_new", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &conversation, "run_owner_new").unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let working = verification_scope_view(&missions);
    fake.finish("run_owner_new");
    missions.observe_turn_of_run(WS, "run_owner_new", WatchedTurn {
        conversation_id: conversation,
        title: "Owner turn".into(),
        end: TurnEnd::Finished,
        answer: "New owner result".into(),
        changed_files: vec![],
    }).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake));
    let unverified = verification_scope_view(&missions);
    assert_eq!(unverified["tasks"][0]["summary"], "New owner result");
    assert_eq!(unverified["tasks"][0]["state"], "done_not_verified");
    missions.verify_agent(WS, &id, "passed", Some("Ran its tests: all green."), Some(3)).unwrap();
    let verified = verification_scope_view(&missions);
    assert_eq!(verified["tasks"][0]["state"], "verified");
    println!("MISSIONS_VERIFICATION_SCOPE_BRIDGE={}", json!({"before":before,"working":working,"unverified":unverified,"verified":verified}));
}

// Maintainer, 13 Nov 2026: deleting a working agent's conversation stops the agent and tells the coordinator once.
#[test]
fn deleting_a_working_agents_conversation_cancels_it_and_tells_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let (a, b) = (started["agents"][0]["id"].as_str().unwrap().to_owned(), started["agents"][1]["id"].as_str().unwrap().to_owned());
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Running, "", 1);
    fake.set("run_2", Phase::Finished, "done b", 2);
    missions.tick(WS).unwrap();
    let posts_before = fake.w().posts.len();
    let conversation = missions.store.agent(&a).unwrap().unwrap().conversation_id;
    missions.on_conversation_deleted(WS, &conversation).unwrap();
    let agent = missions.store.agent(&a).unwrap().unwrap();
    assert_eq!(agent.state, crate::model::AgentState::Cancelled);
    assert_eq!(agent.waiting_reason.as_deref(), Some(crate::model::DELETED_BY_OWNER));
    let rows: Vec<String> = fake.w().posts[posts_before..].iter().map(|(_, body)| body.clone()).collect();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(rows[0].ends_with("[codevalanche:missions.ownerDeleted]"), "{rows:?}");
    assert_ne!(missions.store.agent(&b).unwrap().unwrap().state, crate::model::AgentState::Cancelled, "the other agent is untouched");
    missions.on_conversation_deleted(WS, "not-an-agent-conversation").unwrap();
    assert_eq!(fake.w().posts.len(), posts_before + 1, "a conversation that is no agent's posts nothing");
}

// Maintainer, 14 Nov 2026 (probe A): the agent ended its turn waiting in the
// background; Claude Code woke it by itself when the wait ended and it answered
// "DONE-A … BANANA". The app did not follow that turn: the card kept the old
// answer, the coordinator heard nothing about it, and later read "the owner
// wrote in its conversation directly". The CLI's own turn is the agent's.
#[test]
fn a_turn_the_cli_starts_by_itself_is_the_agents_and_never_the_owners() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let a = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "The 90-second wait is still running in the background.", 3);
    missions.tick(WS).unwrap();
    let woke = fake.w().started.iter().rev().find(|(_, s)| s.role == Role::Coordinator).map(|(run, _)| run.clone()).unwrap();
    fake.finish(&woke);
    missions.tick(WS).unwrap();
    let (before, posts_before) = (wakes(&fake).len(), fake.w().posts.len());
    let conversation = missions.store.agent(&a).unwrap().unwrap().conversation_id;

    assert!(missions.on_agent_self_turn(WS, &conversation, "run_self_1").unwrap());
    assert_eq!(missions.store.agent(&a).unwrap().unwrap().state, AgentState::Working, "the card shows it working");
    fake.set("run_self_1", Phase::Finished, "DONE-A BANANA", 2);
    missions.tick(WS).unwrap();
    let agent = missions.store.agent(&a).unwrap().unwrap();
    assert_eq!((agent.state, agent.last_answer.as_deref()), (AgentState::Idle, Some("DONE-A BANANA")), "the card has the new answer");
    missions.observe_turn(WS, WatchedTurn { conversation_id: conversation, title: "x".into(), end: TurnEnd::Finished, answer: "DONE-A BANANA".into(), changed_files: vec![] }).unwrap();
    let rows: Vec<String> = fake.w().posts[posts_before..].iter().map(|(_, body)| body.clone()).collect();
    assert!(!rows.iter().any(|r| r.ends_with("[codevalanche:missions.ownerWrote]")), "the owner wrote nothing: {rows:?}");
    assert_eq!(wakes(&fake).len(), before + 1, "the coordinator is told");
    let wake = wakes(&fake).last().unwrap().prompt.clone();
    assert!(wake.contains("DONE-A BANANA") && !wake.contains("wrote in its conversation directly"), "{wake}");
}

/// n10-NATIV B1-A1-revert (Maintainer, 15 Nov 2026): a message no longer voids a
/// pass, so a second "passed" for unchanged work is refused as already passed
/// (D1, K6.8); either way the agent stays verified.
fn pass_or_still_passed(missions: &Missions, id: &str, tests: u64) {
    match missions.verify_agent(WS, id, "passed", Some("Ran its tests: all green."), Some(tests)) {
        Ok(_) => {}
        Err(error) => assert_eq!(error.code, "already_passed", "{error:?}"),
    }
}

/// Sol 24 Nov 2026 (P10/P12): a run cut by an app update left the agent
/// Failed; the owner pressed Continue in its window and the agent finished
/// its work, but the card stayed on Error. The owner's new turn takes the
/// agent out of Failed; a later failure of that turn is the runtime's again.
#[test]
fn a_failed_agent_the_owner_continues_leaves_error() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "failed-continue", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    fake.set("run_coord_1", Phase::Running, "", 1);
    missions.store.update_agent(id, None, |a| { a.state = AgentState::Failed; Ok(()) }).unwrap();
    let failed = missions.store.agent(id).unwrap().unwrap();
    // The old run's late events never take it out of Failed.
    missions.on_agent_turn_started(WS, &failed.conversation_id, "run_1", crate::turns::TurnOrigin::Owner, None).unwrap();
    assert_eq!(missions.store.agent(id).unwrap().unwrap().state, AgentState::Failed);
    fake.set("run_continue", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &failed.conversation_id, "run_continue").unwrap();
    let continued = missions.store.agent(id).unwrap().unwrap();
    assert_eq!((continued.state, continued.run_id.as_deref()), (AgentState::Idle, Some("run_continue")));
    let starts = fake.started_len();
    fake.set("run_continue", Phase::Finished, "Done: committed and tested.", 3);
    missions.tick(WS).unwrap();
    let done = missions.store.agent(id).unwrap().unwrap();
    assert_ne!(done.state, AgentState::Failed, "the card shows the newest run, not the old error");
    assert_eq!(fake.started_len(), starts, "nothing is started again by the app");
    // An agent the owner deleted stays as it ended.
    missions.store.update_agent(id, None, |a| { a.state = AgentState::Failed; a.waiting_reason = Some(crate::model::DELETED_BY_OWNER.into()); Ok(()) }).unwrap();
    missions.on_direct_agent_turn(WS, &failed.conversation_id, "run_after_delete").unwrap();
    assert_eq!(missions.store.agent(id).unwrap().unwrap().state, AgentState::Failed);
}

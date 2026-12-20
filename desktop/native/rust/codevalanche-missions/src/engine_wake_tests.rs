//! The coordinator's wakes: the owner's message goes first, a silent wake is
//! stopped, and the events of a wake that did not get through are never lost.

use super::*;

const RESULT: &str = "Done: the payments tests pass.";

/// A project whose coordinator was just woken with one agent's result.
fn woken(dir: &tempfile::TempDir) -> (Missions, Fake, String) {
    let (missions, fake) = setup(dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, RESULT, 5);
    missions.tick(WS).unwrap();
    let (wake, start) = fake.w().started.last().cloned().unwrap();
    assert_eq!(start.role, Role::Coordinator);
    assert!(start.prompt.contains(RESULT));
    assert!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().is_empty());
    (missions, fake, wake)
}

fn wakes_with_result(fake: &Fake) -> usize {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator && s.prompt.contains(RESULT)).count()
}

fn owner_turn(missions: &Missions, fake: &Fake, run: &str) {
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: run.into(),
            model_id: Some("anthropic/claude".into()),
            words: "What is the status?".into(),
            by_missions: false,
        })
        .unwrap();
    fake.set(run, Phase::Running, "", 1);
}

#[test]
fn the_owner_s_message_stops_a_running_wake_and_its_events_follow_the_owner_s_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, wake) = woken(&dir);
    fake.w().owner_queued = true;
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().cancels, [wake.clone()]);
    assert_eq!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().len(), 1, "the result is back in the queue");
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 1, "no wake while the owner's message waits");

    owner_turn(&missions, &fake, "run_owner");
    fake.w().owner_queued = false;
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 1, "no wake during the owner's turn");
    fake.finish("run_owner");
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 2, "the result rides the next wake, with no pause");
    assert_eq!(fake.w().cancels.len(), 1);
}

#[test]
fn no_wake_starts_while_the_owner_s_message_waits() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.w().owner_queued = true;
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, RESULT, 5);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 0);
    assert_eq!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().len(), 1);
    assert!(fake.w().cancels.is_empty(), "the owner's own turn is never stopped");
}

#[test]
fn a_wake_with_no_new_step_for_five_minutes_is_stopped_and_retried_after_a_pause() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, wake) = woken(&dir);
    fake.advance_for_tests(WAKE_SILENT_MS - 1_000);
    missions.tick(WS).unwrap();
    // A new step starts the five minutes again.
    fake.set(&wake, Phase::Running, "", 2);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(WAKE_SILENT_MS - 1_000);
    missions.tick(WS).unwrap();
    assert!(fake.w().cancels.is_empty(), "a wake that keeps taking steps is never stopped");

    fake.advance_for_tests(1_000);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().cancels, [wake]);
    assert_eq!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().len(), 1);
    fake.advance_for_tests(WAKE_BACKOFF_MS[0] - 1);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 1, "it waits out the pause");
    fake.advance_for_tests(1);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 2);
}

#[test]
fn waiting_on_the_owner_or_a_usage_limit_is_not_silence() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, wake) = woken(&dir);
    for phase in [Phase::Waiting, Phase::QuotaPaused] {
        fake.set(&wake, phase, "", 1);
        missions.tick(WS).unwrap();
        fake.advance_for_tests(3 * WAKE_SILENT_MS);
        missions.tick(WS).unwrap();
    }
    assert!(fake.w().cancels.is_empty());
}

#[test]
fn failed_wakes_come_back_after_one_then_five_minutes_and_are_set_aside_after_three() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, first) = woken(&dir);
    fake.set(&first, Phase::Failed, "", 2);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().len(), 1);
    fake.advance_for_tests(WAKE_BACKOFF_MS[0] - 1);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 1);
    fake.advance_for_tests(1);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 2);

    // The app closing mid-wake counts the same as a failure.
    let second = fake.w().started.last().unwrap().0.clone();
    fake.set(&second, Phase::Interrupted, "", 2);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(WAKE_BACKOFF_MS[1] - 1);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 2);
    fake.advance_for_tests(1);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 3);

    let third = fake.w().started.last().unwrap().0.clone();
    fake.set(&third, Phase::Failed, "", 2);
    missions.tick(WS).unwrap();
    assert!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().is_empty());
    assert_eq!(missions.store.delivered_by(WAKE_GAVE_UP).unwrap().len(), 1, "set aside, not deleted");
    fake.advance_for_tests(60 * 60_000);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 3);
}

#[test]
fn a_wake_that_gets_through_resets_the_count() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, first) = woken(&dir);
    fake.set(&first, Phase::Failed, "", 2);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(WAKE_BACKOFF_MS[0]);
    missions.tick(WS).unwrap();
    let second = fake.w().started.last().unwrap().0.clone();
    fake.finish(&second);
    missions.tick(WS).unwrap();

    // A new result, a failed wake: the first pause again, not the second.
    start(&missions, "call_2", 1);
    let agent_run = fake.w().started.last().unwrap().0.clone();
    fake.set(&agent_run, Phase::Finished, "Second result.", 5);
    missions.tick(WS).unwrap();
    let third = fake.w().started.last().unwrap().0.clone();
    assert!(fake.w().started.last().unwrap().1.prompt.contains("Second result."));
    fake.set(&third, Phase::Failed, "", 2);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(WAKE_BACKOFF_MS[0]);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().started.iter().filter(|(_, s)| s.prompt.contains("Second result.")).count(), 2);
}

#[test]
fn a_wake_the_owner_stopped_keeps_its_events_delivered() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, wake) = woken(&dir);
    fake.set(&wake, Phase::Cancelled, "", 2);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(60 * 60_000);
    missions.tick(WS).unwrap();
    assert!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().is_empty());
    assert_eq!(wakes_with_result(&fake), 1);
}

#[test]
fn a_wake_that_failed_while_the_owner_s_turn_took_over_is_still_put_back() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, wake) = woken(&dir);
    // The wake fails and the owner's turn starts before the next look.
    fake.set(&wake, Phase::Failed, "", 2);
    owner_turn(&missions, &fake, "run_owner");
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().len(), 1);
    fake.finish("run_owner");
    fake.advance_for_tests(WAKE_BACKOFF_MS[0]);
    missions.tick(WS).unwrap();
    assert_eq!(wakes_with_result(&fake), 2);
}

fn coordinator_wakes(fake: &Fake) -> usize {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).count()
}

/// Owner, 9 Nov 2026: a helper asked for an approval and the coordinator was
/// woken at once, a whole model turn only to say "open its conversation and
/// approve". The app already says that without AI.
/// n10 E1 (K8.2, Maintainer's table row E1-d, 15 Nov 2026): ten minutes became two.
#[test]
fn a_request_for_the_owner_wakes_the_coordinator_only_after_two_unanswered_minutes_and_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Waiting);
    assert!(missions.store.posts(WS).unwrap().iter().any(|p| p.3 == "agentWaiting"), "the app's own row is in the chat at once");
    assert!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().is_empty());
    assert_eq!(coordinator_wakes(&fake), 0, "no model turn to repeat what the app already shows");

    fake.advance(crate::watchdog::UNANSWERED_WAKE_MS - 1_000);
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake), 0);
    fake.advance(1_000);
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake), 1, "left unanswered for two minutes: the coordinator is told");
    let (wake, started) = fake.w().started.last().cloned().unwrap();
    assert!(started.prompt.contains("is waiting for the owner"), "{}", started.prompt);

    fake.finish(&wake);
    fake.advance(30 * 60_000);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake), 1, "once per request, however long it waits");
}

#[test]
fn a_request_the_owner_answers_in_time_never_wakes_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    fake.advance(5 * 60_000);
    // The owner approved in the agent's conversation: it works again.
    fake.set("run_1", Phase::Running, "", 9);
    missions.tick(WS).unwrap();
    fake.advance(20 * 60_000 - 1);
    fake.set("run_1", Phase::Running, "", 12);
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake), 0);
    fake.set("run_1", Phase::Finished, RESULT, 14);
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake), 1, "the result is what wakes it");
    assert!(fake.w().started.last().unwrap().1.prompt.contains(RESULT));
}

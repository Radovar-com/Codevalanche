//! n10 A2 step 2 (K9.1, K9.2): a failure is treated by its class, and the
//! Coordinator is told what really happened. Red until A2 lands.
use crate::engine::{FailureClass, Observation, Phase, Role};
use crate::engine_tests::{setup, start, Fake, WS};
use crate::model::AgentState;
use crate::Missions;

fn fail(fake: &Fake, run: &str, error: &str) {
    fake.w().runs.insert(run.into(), Observation { phase: Phase::Failed, answer: String::new(), error: Some(error.into()), seq: 2 });
}

/// One agent working on `run_1`, its Coordinator turn over.
fn one_agent(dir: &tempfile::TempDir) -> (Missions, Fake) {
    let (missions, fake) = setup(dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    (missions, fake)
}

fn agent_starts(fake: &Fake) -> usize {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Agent).count()
}

fn last_wake(fake: &Fake) -> String {
    fake.w().started.iter().rev().find(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.prompt.clone()).unwrap_or_default()
}

#[test]
fn n10_p06_a_refused_start_is_told_without_the_word_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().refuse_start = true;
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().refuse_start = false;
    missions.tick(WS).unwrap();
    fake.advance_for_tests(31_000);
    missions.tick(WS).unwrap();
    let wake = last_wake(&fake);
    assert!(wake.contains("could not start it"), "{wake}");
    assert!(!wake.to_lowercase().contains("restart"), "nothing was restarted: {wake}");
}

#[test]
fn n10_a2_02_a_safe_failure_is_never_restarted() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.w().classes.insert("native_account_credentials_stale".into(), FailureClass::Safe);
    let before = agent_starts(&fake);
    fail(&fake, "run_1", "native_account_credentials_stale: the account changed");
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().classified, vec!["native_account_credentials_stale".to_owned()], "asked by its code, not its detail");
    assert_eq!(agent_starts(&fake), before, "a safe failure is never restarted");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.restarts), (AgentState::Failed, 0));
    let wake = last_wake(&fake);
    assert!(wake.contains("native_account_credentials_stale"), "{wake}");
    assert!(!wake.to_lowercase().contains("restart"), "K9.2: no restart happened: {wake}");
}

#[test]
fn n10_a2_02_unknown_code_is_not_restarted_and_is_named_unclassified() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    let before = agent_starts(&fake);
    fail(&fake, "run_1", "never_seen_code");
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before, "an unclassified failure counts as safe");
    assert_eq!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Failed);
    let wake = last_wake(&fake);
    assert!(wake.contains("unclassified failure") && wake.contains("never_seen_code"), "{wake}");
    assert!(!wake.to_lowercase().contains("restart"), "{wake}");
}

#[test]
fn n10_a2_02_a_limit_pauses_instead_of_restarting() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.w().classes.insert("claude_cli_rate_limited".into(), FailureClass::Limit);
    let before = agent_starts(&fake);
    fail(&fake, "run_1", "claude_cli_rate_limited");
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before, "a limit is a pause, never a restart");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Waiting, Some("quota")));
}

/// Guard (green today): a transient failure keeps its one restart, and the
/// failure after it says the restart happened.
#[test]
fn n10_a2_02_a_transient_failure_keeps_its_one_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.w().classes.insert("provider_timeout".into(), FailureClass::Transient);
    let before = agent_starts(&fake);
    fail(&fake, "run_1", "provider_timeout");
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before + 1);
    fail(&fake, "run_2", "provider_timeout");
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before + 1, "only once");
    assert_eq!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Failed);
    assert!(last_wake(&fake).contains("restart"), "this time a restart did happen");
}

// ---- n10 A2 steps 3–5 (K9.3–K9.8, K7.10): red until A2 lands.

const MIN: i64 = 60_000;

fn posts_with(fake: &Fake, key: &str) -> usize {
    fake.w().posts.iter().filter(|(_, body)| body.contains(key)).count()
}

/// Stops of the agent's run. The Coordinator's wakes in these tests never
/// finish (the fake leaves them running), so the wake watch stops them; that
/// is A3's rule, not the agent's.
fn cancels(fake: &Fake) -> usize {
    fake.w().cancels.iter().filter(|run| run.as_str() == "run_1").count()
}

/// The run keeps writing events: one new journal event every `every` ms.
fn progress(missions: &Missions, fake: &Fake, run: &str, from_seq: u64, minutes: i64, every: i64) -> u64 {
    let mut seq = from_seq;
    let mut elapsed = 0;
    while elapsed < minutes * MIN {
        fake.advance_for_tests(every);
        elapsed += every;
        seq += 1;
        fake.set(run, Phase::Running, "", seq);
        missions.tick(WS).unwrap();
    }
    seq
}

/// K9.3: a transient failure after 11 minutes of work is not restarted;
/// the Coordinator decides.
#[test]
fn n10_a2_04_eleven_minutes_of_work_then_a_cut_is_not_restarted() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.w().classes.insert("provider_timeout".into(), FailureClass::Transient);
    fake.set("run_1", Phase::Running, "", 2);
    missions.tick(WS).unwrap();
    progress(&missions, &fake, "run_1", 2, 11, MIN);
    let before = agent_starts(&fake);
    fail(&fake, "run_1", "provider_timeout");
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before, "past 10 minutes of work nothing restarts by itself");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.restarts), (AgentState::Failed, 0));
    assert!(!last_wake(&fake).to_lowercase().contains("after one automatic restart"), "{}", last_wake(&fake));
}

/// K9.3, K7.10: an interrupted turn whose external action is `pending` or
/// `unknown` is never restarted; the agent waits for the owner's answer on
/// the action's card.
#[test]
fn n10_a2_05_an_open_external_action_waits_for_the_owner_not_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    missions
        .store
        .begin_external_action(crate::approvals::NewExternalAction {
            action_id: "act_1".into(),
            workspace_id: WS.into(),
            agent_id: agent.agent_id.clone(),
            run_id: "run_1".into(),
            approval_id: None,
            kind: "push".into(),
            target: "origin".into(),
            action: serde_json::json!({"url": "origin", "refs": ["main"]}),
        })
        .unwrap();
    let before = agent_starts(&fake);
    fake.w().runs.insert("run_1".into(), Observation { phase: Phase::Interrupted, answer: String::new(), error: None, seq: 2 });
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before, "an action that may have left is never repeated by a restart");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Waiting, Some("external_action")));
}

/// K9.5: a 70-minute step that keeps making progress is not restarted; the
/// Coordinator hears once that a step is long.
#[test]
fn n10_a2_06_a_70_minute_step_with_progress_is_announced_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.set("run_1", Phase::Running, "", 2);
    missions.tick(WS).unwrap();
    let before = agent_starts(&fake);
    let mut seq = 2;
    for minute in (5..=70).step_by(5) {
        fake.w().steps.insert("run_1".into(), minute * MIN);
        fake.advance_for_tests(5 * MIN);
        seq += 1;
        fake.set("run_1", Phase::Running, "", seq);
        missions.tick(WS).unwrap();
    }
    assert_eq!(agent_starts(&fake), before, "no restart");
    assert_eq!(cancels(&fake), 0, "nothing stopped: {:?}", fake.w().cancels);
    assert_eq!(posts_with(&fake, "agentLongStep"), 1, "one 'long step' inform");
}

/// K9.4, K9.6: 20 minutes without an event → the nudge; 20 more → "possibly
/// stuck" for the Coordinator. Nothing restarts or stops, ever.
#[test]
fn n10_a2_07_silence_gets_a_nudge_then_possibly_stuck_never_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.set("run_1", Phase::Running, "", 2);
    fake.w().steer_ok = true;
    missions.tick(WS).unwrap();
    let before = agent_starts(&fake);
    fake.advance_for_tests(19 * MIN);
    missions.tick(WS).unwrap();
    assert!(fake.w().steers.is_empty(), "no nudge before 20 minutes");
    fake.advance_for_tests(MIN);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().steers.len(), 1, "the nudge at 20 minutes");
    fake.advance_for_tests(19 * MIN);
    missions.tick(WS).unwrap();
    assert_eq!(posts_with(&fake, "agentPossiblyStuck"), 0);
    fake.advance_for_tests(MIN);
    missions.tick(WS).unwrap();
    assert_eq!(posts_with(&fake, "agentPossiblyStuck"), 1, "'possibly stuck' at 40 minutes");
    for _ in 0..12 {
        fake.advance_for_tests(10 * MIN);
        missions.tick(WS).unwrap();
    }
    assert_eq!(posts_with(&fake, "agentPossiblyStuck"), 1, "said once");
    assert_eq!(agent_starts(&fake), before, "no restart");
    assert_eq!(cancels(&fake), 0, "nothing stopped: {:?}", fake.w().cancels);
    assert_eq!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Working);
}

/// Maintainer, 15 Nov 2026 (A2 variant 3, replaces K9.7): no longest turn, no
/// card, no notice. A turn that works for 30 hours with progress is left
/// alone; the owner sees it and stops it himself.
#[test]
fn n10_a2_10_a_very_long_turn_gets_no_card_and_no_stop() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.set("run_1", Phase::Running, "", 2);
    missions.tick(WS).unwrap();
    let cards = missions.store.open_owner_cards(WS).unwrap().len();
    progress(&missions, &fake, "run_1", 2, 30 * 60, 10 * MIN);
    assert_eq!(missions.store.open_owner_cards(WS).unwrap().len(), cards, "no new card");
    assert_eq!(cancels(&fake), 0, "only the owner stops a turn");
    assert_eq!(posts_with(&fake, "agentPossiblyStuck"), 0);
    assert_eq!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Working);
}

/// M0 task 8 (A2's acceptance from the real run): a command dies silently
/// after 2.5 minutes. The Coordinator hears "possibly stuck"; nothing is
/// restarted or stopped.
#[test]
fn n10_a2_m0_task8_a_command_that_dies_silently_reaches_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.set("run_1", Phase::Running, "", 2);
    fake.w().steer_ok = true;
    missions.tick(WS).unwrap();
    let before = agent_starts(&fake);
    fake.w().steps.insert("run_1".into(), 2 * MIN + 30_000);
    fake.advance_for_tests(2 * MIN + 30_000);
    missions.tick(WS).unwrap();
    fake.w().steps.clear();
    for _ in 0..40 {
        fake.advance_for_tests(MIN);
        missions.tick(WS).unwrap();
    }
    assert_eq!(agent_starts(&fake), before, "no restart");
    assert_eq!(cancels(&fake), 0, "nothing stopped: {:?}", fake.w().cancels);
    assert_eq!(fake.w().steers.len(), 1, "one nudge");
    assert_eq!(posts_with(&fake, "agentPossiblyStuck"), 1, "the Coordinator hears it");
}

// ---- n10 A2: the edges of the rules above (green with A2).

fn limit_failure(dir: &tempfile::TempDir) -> (Missions, Fake) {
    let (missions, fake) = one_agent(dir);
    fake.w().classes.insert("claude_cli_rate_limited".into(), FailureClass::Limit);
    fail(&fake, "run_1", "claude_cli_rate_limited");
    missions.tick(WS).unwrap();
    (missions, fake)
}

/// K9.1: after the limit pause the turn starts again by itself, with a
/// prompt that asks the agent to check what it did; that is not its one
/// restart, so a later cut-off still gets it.
#[test]
fn n10_a2_limit_pause_resumes_after_30_minutes_and_is_not_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = limit_failure(&dir);
    let before = agent_starts(&fake);
    for _ in 0..29 {
        fake.advance_for_tests(MIN);
        missions.tick(WS).unwrap();
    }
    assert_eq!(agent_starts(&fake), before, "still paused at 29 minutes");
    fake.advance_for_tests(MIN);
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before + 1, "started again after the pause");
    let started = fake.w().started.iter().rev().find(|(_, s)| s.role == Role::Agent).unwrap().1.prompt.clone();
    assert!(started.contains("usage limit") && started.contains("check what you already did"), "{started}");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.restarts), (AgentState::Working, 0));
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before + 1, "once");
}

/// K9.1 with "continue after the limit" off: the agent is stopped and the
/// Coordinator is told, as for a run paused at its limit.
#[test]
fn n10_a2_limit_with_resume_off_stops_and_tells() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    missions.store.update_project(WS, |p| { p.settings.resume_after_limit = false; Ok(()) }).unwrap();
    fake.w().classes.insert("claude_cli_rate_limited".into(), FailureClass::Limit);
    let before = agent_starts(&fake);
    fail(&fake, "run_1", "claude_cli_rate_limited");
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before);
    assert_eq!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Cancelled);
    fake.set("run_coord_2", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    assert!(last_wake(&fake).contains("usage limit"), "{}", last_wake(&fake));
}

/// A nudge the turn refuses restarts nothing (K9.6): "possibly stuck"
/// follows the same way.
#[test]
fn n10_a2_a_refused_nudge_restarts_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.set("run_1", Phase::Running, "", 2);
    fake.w().steer_ok = false;
    missions.tick(WS).unwrap();
    let before = agent_starts(&fake);
    fake.advance_for_tests(20 * MIN);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().steers.len(), 1, "the nudge was tried");
    fake.advance_for_tests(20 * MIN);
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before, "no restart");
    assert_eq!(cancels(&fake), 0);
    assert_eq!(posts_with(&fake, "agentPossiblyStuck"), 1);
}

/// K9.9: time the PC slept does not make a turn too long to restart (K9.3).
#[test]
fn n10_a2_sleep_is_not_turn_length() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = one_agent(&dir);
    fake.w().steady = true;
    fake.w().classes.insert("provider_timeout".into(), FailureClass::Transient);
    fake.set("run_1", Phase::Running, "", 2);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(3 * 60 * MIN);
    fake.set("run_1", Phase::Running, "", 3);
    missions.tick(WS).unwrap();
    let before = agent_starts(&fake);
    fail(&fake, "run_1", "provider_timeout");
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before + 1, "a short awake turn keeps its one restart");
}

/// RV3 F3: the runtime ends a turn the owner stopped with
/// `claude_cli_turn_cancelled_or_timed_out`, sometimes as "failed". A turn
/// the owner stopped is never started again, whatever its end says.
#[test]
fn n10_a2_an_owner_stop_that_ends_failed_is_never_restarted() {
    for code in ["claude_cli_turn_cancelled_or_timed_out", "provider_timeout"] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = one_agent(&dir);
        fake.w().classes.insert("provider_timeout".into(), FailureClass::Transient);
        fake.w().slow_cancel = true;
        let agent = missions.store.agents(WS).unwrap().remove(0);
        let before = agent_starts(&fake);
        // The owner's Stop in the agent's own conversation.
        missions.stop_agent_turn(WS, &agent.conversation_id, "run_1").unwrap();
        fail(&fake, "run_1", &format!("{code}: stop requested"));
        missions.tick(WS).unwrap();
        missions.tick(WS).unwrap();
        assert_eq!(agent_starts(&fake), before, "{code}: the owner's Stop stands");
        assert_ne!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Working, "{code}");
    }
}

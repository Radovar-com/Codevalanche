//! n10 A2b (integrator, 15 Nov 2026, SOL-F sol_f_03): the time the app was
//! closed or the PC was off is not turn time. K9.3's "under 10 minutes" is
//! the time the turn really ran: from its start to the last time the app saw
//! it alive. A short turn cut by a reboot is resumed once, the next day too;
//! a turn that really worked longer still is not (NOT_AGAIN_LONG_TURN).

use std::sync::Arc;

use crate::engine::{FailureClass, Observation, Phase, Role};
use crate::engine_tests::{setup, start, Fake, WS};
use crate::model::AgentState;
use crate::store_tests::open;
use crate::Missions;

const MIN: i64 = 60_000;
const HOUR: i64 = 60 * MIN;

fn agent_starts(fake: &Fake) -> usize {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Agent).count()
}

fn last_wake(fake: &Fake) -> String {
    fake.w().started.iter().rev().find(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.prompt.clone()).unwrap_or_default()
}

/// One agent whose turn runs `minutes`, seen by the app every minute, with
/// new events (`progress`) or in one silent command.
fn ran(dir: &tempfile::TempDir, minutes: i64, progress: bool) -> (Missions, Fake) {
    let (missions, fake) = setup(dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Running, "", 2);
    missions.tick(WS).unwrap();
    let mut seq = 2;
    for _ in 0..minutes {
        fake.advance_for_tests(MIN);
        if progress {
            seq += 1;
        }
        fake.set("run_1", Phase::Running, "", seq);
        missions.tick(WS).unwrap();
    }
    (missions, fake)
}

/// The app closes (or the PC turns off) for `away` ms and opens again: a
/// new engine over the same database; the runtime lost the run.
fn reboot(dir: &tempfile::TempDir, fake: &Fake, away: i64) -> Missions {
    fake.advance_for_tests(away);
    fake.w().runs.insert("run_1".into(), Observation { phase: Phase::Interrupted, answer: String::new(), error: None, seq: 0 });
    Missions::new(open(dir), Arc::new(fake.clone()))
}

#[test]
fn n10_a2b_a_short_turn_cut_by_a_reboot_is_resumed_once_the_next_day() {
    let dir = tempfile::tempdir().unwrap();
    let (old, fake) = ran(&dir, 3, true);
    drop(old);
    let before = agent_starts(&fake);
    let missions = reboot(&dir, &fake, 8 * HOUR);
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before + 1, "3 minutes of work, then 8 hours closed: resumed once");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(agent.restarts, 1, "{agent:?}");
    assert_ne!(agent.state, AgentState::Failed);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    assert_eq!(agent_starts(&fake), before + 1, "and only once");
}

#[test]
fn n10_a2b_a_turn_that_really_worked_long_is_not_resumed_after_a_reboot() {
    let dir = tempfile::tempdir().unwrap();
    let (old, fake) = ran(&dir, 12, true);
    drop(old);
    let before = agent_starts(&fake);
    let missions = reboot(&dir, &fake, 8 * HOUR);
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before, "12 minutes of real work: the Coordinator decides");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.restarts), (AgentState::Failed, 0));
    assert!(last_wake(&fake).contains("over 10 minutes"), "{}", last_wake(&fake));
}

#[test]
fn n10_a2b_a_silent_command_the_app_watched_counts_as_turn_time() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = ran(&dir, 11, false);
    fake.w().classes.insert("provider_timeout".into(), FailureClass::Transient);
    let before = agent_starts(&fake);
    fake.w().runs.insert("run_1".into(), Observation { phase: Phase::Failed, answer: String::new(), error: Some("provider_timeout".into()), seq: 3 });
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before, "11 minutes in one command is 11 minutes of work");
    assert_eq!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Failed);
}

// RV3 F1 (A2b round 2): the sleep after the last stamp is not taken off twice.
/// 15 minutes of real work, then the PC sleeps 2 hours and the run fails at
/// the first poll after waking: a long turn, never restarted (K9.3).
#[test]
fn n10_a2b_a_long_turn_failing_right_after_a_sleep_is_not_restarted() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = ran(&dir, 15, true);
    fake.w().classes.insert("provider_timeout".into(), FailureClass::Transient);
    fake.w().steady = true;
    let before = agent_starts(&fake);
    fake.advance_for_tests(2 * HOUR);
    fake.w().runs.insert("run_1".into(), Observation { phase: Phase::Failed, answer: String::new(), error: Some("provider_timeout".into()), seq: 30 });
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts(&fake), before, "15 minutes of work before the sleep is a long turn");
}

/// SOL-G R10 (C-3, 15 Nov 2026): the watchdog does not take the PC's sleep
/// for the agent's silence. 9 minutes of silence, 2 hours asleep, then real
/// silence again: the nudge comes when the awake silence reaches the nudge
/// time (A2, K9.4: 20 minutes, Maintainer's A2-3), never because of the sleep.
#[test]
fn n10_a2b_r10_the_pcs_sleep_is_not_the_agents_silence() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().steady = true;
    fake.w().steer_ok = true;
    fake.set("run_1", Phase::Running, "", 3);
    missions.tick(WS).unwrap();
    let beat = |n: usize| for _ in 0..n {
        fake.advance_for_tests(2_000);
        missions.tick(WS).unwrap();
    };
    beat(270); // 9 minutes of silence
    fake.advance_for_tests(2 * HOUR);
    missions.tick(WS).unwrap();
    assert!(fake.w().steers.is_empty() && fake.w().cancels.iter().all(|r| r != "run_1"), "the sleep was taken as silence");
    assert_eq!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Working);
    beat(30); // 10 minutes of awake silence
    assert!(fake.w().steers.is_empty(), "no nudge before 20 awake minutes");
    beat(300); // 20 minutes and some
    assert_eq!(fake.w().steers.len(), 1, "the real silence after the sleep still reaches the nudge, once");
}

/// SOL-G R10 as written for T0 (nudge at 10 minutes): a project that saved
/// `nudgeAfterSeconds: 600` keeps it, and the sleep still is not silence.
#[test]
fn n10_a2b_r10_with_a_saved_10_minute_nudge() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.store.update_project(WS, |p| {
        p.settings.nudge_after_seconds = 600;
        Ok(())
    }).unwrap();
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().steady = true;
    fake.w().steer_ok = true;
    fake.set("run_1", Phase::Running, "", 3);
    missions.tick(WS).unwrap();
    let beat = |n: usize| for _ in 0..n {
        fake.advance_for_tests(2_000);
        missions.tick(WS).unwrap();
    };
    beat(270);
    fake.advance_for_tests(2 * HOUR);
    missions.tick(WS).unwrap();
    assert!(fake.w().steers.is_empty(), "the sleep was taken as silence");
    beat(30);
    assert_eq!(fake.w().steers.len(), 1, "10 awake minutes reach the saved nudge");
}

/// SOL-F sol_f_03 (PC 1855): the app starts the turn and closes before any
/// poll saw it alive, then the PC is off 8 hours. The start is the app's own
/// sight of the turn: the time after it, unwatched, is not turn time, so the
/// short turn is resumed once, as when a poll had stamped it.
#[test]
fn n10_a2b_a_turn_the_app_started_then_never_saw_is_resumed_once_after_a_reboot() {
    let dir = tempfile::tempdir().unwrap();
    let (old, fake) = setup(&dir);
    start(&old, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    drop(old);
    let before = agent_starts(&fake);
    let missions = reboot(&dir, &fake, 8 * HOUR);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(agent_starts(&fake), before + 1, "never seen after its start, then 8 hours off: resumed once ({agent:?}, {})", last_wake(&fake));
    assert_eq!(agent.restarts, 1);
    assert_ne!(agent.state, AgentState::Failed);
}

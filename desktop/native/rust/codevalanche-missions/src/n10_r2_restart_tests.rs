//! Round 2, after the app restarted on 1.1.69.7 (16 Nov 2026, 20:26-20:28Z).
//!
//! A. A Codex agent the owner had stopped 49 minutes earlier worked again
//!    right after the restart. Its stop had hung in "Canceling" (R2-F3,
//!    5b8558ac), and the owner had sent it a new message after the Stop.
//! B. The Coordinator got the "the owner wrote" announcement of an owner's
//!    direct message to an agent a second time after the restart.
//!
//! The app restarting is a new `Missions` over the same store and the same
//! runtime (`reopen`), as in `n10_sol_f01_tests`.

use std::sync::Arc;

use crate::engine_tests::{setup, start, Fake, WS};
use crate::store_tests::open;
use crate::*;

fn reopen(dir: &tempfile::TempDir, fake: &Fake) -> Missions {
    Missions::new(open(dir), Arc::new(fake.clone()))
}

fn only_agent(m: &Missions) -> Agent {
    let agents = m.store.agents(WS).unwrap();
    assert_eq!(agents.len(), 1);
    agents.into_iter().next().unwrap()
}

fn agent_starts_since(fake: &Fake, from: usize) -> Vec<(String, RunStart)> {
    fake.w().started[from..].iter().filter(|(_, s)| s.role == Role::Agent).cloned().collect()
}

/// An agent working on run_1, stopped by the Coordinator while its run does
/// not end on the stop (the Codex app-server that never answered its
/// interrupt): `cancelled`, reason `stopping`.
fn stopped_while_its_run_still_ends(dir: &tempfile::TempDir) -> (Missions, Fake, Agent) {
    let (m, fake) = setup(dir);
    start(&m, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Running, "", 3);
    m.tick(WS).unwrap();
    fake.w().slow_cancel = true;
    let agent = only_agent(&m);
    m.stop_agent(WS, &agent.agent_id, false).unwrap();
    m.tick(WS).unwrap();
    let stopped = only_agent(&m);
    assert_eq!((stopped.state, stopped.waiting_reason.as_deref()), (AgentState::Cancelled, Some(crate::engine::STOPPING)));
    (m, fake, stopped)
}

/// The rule (A): an agent the owner (or the Coordinator) stopped is never
/// started again by the app, before or after a restart, whatever its old
/// run reads at boot: still running (the boot settlement has not reached
/// it), stopped (`cancel_requested` with its worker gone, or settled
/// `cancelled`), cut off (`interrupted`) or failed. A cut-off run of an
/// agent that is not stopped is restarted once (K9.3); a stopped one never.
#[test]
fn n10_r2r_a1_a_stopped_agent_is_never_started_again_after_a_restart() {
    for boot in [Phase::Running, Phase::Cancelled, Phase::Interrupted, Phase::Failed] {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake, _) = stopped_while_its_run_still_ends(&dir);
        let from = fake.started_len();
        fake.advance_for_tests(49 * 60_000);
        m.tick(WS).unwrap();
        drop(m);
        // The app restarts. The stopped run reads `boot`; later the boot
        // settlement ends it (cancelled, its stop intent is journaled).
        fake.set("run_1", boot, "", 7);
        let m = reopen(&dir, &fake);
        for _ in 0..3 {
            m.tick(WS).unwrap();
            fake.advance_for_tests(60_000);
        }
        fake.set("run_1", Phase::Cancelled, "", 8);
        for _ in 0..3 {
            m.tick(WS).unwrap();
            fake.advance_for_tests(60_000);
        }
        assert!(agent_starts_since(&fake, from).is_empty(), "{boot:?}: a stopped agent was started again: {:?}", agent_starts_since(&fake, from));
        let agent = only_agent(&m);
        assert_eq!((agent.state, agent.restarts), (AgentState::Cancelled, 0), "{boot:?}");
        assert_eq!(agent.run_id.as_deref(), Some("run_1"), "{boot:?}: still the stopped run");
    }
}

/// The rule (A), with a message the owner sent after the Stop: that message
/// is a new turn, the only one, once the stopped run ended (before or after
/// the restart). It carries the new words only: the stopped turn's task is
/// never sent again and the turn is not a restart of the stopped one.
#[test]
fn n10_r2r_a2_a_message_sent_after_the_stop_is_the_only_turn_after_a_restart() {
    for boot in [Phase::Cancelled, Phase::Interrupted] {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake, agent) = stopped_while_its_run_still_ends(&dir);
        let from = fake.started_len();
        m.message_agent(WS, &agent.agent_id, "New ask after the stop: only list the files.", false).unwrap();
        m.tick(WS).unwrap();
        assert!(agent_starts_since(&fake, from).is_empty(), "{boot:?}: nothing starts while the stopped run still runs");
        fake.advance_for_tests(49 * 60_000);
        drop(m);
        fake.set("run_1", boot, "", 7);
        let m = reopen(&dir, &fake);
        for _ in 0..4 {
            m.tick(WS).unwrap();
            fake.advance_for_tests(60_000);
        }
        let started = agent_starts_since(&fake, from);
        assert_eq!(started.len(), 1, "{boot:?}: exactly one new turn: {started:?}");
        let (run, turn) = &started[0];
        assert!(turn.prompt.contains("New ask after the stop"), "{boot:?}: {}", turn.prompt);
        assert!(!turn.prompt.contains("Do part 0."), "{boot:?}: the stopped turn's task was sent again: {}", turn.prompt);
        let now = only_agent(&m);
        assert_eq!((now.state, now.restarts, now.run_id.as_deref()), (AgentState::Working, 0, Some(run.as_str())), "{boot:?}");
        let ledger = m.store.turn_of_run(run).unwrap().unwrap();
        assert_eq!(ledger.origin, crate::turns::TurnOrigin::Coordinator, "{boot:?}: a new turn, not a restart of the stopped one");
    }
}

// ------------------------------------------------ B. "the owner wrote", once

const OWNER_WORDS: &str = "Owner R2 direct words: also add the README badge.";

fn wakes_with_owner_words(fake: &Fake) -> usize {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator && s.prompt.contains(OWNER_WORDS)).count()
}

/// The owner wrote to an agent in its conversation; the Coordinator's wake
/// took the announcement and is live.
fn woken_by_the_owner_s_direct_message(dir: &tempfile::TempDir) -> (Missions, Fake, String) {
    let (m, fake) = setup(dir);
    start(&m, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Running, "", 3);
    m.tick(WS).unwrap();
    let agent = only_agent(&m);
    m.on_owner_message(WS, &agent.conversation_id, "owner-direct-run", OWNER_WORDS).unwrap();
    m.tick(WS).unwrap();
    assert_eq!(wakes_with_owner_words(&fake), 1, "the announcement woke the Coordinator");
    let wake = fake.w().started.last().unwrap().0.clone();
    fake.set(&wake, Phase::Running, "", 2);
    m.tick(WS).unwrap();
    (m, fake, wake)
}

fn owner_coordinator_turn(m: &Missions, fake: &Fake, run: &str) {
    m.on_coordinator_turn(CoordinatorTurn {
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

/// B, as seen live (R2-coord): the owner wrote in the Coordinator's chat
/// while the wake that carried "the owner wrote" was live; the engine
/// stopped the wake so the owner goes first, and the stop hung in
/// "Canceling" until the app restarted. After the restart the owner's turn
/// ran, then the announcement came in a new wake again.
///
/// The rule: an announcement of the owner's direct message is delivered to
/// the Coordinator once. A wake that took it into the Coordinator's
/// conversation (its turn was live: stopped for the owner's message or for
/// silence, or cut by the app closing) does not send it again, across
/// restarts; the CLI keeps that turn's prompt, as the native CLI does.
#[test]
fn n10_r2r_b1_the_owner_wrote_announcement_of_a_wake_stopped_for_the_owner_is_not_sent_again_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, wake) = woken_by_the_owner_s_direct_message(&dir);
    fake.w().slow_cancel = true;
    fake.w().owner_queued = true;
    m.tick(WS).unwrap();
    assert_eq!(fake.w().cancels.last(), Some(&wake), "the wake is stopped for the owner's message");
    fake.advance_for_tests(10 * 60_000);
    m.tick(WS).unwrap();
    drop(m);
    // The app restarts: the stopped wake ended at boot, then the owner's turn runs.
    fake.set(&wake, Phase::Cancelled, "", 3);
    let m = reopen(&dir, &fake);
    m.tick(WS).unwrap();
    owner_coordinator_turn(&m, &fake, "run_owner_after_restart");
    fake.w().owner_queued = false;
    m.tick(WS).unwrap();
    fake.finish("run_owner_after_restart");
    for _ in 0..6 {
        m.tick(WS).unwrap();
        fake.advance_for_tests(5 * 60_000);
    }
    assert_eq!(wakes_with_owner_words(&fake), 1, "the announcement was delivered again: {:?}", fake.prompts());
}

/// B, the same rule when the app closes while the wake that carried the
/// announcement is live: the runtime marks it interrupted at boot. It is
/// not sent again after the pause a failed wake waits.
#[test]
fn n10_r2r_b2_the_owner_wrote_announcement_of_a_wake_cut_by_the_app_closing_is_not_sent_again() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, wake) = woken_by_the_owner_s_direct_message(&dir);
    drop(m);
    fake.set(&wake, Phase::Interrupted, "", 3);
    let m = reopen(&dir, &fake);
    for _ in 0..6 {
        m.tick(WS).unwrap();
        fake.advance_for_tests(5 * 60_000);
    }
    assert_eq!(wakes_with_owner_words(&fake), 1, "the announcement was delivered again: {:?}", fake.prompts());
}

/// What does come back: a wake that failed (its run never took its turn as
/// far as the app can tell) sends its events again, the announcement too,
/// so nothing the owner wrote is lost (A3.1, unchanged).
#[test]
fn n10_r2r_b3_a_failed_wake_still_sends_the_announcement_again() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, wake) = woken_by_the_owner_s_direct_message(&dir);
    fake.set(&wake, Phase::Failed, "", 3);
    for _ in 0..3 {
        m.tick(WS).unwrap();
        fake.advance_for_tests(5 * 60_000);
    }
    assert_eq!(wakes_with_owner_words(&fake), 2, "a failed wake's announcement comes back once: {:?}", fake.prompts());
}

/// R4 (1.1.69.8, D2b): an agent stopped from its own window (its run ends
/// cancelled, the Missions engine did not stop it) is not left under
/// "Working · The Coordinator is checking it", and is never resumed after a
/// restart.
#[test]
fn n10_r4_04_an_agent_stopped_in_its_turn_is_not_shown_as_being_checked() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "call_1", 1);
    m.tick(WS).unwrap();
    fake.set("run_1", Phase::Cancelled, "", 5);
    m.tick(WS).unwrap();
    let agent = only_agent(&m);
    assert_eq!(agent.state, AgentState::Idle);
    let project = m.store.project(WS).unwrap().unwrap();
    assert_eq!(crate::views::owner_status(&project, &agent).0, "can_close", "{:?}", agent.waiting_reason);
    assert!(!m.may_resume_after_restart(WS, &agent.conversation_id).unwrap());
}

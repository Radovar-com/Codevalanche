//! SOL-F-01 (Z9): the app stops after the runtime admitted an agent's run and
//! before the engine wrote it down. On the next start of the app the agent
//! finds that run: one admission, one turn, nothing lost or sent twice.
//! The Windows process proof is `tests/n10_sol_f.rs` (sol_f_01).

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;

use crate::engine_tests::{setup, start, Fake, WS};
use crate::store_tests::open;
use crate::*;

/// The app stops inside `f` (the fake panics after the admission).
fn stops(f: impl FnOnce()) {
    assert!(catch_unwind(AssertUnwindSafe(f)).is_err(), "the app was meant to stop here");
}

/// The app opened again on the same files and the same runtime.
fn reopen(dir: &tempfile::TempDir, fake: &Fake) -> Missions {
    Missions::new(open(dir), Arc::new(fake.clone()))
}

fn agent_starts(fake: &Fake) -> Vec<(String, RunStart)> {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Agent).cloned().collect()
}

fn only_agent(m: &Missions) -> Agent {
    let agents = m.store.agents(WS).unwrap();
    assert_eq!(agents.len(), 1);
    agents.into_iter().next().unwrap()
}

#[test]
fn n10_sol_f01_01_the_admitted_first_run_becomes_the_agents_run_once() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().stop_after_agent_admission = true;
    stops(|| {
        start(&m, "c1", 1);
        m.tick(WS).unwrap();
    });
    drop(m);
    let lost = agent_starts(&fake);
    assert_eq!(lost.len(), 1, "the runtime admitted one run before the app stopped");
    let m = reopen(&dir, &fake);
    let before = only_agent(&m);
    assert_eq!((before.state, before.run_id.as_deref()), (AgentState::Starting, None));
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    let agent = only_agent(&m);
    assert_eq!(agent.run_id.as_deref(), Some(lost[0].0.as_str()));
    assert_eq!(agent.state, AgentState::Working);
    assert_eq!(agent_starts(&fake).len(), 1, "no second admission");
    assert_eq!(m.store.agent_turns(WS, &agent.agent_id).unwrap().len(), 1);
}

#[test]
fn n10_sol_f01_02_a_follow_up_keeps_its_message_and_a_later_one_waits_for_the_next_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    m.tick(WS).unwrap();
    let first = only_agent(&m).run_id.unwrap();
    fake.finish(&first);
    m.tick(WS).unwrap();
    let agent = only_agent(&m);
    fake.w().stop_after_agent_admission = true;
    stops(|| {
        m.message_agent(WS, &agent.agent_id, "First message: șț 日本語", false).unwrap();
        for _ in 0..3 {
            m.tick(WS).unwrap();
        }
    });
    drop(m);
    let starts = agent_starts(&fake);
    assert_eq!(starts.len(), 2, "the follow-up was admitted before the app stopped");
    let follow_up = starts[1].0.clone();
    assert!(starts[1].1.prompt.contains("First message: șț 日本語"));
    let m = reopen(&dir, &fake);
    let pending = m.store.pending_inbox(WS, &agent.agent_id).unwrap();
    assert_eq!(pending.len(), 1, "the stop came before the message was marked delivered");
    let taken = pending[0].id;
    // A message that arrives after the stop is not in the admitted run.
    m.message_agent(WS, &agent.agent_id, "Second message", false).unwrap();
    let later = *m.store.pending_inbox(WS, &agent.agent_id).unwrap().iter().map(|i| i.id).collect::<Vec<_>>().last().unwrap();
    assert_ne!(later, taken);
    m.tick(WS).unwrap();
    let now = only_agent(&m);
    assert_eq!(now.run_id.as_deref(), Some(follow_up.as_str()));
    assert_eq!(now.state, AgentState::Working);
    assert_eq!(agent_starts(&fake).len(), 2, "no second admission");
    let delivered: Vec<i64> = m.store.delivered_by(&follow_up).unwrap().iter().map(|i| i.id).collect();
    assert_eq!(delivered, vec![taken], "the admitted run delivered exactly its own message");
    let pending: Vec<i64> = m.store.pending_inbox(WS, &agent.agent_id).unwrap().iter().map(|i| i.id).collect();
    assert_eq!(pending, vec![later], "the later message is kept for the next turn");
    assert_eq!(m.store.agent_turns(WS, &agent.agent_id).unwrap().len(), 2);
}

/// The lost start was of an agent that had waited for another. It started, so
/// it waits no more: a later message reaches it even if the other one is
/// opened again, and what changes in the other one is still told.
#[test]
fn n10_sol_f01_02b_an_agent_found_running_no_longer_waits_for_others() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().git = false;
    fake.set("run_coord_1", Phase::Running, "", 1);
    let call = |m: &Missions, id: &str, tool: &str, args: serde_json::Value| {
        let answer = tools::call(m, WS, id, tool, &crate::engine_tests::args(args));
        assert_eq!(answer["ok"], true, "{answer}");
        answer
    };
    call(&m, "ab", "missions_start_agents", json!({"agents": [
        {"title": "A", "instructions": "Build the API."},
        {"title": "B", "instructions": "Build the page.", "after": ["A"]},
    ]}));
    m.tick(WS).unwrap();
    let find = |m: &Missions, title: &str| m.store.agents(WS).unwrap().into_iter().find(|a| a.title == title).unwrap();
    let a = find(&m, "A");
    fake.finish(a.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    fake.w().stop_after_agent_admission = true;
    stops(|| {
        call(&m, "ok", "missions_verify_agent", json!({"agent": a.agent_id, "outcome": "passed", "note": "Read it.", "covers": "its task", "check": {"kind": "read"}}));
        for _ in 0..3 {
            m.tick(WS).unwrap();
        }
    });
    drop(m);
    let m = reopen(&dir, &fake);
    let b = find(&m, "B");
    assert_eq!((b.state, b.run_id.as_deref()), (AgentState::Starting, None), "the app stopped while B started");
    m.tick(WS).unwrap();
    assert_eq!(find(&m, "B").state, AgentState::Working);
    let on = m.store.dependencies(WS, &b.agent_id).unwrap();
    assert!(on.iter().all(|d| d.started_at_ms.is_some()), "B started: {on:?}");
}

#[test]
fn n10_sol_f01_03_a_start_never_admitted_goes_back_to_the_queue_and_starts_once() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().stop_before_agent_admission = true;
    stops(|| {
        start(&m, "c1", 1);
        m.tick(WS).unwrap();
    });
    drop(m);
    assert!(agent_starts(&fake).is_empty(), "the app stopped before the runtime was asked");
    let m = reopen(&dir, &fake);
    let stopped = only_agent(&m);
    assert_eq!((stopped.state, stopped.run_id.as_deref()), (AgentState::Starting, None));
    let before = agent_starts(&fake).len();
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    let agent = only_agent(&m);
    assert_eq!(agent.state, AgentState::Working);
    assert_eq!(agent_starts(&fake).len(), before + 1, "one start, no more");
    assert_eq!(m.store.agent_turns(WS, &agent.agent_id).unwrap().len(), 1);
}

#[test]
fn n10_sol_f01_04_a_runtime_that_cannot_be_asked_now_starts_nothing_until_it_answers() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().stop_after_agent_admission = true;
    stops(|| {
        start(&m, "c1", 1);
        m.tick(WS).unwrap();
    });
    drop(m);
    let m = reopen(&dir, &fake);
    fake.w().agent_lookup_fails = true;
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    let waiting = only_agent(&m);
    assert_eq!((waiting.state, waiting.run_id.as_deref()), (AgentState::Starting, None));
    assert_eq!(agent_starts(&fake).len(), 1, "nothing is started while the admission is unknown");
    fake.w().agent_lookup_fails = false;
    m.tick(WS).unwrap();
    let agent = only_agent(&m);
    assert_eq!(agent.run_id.as_deref(), Some(agent_starts(&fake)[0].0.as_str()));
    assert_eq!(agent_starts(&fake).len(), 1);
}

#[test]
fn n10_sol_f01_05_a_start_after_a_limit_pause_is_found_by_its_own_key() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().classes.insert("claude_cli_rate_limited".into(), crate::engine::FailureClass::Limit);
    let first = only_agent(&m).run_id.unwrap();
    fake.w().runs.insert(
        first.clone(),
        Observation { phase: Phase::Failed, answer: String::new(), error: Some("claude_cli_rate_limited".into()), seq: 2 },
    );
    m.tick(WS).unwrap();
    let paused = only_agent(&m);
    assert_eq!((paused.state, paused.waiting_reason.as_deref()), (AgentState::Waiting, Some("quota")));
    fake.advance_for_tests(24 * 60 * 60 * 1000);
    fake.w().stop_after_agent_admission = true;
    stops(|| {
        m.tick(WS).unwrap();
    });
    drop(m);
    let starts = agent_starts(&fake);
    assert_eq!(starts.len(), 2, "the resume was admitted before the app stopped");
    assert!(starts[1].1.key.starts_with("missions-resume:"), "{}", starts[1].1.key);
    let m = reopen(&dir, &fake);
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    let agent = only_agent(&m);
    assert_eq!(agent.run_id.as_deref(), Some(starts[1].0.as_str()));
    assert_eq!(agent.state, AgentState::Working);
    assert_eq!(agent.restarts, 0, "a start after a limit pause is not a restart");
    assert_eq!(agent_starts(&fake).len(), 2, "no second admission");
}

/// n10-G2b on SOL-F-01: an agent with a zone finds its admitted run too. The
/// saved request (and its hash) carries the zone, so the lookup asks with the
/// same zone the start had: no second admission.
#[test]
fn n10_sol_f01_g2b_an_agent_with_a_zone_finds_its_admitted_run() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().stop_after_agent_admission = true;
    stops(|| {
        let agents = serde_json::json!([{"title": "Docs", "instructions": "Write the docs.", "zone": ["docs"]}]);
        crate::tools::call(&m, WS, "c1", "missions_start_agents", &crate::engine_tests::args(serde_json::json!({"agents": agents})));
        m.tick(WS).unwrap();
    });
    drop(m);
    let lost = agent_starts(&fake);
    assert_eq!(lost.len(), 1);
    assert_eq!(lost[0].1.zone, vec!["docs".to_owned()], "the lost start had the zone");
    let m = reopen(&dir, &fake);
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    let agent = only_agent(&m);
    assert_eq!(agent.run_id.as_deref(), Some(lost[0].0.as_str()));
    assert_eq!(agent_starts(&fake).len(), 1, "no second admission");
}

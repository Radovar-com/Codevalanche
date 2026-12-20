//! n10 A1 0003: the reviewers' rejections of 0002 (RV2 M1/M4, RV1 A1-R1,
//! A1-R2, A1-R3), on the real engine and store with the fake runtime.
use super::*;
use crate::turns::{TurnEnd as LedgerEnd, TurnOrigin};

fn fixture() -> (Missions, Fake, Agent, tempfile::TempDir) {
    let root = std::env::var_os("FN3_TEST_ROOT").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    std::fs::create_dir_all(&root).unwrap();
    let dir = tempfile::Builder::new().prefix("n10-a1-0003-").tempdir_in(root).unwrap();
    let (missions, fake) = setup(&dir);
    let agent = missions
        .store
        .insert_agents(vec![NewAgent {
            agent_id: "a1-0003-agent".into(),
            workspace_id: WS.into(),
            conversation_id: "a1-0003-conversation".into(),
            title: "Synthetic A1 0003".into(),
            instructions: "A generic synthetic task".into(),
            state: AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap()
        .remove(0);
    (missions, fake, agent, dir)
}

/// The engine's own turn on `run`, ended: the agent's current run, idle.
fn engine_turn(m: &Missions, a: &Agent, run: &str, answer: &str) -> u64 {
    let turn = m.on_agent_turn_started(WS, &a.conversation_id, run, TurnOrigin::Coordinator, None).unwrap();
    let id = a.agent_id.clone();
    let current = run.to_owned();
    m.store
        .update_agent(&id, None, move |agent| {
            agent.run_id = Some(current);
            agent.state = AgentState::Idle;
            Ok(())
        })
        .unwrap();
    m.on_agent_turn_finished(WS, &a.conversation_id, run, LedgerEnd::Finished, answer, None, None, None, json!({})).unwrap();
    turn.turn_no
}

fn pass(m: &Missions, a: &Agent, turn: u64) {
    m.verify_agent_turn(WS, &a.agent_id, turn, "passed", Some("Synthetic check"), Some(1)).unwrap();
    let d = m.agent_dimensions(WS, &a.agent_id).unwrap();
    assert_eq!((d.verification.as_str(), d.phase.as_str()), ("passed", "verified"), "precondition: passed");
}

/// RV2 M1: an open turn that is not the agent's current run and that the
/// runtime no longer knows left the agent `unknown` (never verifiable) for
/// good. The first poll after the app starts closes it as interrupted, says
/// so in its facts, and the agent can be verified again.
#[test]
fn n10_a1_m1_forgotten_open_turn_is_closed_at_startup_and_the_agent_can_pass() {
    let (m, f, a, _dir) = fixture();
    m.on_agent_turn_started(WS, &a.conversation_id, "forgotten-run", TurnOrigin::Coordinator, None).unwrap();
    let current = engine_turn(&m, &a, "current-run", "the current result");
    f.set("current-run", Phase::Finished, "the current result", 2);
    assert!(f.observe("forgotten-run").is_none(), "precondition: the runtime does not know the old run");
    assert_eq!(m.agent_dimensions(WS, &a.agent_id).unwrap().execution, "unknown");
    let refused = m.verify_agent_turn(WS, &a.agent_id, current, "passed", Some("Too early"), Some(1)).unwrap_err();
    assert_eq!(refused.code, "verification_turn_not_ended");
    m.tick(WS).unwrap();
    let turns = m.store.agent_turns(WS, &a.agent_id).unwrap();
    let forgotten = turns.iter().find(|t| t.run_id == "forgotten-run").unwrap();
    assert_eq!(forgotten.end, Some(LedgerEnd::Interrupted));
    assert_eq!(forgotten.facts["closed_at_reconciliation"], true);
    assert_eq!(forgotten.facts["runtime_knew_run"], false);
    assert_eq!(m.agent_dimensions(WS, &a.agent_id).unwrap().execution, "ended");
    pass(&m, &a, current);
}

/// RV2 M4: a direct turn that ended while the app was closed (its journal
/// still there) gets the runtime's end at the first poll; a turn still
/// running stays open; the reconciliation runs once per start.
#[test]
fn n10_a1_m4_direct_turn_ended_while_closed_takes_the_runtimes_end() {
    let (m, f, a, _dir) = fixture();
    m.on_agent_turn_started(WS, &a.conversation_id, "direct-run", TurnOrigin::Unknown, None).unwrap();
    assert_eq!(m.store.agent(&a.agent_id).unwrap().unwrap().run_id.as_deref(), Some("direct-run"));
    f.set("direct-run", Phase::Failed, "partial words", 3);
    m.tick(WS).unwrap();
    let turn = m.store.turn_of_run("direct-run").unwrap().unwrap();
    assert_eq!(turn.end, Some(LedgerEnd::Failed));
    assert_eq!(turn.answer.as_deref(), Some("partial words"));
    assert_eq!(turn.facts["closed_at_reconciliation"], true);
    assert_eq!(turn.facts["runtime_knew_run"], true);

    let (m, f, a, _dir) = fixture();
    m.on_agent_turn_started(WS, &a.conversation_id, "still-running", TurnOrigin::Unknown, None).unwrap();
    f.set("still-running", Phase::Running, "", 1);
    m.tick(WS).unwrap();
    assert!(m.store.turn_of_run("still-running").unwrap().unwrap().ended_at_ms.is_none(), "a running turn stays open");
    f.set("still-running", Phase::Finished, "done", 2);
    m.tick(WS).unwrap();
    assert!(m.store.turn_of_run("still-running").unwrap().unwrap().ended_at_ms.is_none(), "only the first poll reconciles");
}

/// RV1 A1-R2 (K4.2, K2): after a pass, the owner writes to the agent
/// directly and that turn ends: the requirement moves on and the tools no
/// longer read "passed"/"verified".
#[test]
fn n10_a1_r2_owner_turn_after_a_pass_bumps_and_makes_the_check_stale() {
    let (m, _f, a, _dir) = fixture();
    let first = engine_turn(&m, &a, "first-run", "first result");
    pass(&m, &a, first);
    let owner = m.on_agent_turn_started(WS, &a.conversation_id, "owner-run", TurnOrigin::Owner, None).unwrap();
    m.on_agent_turn_finished(WS, &a.conversation_id, "owner-run", LedgerEnd::Finished, "owner's change", None, None, None, json!({}))
        .unwrap();
    let agent = m.store.agent(&a.agent_id).unwrap().unwrap();
    assert_eq!(agent.requirement_rev, 2, "the owner's message is a new requirement");
    assert_eq!(owner.requirement_rev, 2, "the owner's turn answers it");
    let d = m.agent_dimensions(WS, &a.agent_id).unwrap();
    assert_eq!(d.verification, "stale");
    assert_ne!(d.phase, "verified");
    // Redelivered start of the same owner run: no second bump.
    m.on_agent_turn_started(WS, &a.conversation_id, "owner-run", TurnOrigin::Owner, None).unwrap();
    assert_eq!(m.store.agent(&a.agent_id).unwrap().unwrap().requirement_rev, 2);
}

/// RV1 A1-R2 (K6.9): a harness turn after a pass carries no message (no
/// bump). n10-NATIV B1-A1-revert: at its end the pass is stale when the
/// files changed, here unknown (no checkout), in the ledger too.
#[test]
fn n10_a1_r2_harness_turn_after_a_pass_makes_the_check_stale_without_a_bump() {
    let (m, _f, a, _dir) = fixture();
    let first = engine_turn(&m, &a, "first-run", "first result");
    pass(&m, &a, first);
    m.on_agent_turn_started(WS, &a.conversation_id, "harness-run", TurnOrigin::Harness, None).unwrap();
    assert_eq!(m.store.agent(&a.agent_id).unwrap().unwrap().requirement_rev, 1);
    assert_eq!(m.agent_dimensions(WS, &a.agent_id).unwrap().verification, "passed", "the start voids nothing");
    m.on_agent_turn_finished(WS, &a.conversation_id, "harness-run", LedgerEnd::Finished, "more work", None, None, None, json!({})).unwrap();
    let checks = m.store.agent_checks(WS, &a.agent_id).unwrap();
    assert!(checks.last().unwrap().stale_at_ms.is_some(), "the ledger's pass is stale in the same write");
    assert_eq!(m.agent_dimensions(WS, &a.agent_id).unwrap().verification, "stale");
}

/// RV1 A1-R3: an older build wrote a newer pass in the JSON over ours while a
/// merge was ready. The first poll imports it before any merge is retried.
/// n10-NATIV B1-A1-revert (Maintainer): it is imported as the pass it is, so the
/// merge is not dropped (it was "check changed" under K6.10).
#[test]
fn n10_a1_r3_first_poll_reconciles_legacy_checks_before_retrying_merges() {
    let (m, f, a, dir) = fixture();
    let first = engine_turn(&m, &a, "first-run", "first result");
    pass(&m, &a, first);
    let id = a.agent_id.clone();
    m.store
        .update_project(WS, move |p| {
            let at = p.settings.agent_checks[&id]["atMs"].as_i64().unwrap_or(0);
            p.settings.agent_checks.insert(id.clone(), json!({"outcome": "passed", "atMs": at + 10, "note": "older build"}));
            p.settings.agent_merges.insert(id, json!({"state": "ready"}));
            Ok(())
        })
        .unwrap();
    // The app starts again: a new engine on the same store, its first poll.
    let restarted = Missions::new(m.store.clone(), Arc::new(f.clone()));
    drop(m);
    restarted.tick(WS).unwrap();
    let project = restarted.store.project(WS).unwrap().unwrap();
    let merge = &project.settings.agent_merges[&a.agent_id];
    let newest = restarted.store.agent_checks(WS, &a.agent_id).unwrap().last().cloned().unwrap();
    assert_eq!((newest.outcome.as_str(), newest.note.as_deref()), ("passed", Some("older build")), "imported before the retry");
    assert_eq!(merge["state"], "ready", "a pass from an older build drops nothing: {merge}");
    assert_ne!(merge["reason"], "check_changed");
    drop(dir);
}

/// RV1 A1-R1 (K3.3): the turn's end writes what the runtime reported of the
/// session's tasks: a harness that cannot say writes
/// `background_observable: false`; one that reports writes the count.
#[test]
fn n10_a1_r1_turn_end_writes_background_observable() {
    let (m, f, a, _dir) = fixture();
    engine_turn(&m, &a, "silent-harness", "result");
    let turn = m.store.turn_of_run("silent-harness").unwrap().unwrap();
    assert_eq!(turn.facts["background_observable"], false);
    assert!(turn.facts.get("active_tasks").is_none());
    f.w().active_tasks = Some(2);
    engine_turn(&m, &a, "reporting-harness", "result");
    let turn = m.store.turn_of_run("reporting-harness").unwrap().unwrap();
    assert_eq!(turn.facts["background_observable"], true);
    assert_eq!(turn.facts["active_tasks"], 2);
    assert_eq!(m.agent_dimensions(WS, &a.agent_id).unwrap().execution, "background");
}

/// RV2 M5 + M6 (and RV1 N1): a run the runtime could not be read for at the
/// first poll is not "gone": its turn stays open and the project is not
/// marked reconciled, so the next poll runs the step again; once the runtime
/// answers that the run does not exist, the turn is closed.
#[test]
fn n10_a1_m5_m6_an_unreadable_run_keeps_its_turn_open_and_the_step_runs_again() {
    let (m, f, a, _dir) = fixture();
    m.on_agent_turn_started(WS, &a.conversation_id, "unreadable-run", TurnOrigin::Coordinator, None).unwrap();
    engine_turn(&m, &a, "current-run", "the current result");
    f.set("current-run", Phase::Finished, "the current result", 2);
    f.w().unreadable.push("unreadable-run".into());
    m.tick(WS).unwrap();
    let turn = m.store.turn_of_run("unreadable-run").unwrap().unwrap();
    assert!(turn.ended_at_ms.is_none(), "a failed read never closes a turn for good");
    f.w().unreadable.clear();
    m.tick(WS).unwrap();
    let turn = m.store.turn_of_run("unreadable-run").unwrap().unwrap();
    assert_eq!(turn.end, Some(LedgerEnd::Interrupted), "the next poll ran the step again");
    assert_eq!(turn.facts["runtime_knew_run"], false);
    // n10 A1 0005 (RV2 N-a): once through, the step does not run again: a
    // turn left open after it is not closed by the next poll.
    m.on_agent_turn_started(WS, &a.conversation_id, "after-the-step", TurnOrigin::Coordinator, None).unwrap();
    m.tick(WS).unwrap();
    assert!(m.store.turn_of_run("after-the-step").unwrap().unwrap().ended_at_ms.is_none(), "the step ran once more");
}

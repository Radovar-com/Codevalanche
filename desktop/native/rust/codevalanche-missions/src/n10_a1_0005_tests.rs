//! n10 A1 0005: Sol #34 (R34-01, R34-02, R34-03, R34-05) and RV1 N2, on the
//! real engine and store with the fake runtime.
use super::*;
use crate::turns::{TurnEnd as LedgerEnd, TurnOrigin};

fn fixture() -> (Missions, Fake, Agent, tempfile::TempDir) {
    let root = std::env::var_os("FN3_TEST_ROOT").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    std::fs::create_dir_all(&root).unwrap();
    let dir = tempfile::Builder::new().prefix("n10-a1-0005-").tempdir_in(root).unwrap();
    let (missions, fake) = setup(&dir);
    let agent = missions
        .store
        .insert_agents(vec![NewAgent {
            agent_id: "a1-0005-agent".into(),
            workspace_id: WS.into(),
            conversation_id: "a1-0005-conversation".into(),
            title: "Synthetic A1 0005".into(),
            instructions: "A generic synthetic task".into(),
            state: AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap()
        .remove(0);
    (missions, fake, agent, dir)
}

/// A turn of `origin` on `run`, made the agent's current run (idle), ended
/// as `end` when given.
fn turn_on(m: &Missions, a: &Agent, run: &str, origin: TurnOrigin, end: Option<LedgerEnd>, answer: &str) -> u64 {
    let turn = m.on_agent_turn_started(WS, &a.conversation_id, run, origin, None).unwrap();
    let (id, current) = (a.agent_id.clone(), run.to_owned());
    m.store
        .update_agent(&id, None, move |agent| {
            agent.run_id = Some(current);
            agent.state = AgentState::Idle;
            Ok(())
        })
        .unwrap();
    if let Some(end) = end {
        m.on_agent_turn_finished(WS, &a.conversation_id, run, end, answer, None, None, None, json!({})).unwrap();
    }
    turn.turn_no
}

fn owner_notes(f: &Fake) -> usize {
    f.w().posts.iter().filter(|(_, body)| body.contains("ownerWrote")).count()
}

/// R34-01: a pass is written on the turn it names. A turn N that was
/// stopped or failed never passes because a later turn M finished.
#[test]
fn n10_a1_0005_r34_01_a_stopped_or_failed_turn_never_passes_on_a_later_finished_one() {
    for end in [LedgerEnd::Stopped, LedgerEnd::Failed, LedgerEnd::Interrupted] {
        let (m, f, a, _dir) = fixture();
        let n = turn_on(&m, &a, "turn-n", TurnOrigin::Coordinator, Some(end), "partial");
        let later = turn_on(&m, &a, "turn-m", TurnOrigin::Coordinator, Some(LedgerEnd::Finished), "the full result");
        f.set("turn-m", Phase::Finished, "the full result", 2);
        let refused = m.verify_agent_turn(WS, &a.agent_id, n, "passed", Some("Synthetic check"), Some(1)).unwrap_err();
        assert_eq!(refused.code, "verification_turn_not_ended", "{end:?}: {refused:?}");
        assert!(m.store.agent_checks(WS, &a.agent_id).unwrap().is_empty(), "{end:?}: no check row");
        // The turn that did finish still passes.
        m.verify_agent_turn(WS, &a.agent_id, later, "passed", Some("Synthetic check"), Some(1)).unwrap();
        assert_eq!(m.agent_dimensions(WS, &a.agent_id).unwrap().verification, "passed", "{end:?}");
    }
}

/// R34-02 (K1.4): a run the ledger does not know is never restarted or
/// given up on by the engine: no proof the engine started it.
#[test]
fn n10_a1_0005_r34_02_a_run_the_ledger_does_not_know_is_never_restarted() {
    for phase in [Phase::Failed, Phase::Interrupted] {
        let (m, f, a, _dir) = fixture();
        let id = a.agent_id.clone();
        m.store
            .update_agent(&id, None, |agent| {
                agent.run_id = Some("unrecorded-run".into());
                agent.state = AgentState::Working;
                Ok(())
            })
            .unwrap();
        f.set("unrecorded-run", phase, "", 3);
        let started = f.started_len();
        m.tick(WS).unwrap();
        assert!(f.w().started.iter().skip(started).all(|(_, s)| s.role == Role::Coordinator), "{phase:?}: no run of the agent is started again");
        let now = m.store.agent(&id).unwrap().unwrap();
        assert_eq!((now.state, now.restarts), (AgentState::Failed, 0), "{phase:?}: observed and written, not retried");
    }
}

/// R34-03 (regression, fixed by 0003): while a later turn of the agent is
/// still working, an earlier finished turn does not pass, whoever started
/// the later one (the owner, or an unmarked turn).
#[test]
fn n10_a1_0005_r34_03_no_pass_while_a_later_turn_still_works() {
    for (origin, unmarked) in [(TurnOrigin::Owner, false), (TurnOrigin::Unknown, true)] {
        let (m, f, a, _dir) = fixture();
        let n = turn_on(&m, &a, "turn-n", TurnOrigin::Coordinator, Some(LedgerEnd::Finished), "a result");
        f.set("turn-n", Phase::Finished, "a result", 2);
        if unmarked {
            m.on_direct_agent_turn(WS, &a.conversation_id, "later-run").unwrap();
        } else {
            m.on_agent_turn_started(WS, &a.conversation_id, "later-run", origin, None).unwrap();
        }
        f.set("later-run", Phase::Running, "", 1);
        let refused = m.verify_agent_turn(WS, &a.agent_id, n, "passed", Some("Synthetic check"), Some(1));
        assert!(refused.is_err(), "{origin:?}: passed while the later turn works");
        assert!(m.store.agent_checks(WS, &a.agent_id).unwrap().is_empty(), "{origin:?}");
    }
}

/// R34-05: the cards read the same projection as the tools. A pass a later
/// requirement made stale, or a pass imported from an older build, is not
/// "verified" on any card, and the card says what the tools say.
#[test]
fn n10_a1_0005_r34_05_cards_show_the_projection_the_tools_read() {
    // Stale: the owner wrote to the agent after the pass.
    let (m, f, a, _dir) = fixture();
    let n = turn_on(&m, &a, "turn-n", TurnOrigin::Coordinator, Some(LedgerEnd::Finished), "a result");
    f.set("turn-n", Phase::Finished, "a result", 2);
    m.verify_agent_turn(WS, &a.agent_id, n, "passed", Some("Synthetic check"), Some(1)).unwrap();
    turn_on(&m, &a, "owner-run", TurnOrigin::Owner, Some(LedgerEnd::Finished), "owner turn");
    f.set("owner-run", Phase::Finished, "owner turn", 3);
    let tools = m.agent_dimensions(WS, &a.agent_id).unwrap().verification;
    assert_eq!(tools, "stale");
    // The owner's turn already took the summary off (`invalidate_passed_check`):
    // no card shows a check, and none says verified.
    assert_cards(&m, &a, None);

    // The summary says passed, the newest row says the check failed since (n10-NATIV: a legacy pass now reads as passed).
    let (m, f, a, _dir) = fixture();
    turn_on(&m, &a, "turn-n", TurnOrigin::Coordinator, Some(LedgerEnd::Finished), "a result");
    f.set("turn-n", Phase::Finished, "a result", 2);
    let id = a.agent_id.clone();
    m.store
        .update_project_with(WS, move |p, conn, now| {
            conn.execute(
                "INSERT INTO missions_checks (workspace_id, agent_id, requirement_rev, outcome, note, round, at_ms, created_at_ms) \
                 VALUES (?1, ?2, 1, 'failed', 'checked again', 1, ?3, ?3)",
                rusqlite::params![WS, id, now],
            )?;
            p.settings.agent_checks.insert(id, json!({"outcome": "passed", "note": "older build", "round": 1}));
            Ok(())
        })
        .unwrap();
    assert_eq!(m.agent_dimensions(WS, &a.agent_id).unwrap().verification, "failed");
    assert_cards(&m, &a, Some("failed"));
}

fn assert_cards(m: &Missions, a: &Agent, outcome: Option<&str>) {
    let project = m.store.project(WS).unwrap().unwrap();
    let agents = m.store.agents(WS).unwrap();
    let agent = agents.iter().find(|x| x.agent_id == a.agent_id).unwrap();
    let status = crate::views::owner_status_json(&project, agent);
    assert_eq!(status["check"], json!(outcome), "{status}");
    assert_eq!(status["group"], "to_check", "not closable on this check: {status}");
    let overview = crate::views::overview(&project, &agents, false);
    fn tasks_of<'a>(v: &'a Value, id: &str, out: &mut Vec<&'a Value>) {
        match v {
            Value::Object(m) => {
                if m.get("assignmentId").and_then(Value::as_str) == Some(id) {
                    out.push(v);
                }
                m.values().for_each(|x| tasks_of(x, id, out));
            }
            Value::Array(items) => items.iter().for_each(|x| tasks_of(x, id, out)),
            _ => {}
        }
    }
    let mut tasks = vec![];
    tasks_of(&overview, &a.agent_id, &mut tasks);
    assert!(!tasks.is_empty(), "{overview}");
    assert!(tasks.iter().all(|t| t["state"] != "verified"), "no card says verified: {tasks:?}");
    let task = overview.to_string();
    if let Some(outcome) = outcome {
        assert!(task.contains(&format!("\"outcome\":\"{outcome}\"")), "{task}");
    }
    let summary = crate::views::summary(&project, &agents, false);
    assert_eq!(summary["counts"]["verified"].as_u64().unwrap_or(0), 0, "{summary}");
}

/// RV1 N2: an owner's turn that ended while the app was closed: the first
/// poll closes it, then (after the engine's lock) the Coordinator is told
/// once that the owner wrote, and its answer becomes the agent's last one
/// when it is the current run. The second poll adds nothing. The poll
/// returning at all shows the note's path does not wait on the lock.
#[test]
fn n10_a1_0005_n2_an_owner_turn_ended_while_closed_is_told_once_after_the_lock() {
    let (m, f, a, _dir) = fixture();
    turn_on(&m, &a, "owner-run", TurnOrigin::Owner, None, "");
    f.set("owner-run", Phase::Finished, "what the owner got", 2);
    let before = owner_notes(&f);
    m.tick(WS).unwrap();
    let turn = m.store.turn_of_run("owner-run").unwrap().unwrap();
    assert_eq!(turn.end, Some(LedgerEnd::Finished));
    assert_eq!(owner_notes(&f), before + 1, "one note");
    assert_eq!(m.store.agent(&a.agent_id).unwrap().unwrap().last_answer.as_deref(), Some("what the owner got"));
    f.advance_for_tests(1_000);
    m.tick(WS).unwrap();
    assert_eq!(owner_notes(&f), before + 1, "the second poll adds nothing");
}

/// RV1 N2: a closed turn that is not the agent's current run tells the
/// owner's note (an owner's turn) but never replaces the last answer.
#[test]
fn n10_a1_0005_n2_an_old_run_never_replaces_the_last_answer() {
    let (m, f, a, _dir) = fixture();
    m.on_agent_turn_started(WS, &a.conversation_id, "old-owner-run", TurnOrigin::Owner, None).unwrap();
    turn_on(&m, &a, "current-run", TurnOrigin::Coordinator, Some(LedgerEnd::Finished), "the current answer");
    f.set("current-run", Phase::Finished, "the current answer", 2);
    f.set("old-owner-run", Phase::Finished, "an old answer", 2);
    let before = owner_notes(&f);
    m.tick(WS).unwrap();
    assert_eq!(owner_notes(&f), before + 1);
    assert_eq!(m.store.agent(&a.agent_id).unwrap().unwrap().last_answer.as_deref(), Some("the current answer"));
}

/// RV1 P1 (on A1 0005): a project a write returns carries the same
/// verification projection as a read, so a card drawn from it never shows
/// the JSON summary's "passed" for a pass the tools read as failed or stale.
#[test]
fn rv1_p1_a_project_returned_by_a_write_shows_the_tools_verification() {
    let (m, f, a, _dir) = fixture();
    turn_on(&m, &a, "turn-n", TurnOrigin::Coordinator, Some(LedgerEnd::Finished), "a result");
    f.set("turn-n", Phase::Finished, "a result", 2);
    let id = a.agent_id.clone();
    let written = m
        .store
        .update_project_with(WS, move |p, conn, now| {
            conn.execute(
                "INSERT INTO missions_checks (workspace_id, agent_id, requirement_rev, outcome, note, round, at_ms, created_at_ms) \
                 VALUES (?1, ?2, 1, 'failed', 'checked again', 1, ?3, ?3)",
                rusqlite::params![WS, id, now],
            )?;
            p.settings.agent_checks.insert(id, json!({"outcome": "passed", "note": "older build", "round": 1}));
            Ok(())
        })
        .unwrap();
    let read = m.store.project(WS).unwrap().unwrap().settings.check_verification;
    assert_eq!(read.get(&a.agent_id).map(String::as_str), Some("failed"));
    assert_eq!(written.settings.check_verification, read, "update_project_with");
    // A write that changes nothing else, and one that changes only the view.
    let unchanged = m.store.update_project(WS, |_| Ok(())).unwrap();
    assert_eq!(unchanged.settings.check_verification, read, "update_project");
    let changed = m.store.update_project(WS, |p| { p.settings.watch_only_own = !p.settings.watch_only_own; Ok(()) }).unwrap();
    assert_eq!(changed.settings.check_verification, read, "update_project with a change");
    let advanced = m.store.advance_coordinator_view(WS).unwrap();
    assert_eq!(advanced.settings.check_verification, read, "advance_coordinator_view");
    // What an engine write returns, the way the app's routes use it.
    let watched = m.set_watch(WS, Some(true), &[], &[]).unwrap();
    assert_eq!(watched.settings.check_verification, read, "set_watch");
    let card = crate::views::owner_status_json(&watched, &m.store.agents(WS).unwrap().into_iter().find(|x| x.agent_id == a.agent_id).unwrap());
    assert_eq!(card["check"], json!("failed"), "{card}");
    // F3-V3: settings that cannot be read keep the per-agent facts read from
    // the text, and the read still shows the tools' verification.
    let id = a.agent_id.clone();
    m.store
        .transaction(move |conn, _| {
            let text = json!({"agentChecks": {id: {"outcome": "passed", "note": "older build", "round": 1}}, "nudgeAfterSeconds": "not a number"}).to_string();
            conn.execute("UPDATE missions_projects SET settings = ?2 WHERE workspace_id = ?1", rusqlite::params![WS, text])?;
            Ok(())
        })
        .unwrap();
    let locked = m.store.project(WS).unwrap().unwrap();
    assert!(locked.settings.unreadable, "the test made the settings unreadable");
    assert_eq!(locked.settings.check_verification, read, "an unreadable project");
    // RV2b N1: the owner's confirmed reset returns the projection too.
    let reset = m.store.reset_unreadable_then_update(WS, |_| Ok(())).unwrap();
    assert!(!reset.settings.unreadable);
    assert_eq!(reset.settings.check_verification, read, "reset_unreadable_then_update");
}

/// RV2 N1 (A1 0006): the owner's note for a turn the first poll closed is
/// never lost. A note that could not be written (the chat refused it) comes
/// on a later poll, once; the poll itself goes on.
#[test]
fn n10_a1_0006_n1_a_note_that_failed_after_the_first_poll_close_comes_later_once() {
    let (m, f, a, _dir) = fixture();
    turn_on(&m, &a, "owner-run", TurnOrigin::Owner, None, "");
    f.set("owner-run", Phase::Finished, "what the owner got", 2);
    let before = owner_notes(&f);
    f.w().refuse_post = true;
    let _ = m.tick(WS);
    assert_eq!(m.store.turn_of_run("owner-run").unwrap().unwrap().end, Some(LedgerEnd::Finished), "the turn was closed");
    assert_eq!(owner_notes(&f), before, "no note while the chat refuses");
    // RV2 N1a: the failing follow-up is said in the log, once, not every poll.
    let logged = |m: &Missions| m.follow_ups_logged.lock().unwrap().contains("owner-run");
    assert!(logged(&m), "the failure was said in the log");
    f.advance_for_tests(1_000);
    let _ = m.tick(WS);
    assert_eq!(m.follow_ups_logged.lock().unwrap().len(), 1);
    let line = crate::engine::follow_up_failed("owner-run", &MissionsError::conflict("test_post_refused", "x"));
    assert!(line.starts_with("missions_turn_follow_up_failed run=owner-run code=test_post_refused"), "{line}");
    f.w().refuse_post = false;
    f.advance_for_tests(1_000);
    m.tick(WS).unwrap();
    assert_eq!(owner_notes(&f), before + 1, "the note that failed came on the next poll (RV2 N1)");
    assert!(!logged(&m), "said again if it fails again after going through once");
    f.advance_for_tests(1_000);
    m.tick(WS).unwrap();
    assert_eq!(owner_notes(&f), before + 1, "once");
}

/// RV2 N1: the app stopped right after the first poll closed the turn,
/// before its note. The next poll writes it.
#[test]
fn n10_a1_0006_n1_a_note_lost_to_an_app_exit_after_the_close_comes_on_the_next_poll() {
    let (m, f, a, _dir) = fixture();
    turn_on(&m, &a, "owner-run", TurnOrigin::Owner, None, "");
    f.set("owner-run", Phase::Finished, "what the owner got", 2);
    let before = owner_notes(&f);
    {
        let _guard = m.serial(WS);
        let (closed, _) = m.reconcile_open_turns(WS).unwrap();
        assert_eq!(closed.len(), 1, "closed, and the app stops here");
    }
    m.tick(WS).unwrap();
    assert_eq!(owner_notes(&f), before + 1, "the note came after the restart (RV2 N1)");
    f.advance_for_tests(1_000);
    m.tick(WS).unwrap();
    assert_eq!(owner_notes(&f), before + 1, "once");
}

/// 1.1.69.4 (RENOTARE row 66): after a restart, "the owner wrote" notes of
/// owner turns from two days ago came back. The first poll closes such a turn
/// in silence; one from just before the app closed is still told (above).
#[test]
fn n11694_r66_an_owner_turn_from_days_ago_closed_after_a_restart_is_not_told_again() {
    let (m, f, a, _dir) = fixture();
    turn_on(&m, &a, "owner-run-old", TurnOrigin::Owner, None, "");
    f.set("owner-run-old", Phase::Finished, "what the owner got two days ago", 2);
    f.advance_for_tests(2 * 24 * 60 * 60_000);
    let before = owner_notes(&f);
    m.tick(WS).unwrap();
    let turn = m.store.turn_of_run("owner-run-old").unwrap().unwrap();
    assert_eq!(turn.end, Some(LedgerEnd::Finished), "the turn is closed");
    assert_eq!(owner_notes(&f), before, "no old note comes back");
}

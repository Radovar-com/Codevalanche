//! n10 I1 (MANDAT-FINAL v2.1, fișa I1): a task can wait for others. An
//! agent started with `after` stays queued until each agent it names passed
//! its check (`passed`, not `passed_legacy`, not `stale`) and its work is
//! delivered (or there is nothing to deliver). Its own copy of the project is
//! made when it starts, so it holds what they delivered. It keeps what each
//! one was when it started; a later change is told to the Coordinator, and
//! the agent is never stopped for it (Maintainer's native rule, 15 Nov 2026: the
//! app stops no agent by itself).
//!
//! The tests go through the Coordinator's tools and the stored rows only, so
//! they also run (red) on the code from before I1.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{args, setup, Fake, WS};
use crate::{tools, AgentState, Missions, Phase, COORDINATOR};

fn start(missions: &Missions, call: &str, agents: Value) -> Value {
    tools::call(missions, WS, call, "missions_start_agents", &args(json!({ "agents": agents })))
}

fn id_of(answer: &Value, title: &str) -> String {
    answer["agents"].as_array().unwrap_or(&vec![]).iter().find(|a| a["title"] == title)
        .and_then(|a| a["id"].as_str()).unwrap_or_else(|| panic!("no agent {title} in {answer}")).to_owned()
}

fn agent(missions: &Missions, id: &str) -> crate::Agent {
    missions.store.agent(id).unwrap().unwrap()
}

/// The coordinator is busy, so what the app tells it waits in its inbox.
fn busy_coordinator(fake: &Fake) {
    fake.set("run_coord_1", Phase::Running, "", 1);
}

/// A's turn ends and the coordinator checks it.
fn finish_and_pass(missions: &Missions, fake: &Fake, id: &str) {
    let run = agent(missions, id).run_id.expect("A runs");
    fake.finish(&run);
    missions.tick(WS).unwrap();
    let answer = tools::call(missions, WS, &format!("verify-{id}"), "missions_verify_agent",
        // n10 D1 (K6): a passed check names what it covers and its evidence.
        &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.",
            "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(answer["ok"], true, "{answer}");
}

fn set_merge(missions: &Missions, id: &str, merge: Value) {
    let id = id.to_owned();
    missions.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(id.clone(), merge.clone());
        Ok(())
    }).unwrap();
}

/// What the app told the coordinator and has not delivered yet, as text.
fn told(missions: &Missions) -> Vec<(String, String)> {
    missions.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter().map(|i| (i.kind, i.body)).collect()
}

fn row(missions: &Missions, id: &str) -> Value {
    let list = tools::call(missions, WS, "list", "missions_list_agents", &args(json!({})));
    list["agents"].as_array().unwrap().iter().find(|a| a["id"] == id).cloned().unwrap_or(Value::Null)
}

/// A, then B after A (named by its title in the same call).
fn a_then_b(missions: &Missions) -> (String, String) {
    let answer = start(missions, "call_ab", json!([
        {"title": "A", "instructions": "Build the API."},
        {"title": "B", "instructions": "Build the page on the API.", "after": ["A"]},
    ]));
    assert_eq!(answer["ok"], true, "{answer}");
    (id_of(&answer, "A"), id_of(&answer, "B"))
}

#[test]
fn n10_i1_01_b_starts_after_a_verified_and_delivered() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    assert_eq!(agent(&missions, &b).state, AgentState::Queued, "B waits for A");
    assert!(agent(&missions, &b).run_id.is_none());
    finish_and_pass(&missions, &fake, &a);
    set_merge(&missions, &a, json!({"state": "delivered", "commit": "c0ffee"}));
    missions.tick(WS).unwrap();
    let b = agent(&missions, &b);
    assert_eq!(b.state, AgentState::Working, "B starts once A passed and is delivered");
    assert!(b.run_id.is_some());
    assert_eq!(b.waiting_reason, None);
}

#[test]
fn n10_i1_02_b_waits_while_a_unverified() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    let run = agent(&missions, &a).run_id.unwrap();
    fake.finish(&run);
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &a).state, AgentState::Idle, "A ended, unverified");
    let b_row = agent(&missions, &b);
    assert_eq!((b_row.state, b_row.waiting_reason.as_deref()), (AgentState::Queued, Some("waiting_dependency")));
    assert_eq!(row(&missions, &b)["queueReason"], "waiting_dependency");
}

#[test]
fn n10_i1_03_b_waits_for_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    finish_and_pass(&missions, &fake, &a);
    for state in ["ready", "waiting"] {
        set_merge(&missions, &a, json!({"state": state, "reason": "base_moved"}));
        missions.tick(WS).unwrap();
        let b_row = agent(&missions, &b);
        assert_eq!((b_row.state, b_row.waiting_reason.as_deref()), (AgentState::Queued, Some("waiting_delivery")), "A's delivery {state}");
    }
}

/// The fake's checkouts are real here: `git worktree add` from the
/// repository's current tip, as the shell makes them.
fn real_repo(dir: &Path) -> PathBuf {
    let main = dir.join("shop");
    std::fs::create_dir_all(&main).unwrap();
    let git = |args: &[&str]| crate::engine_tests::n10_s1_tests::git(&main, args);
    git(&["init", "-q", "-b", "main"]);
    git(&["config", "user.name", "Owner"]);
    git(&["config", "user.email", "owner@example.com"]);
    std::fs::write(main.join("README.md"), "# shop\n").unwrap();
    git(&["add", "-A"]);
    git(&["commit", "-q", "-m", "start"]);
    main
}

#[test]
fn n10_i1_04_b_worktree_contains_a_commit() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let main = real_repo(dir.path());
    fake.w().real_repo = Some(main.clone());
    busy_coordinator(&fake);
    let answer = start(&missions, "call_ab", json!([
        {"title": "A", "instructions": "Build the API."},
        {"title": "B", "instructions": "Build the page on the API.", "after": ["A"], "isolation": "worktree"},
    ]));
    let (a, b) = (id_of(&answer, "A"), id_of(&answer, "B"));
    assert!(agent(&missions, &b).worktree_path.is_none(), "I1.3: B's copy is made when it starts, not before");
    finish_and_pass(&missions, &fake, &a);
    // A's work reaches the base branch as its delivery (commit C).
    std::fs::write(main.join("api.rs"), "fn api() {}\n").unwrap();
    crate::engine_tests::n10_s1_tests::git(&main, &["add", "-A"]);
    crate::engine_tests::n10_s1_tests::git(&main, &["commit", "-q", "-m", "A: the API"]);
    let c = crate::engine_tests::n10_s1_tests::head(&main);
    set_merge(&missions, &a, json!({"state": "delivered", "commit": c}));
    missions.tick(WS).unwrap();
    let b = agent(&missions, &b);
    assert_eq!(b.state, AgentState::Working);
    let path = PathBuf::from(b.worktree_path.expect("B got its own copy when it started"));
    let ancestor = std::process::Command::new("git").current_dir(&path).args(["merge-base", "--is-ancestor", &c, "HEAD"]).status().unwrap();
    assert!(ancestor.success(), "C is in B's base");
}

#[test]
fn n10_i1_05_cycle_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let before = missions.store.agents(WS).unwrap().len();
    let answer = start(&missions, "call_cycle", json!([
        {"title": "A", "instructions": "One.", "after": ["B"]},
        {"title": "B", "instructions": "Two.", "after": ["C"]},
        {"title": "C", "instructions": "Three.", "after": ["A"]},
    ]));
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(answer["code"], "dependency_cycle", "{answer}");
    let error = answer["error"].as_str().unwrap();
    assert!(error.contains("A → B → C → A"), "the chain is named: {error}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), before, "nothing was started");
    // An agent after itself is a cycle too.
    let own = start(&missions, "call_self", json!([{"title": "A", "instructions": "One.", "after": ["A"]}]));
    assert_eq!(own["code"], "dependency_cycle", "{own}");
}

#[test]
fn n10_i1_06_failed_dependency_blocks_and_decides() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    // A fails (its run fails, the one restart fails too).
    for _ in 0..2 {
        let run = agent(&missions, &a).run_id.unwrap();
        fake.set(&run, Phase::Failed, "", 9);
        missions.tick(WS).unwrap();
    }
    assert_eq!(agent(&missions, &a).state, AgentState::Failed);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let b_row = agent(&missions, &b);
    assert_eq!((b_row.state, b_row.waiting_reason.as_deref()), (AgentState::Queued, Some("dependency_failed")));
    let about_b: Vec<_> = told(&missions).into_iter().filter(|(kind, body)| kind == &b && body.contains("\"A\"")).collect();
    assert_eq!(about_b.len(), 1, "one decide, said once: {:?}", told(&missions));
    // A reopened and passed later: B starts by itself.
    tools::call(&missions, WS, "reopen", "missions_reopen_agent", &args(json!({"agent": a, "note": "Try again."})));
    missions.tick(WS).unwrap();
    finish_and_pass(&missions, &fake, &a);
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &b).state, AgentState::Working, "B starts once A reaches passed and delivered");
}

#[test]
fn n10_i1_07_stale_dependency_after_start_decides() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    finish_and_pass(&missions, &fake, &a);
    set_merge(&missions, &a, json!({"state": "delivered", "commit": "c0ffee"}));
    missions.tick(WS).unwrap();
    let b_run = agent(&missions, &b).run_id.expect("B started");
    // A's merge is undone after B started.
    set_merge(&missions, &a, json!({"state": "undone", "commit": "c0ffee"}));
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let about_b: Vec<_> = told(&missions).into_iter().filter(|(kind, body)| kind == &b && body.contains("no longer valid")).collect();
    assert_eq!(about_b.len(), 1, "one decide: {:?}", told(&missions));
    let b_row = agent(&missions, &b);
    assert_eq!(b_row.state, AgentState::Working, "B keeps working");
    assert_eq!(b_row.run_id.as_deref(), Some(b_run.as_str()));
    assert!(!fake.w().cancels.contains(&b_run), "B's run was never cancelled");
}

#[test]
fn n10_i1_08_b_records_dependency_versions() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    finish_and_pass(&missions, &fake, &a);
    set_merge(&missions, &a, json!({"state": "delivered", "commit": "c0ffee"}));
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &b).state, AgentState::Working);
    let after = row(&missions, &b)["after"].clone();
    let first = &after[0];
    assert_eq!(first["id"], a.as_str(), "{after}");
    assert_eq!(first["title"], "A");
    assert_eq!(first["turnNo"], 1, "{after}");
    assert_eq!(first["requirementRev"], 1, "{after}");
    assert_eq!(first["candidateCommit"], "c0ffee", "{after}");
}

#[test]
fn n10_i1_09_legacy_pass_releases_like_a_pass() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    let run = agent(&missions, &a).run_id.unwrap();
    fake.finish(&run);
    missions.tick(WS).unwrap();
    // n10-NATIV B1-A1-revert (Maintainer, 15 Nov 2026): an update makes nothing
    // old, so a pass stored by an earlier build is the pass it was and
    // releases B like any pass.
    let id = a.clone();
    missions.store.transaction(move |conn, now| {
        conn.execute(
            "INSERT INTO missions_checks (workspace_id, agent_id, turn_no, requirement_rev, outcome, note, at_ms, created_at_ms)
             VALUES (?1, ?2, 1, 1, 'passed_legacy', 'old build', ?3, ?3)",
            rusqlite::params![WS, id, now],
        )?;
        Ok(())
    }).unwrap();
    let id = a.clone();
    missions.store.update_project(WS, move |p| {
        p.settings.agent_checks.insert(id.clone(), json!({"outcome": "passed", "note": "old build"}));
        Ok(())
    }).unwrap();
    missions.tick(WS).unwrap();
    let b_row = agent(&missions, &b);
    assert_ne!(b_row.state, AgentState::Queued, "B started: {:?} {:?}", b_row.state, b_row.waiting_reason);
    assert!(b_row.run_id.is_some(), "B has its own run");
}

#[test]
fn n10_i1_10_dependency_in_other_project_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    missions.on_coordinator_turn(crate::CoordinatorTurn {
        workspace_id: "ws2".into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord2".into(),
        run_id: "run_coord_2".into(),
        model_id: None,
        words: "Another project.".into(),
        by_missions: false,
    }).unwrap();
    let other = tools::call(&missions, "ws2", "call_other", "missions_start_agents",
        &args(json!({"agents": [{"title": "Elsewhere", "instructions": "x"}]})));
    let elsewhere = id_of(&other, "Elsewhere");
    let before = missions.store.agents(WS).unwrap().len();
    let answer = start(&missions, "call_b", json!([{"title": "B", "instructions": "y", "after": [elsewhere]}]));
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), before, "nothing was started");
    // More than 10 is refused too.
    let many: Vec<Value> = (0..11).map(|i| json!(format!("x{i}"))).collect();
    let answer = start(&missions, "call_many", json!([{"title": "B", "instructions": "y", "after": many}]));
    assert_eq!(answer["ok"], false, "{answer}");
}

#[test]
fn n10_i1_11_no_delivery_dependency_releases() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = false;
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    finish_and_pass(&missions, &fake, &a);
    missions.tick(WS).unwrap();
    assert_eq!(missions.agent_dimensions(WS, &a).unwrap().delivery, "none");
    assert_eq!(agent(&missions, &b).state, AgentState::Working, "nothing to deliver: B starts on the pass");
}

/// A reads or plans in its own copy and changes no file: there is nothing to
/// deliver, so whoever waits for it starts on its pass.
#[test]
fn n10_i1_11b_own_copy_without_changes_releases() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().real_repo = Some(real_repo(dir.path()));
    busy_coordinator(&fake);
    let answer = start(&missions, "call_ab", json!([
        {"title": "A", "instructions": "Read the API and plan the page.", "isolation": "worktree"},
        {"title": "B", "instructions": "Build the page from A's plan.", "after": ["A"]},
    ]));
    let (a, b) = (id_of(&answer, "A"), id_of(&answer, "B"));
    assert!(agent(&missions, &a).worktree_path.is_some(), "A has its own copy");
    finish_and_pass(&missions, &fake, &a);
    for _ in 0..3 {
        fake.advance_for_tests(crate::merge::RETRY_MS);
        missions.tick(WS).unwrap();
    }
    let merge = missions.project_of(WS).unwrap().settings.agent_merges.get(&a).cloned();
    let b = agent(&missions, &b);
    assert_eq!((b.state, b.waiting_reason.as_deref()), (AgentState::Working, None), "A's delivery: {merge:?}");
}

/// The owner declined or undid A's merge: B can never get A's work by
/// itself, so the Coordinator is told once instead of B waiting in silence.
/// The owner merges it after all: B starts.
#[test]
fn n10_i1_11c_declined_or_undone_delivery_is_told_once() {
    for (state, words) in [("declined", "chose not to merge"), ("undone", "undid the merge")] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        busy_coordinator(&fake);
        let (a, b) = a_then_b(&missions);
        finish_and_pass(&missions, &fake, &a);
        set_merge(&missions, &a, json!({"state": state, "branch": "projects/a", "target": "main"}));
        for _ in 0..3 {
            missions.tick(WS).unwrap();
        }
        let waiting = agent(&missions, &b);
        assert_eq!((waiting.state, waiting.waiting_reason.as_deref()), (AgentState::Queued, Some("dependency_failed")), "{state}");
        let said = told(&missions).into_iter().filter(|(_, body)| body.contains(words)).count();
        assert_eq!(said, 1, "{state}: told once: {:?}", told(&missions));
        set_merge(&missions, &a, json!({"state": "delivered", "commit": "c0ffee"}));
        missions.tick(WS).unwrap();
        assert_eq!(agent(&missions, &b).state, AgentState::Working, "{state}: merged after all");
    }
}

/// A delivery that was dropped (its check changed) is not "nothing to deliver".
#[test]
fn n10_i1_11d_dropped_delivery_still_waits() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().real_repo = Some(real_repo(dir.path()));
    busy_coordinator(&fake);
    let answer = start(&missions, "call_ab", json!([
        {"title": "A", "instructions": "Build the API.", "isolation": "worktree"},
        {"title": "B", "instructions": "Build the page.", "after": ["A"]},
    ]));
    let (a, b) = (id_of(&answer, "A"), id_of(&answer, "B"));
    finish_and_pass(&missions, &fake, &a);
    set_merge(&missions, &a, json!({"state": "none", "reason": "check_changed", "branch": "projects/a", "target": "main"}));
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &b).waiting_reason.as_deref(), Some("waiting_delivery"));
}

// A pre-upgrade check can have a real receipt for A but an unconfirmed claim for B.
// Reopen the store with the original pass intact, as it would be on upgrade.
#[test]
fn incomplete_receipt_does_not_release_a_dependency_after_restart() {
    check_reopened_dependency(false, false);
}

#[test]
fn incomplete_receipt_warns_once_without_stopping_a_running_dependency() {
    check_reopened_dependency(true, false);
}

#[test]
fn a_receipt_without_its_bound_turn_cannot_release_a_dependency() {
    check_reopened_dependency(false, true);
}

fn check_reopened_dependency(started: bool, wrong_run: bool) {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(folder.path().display().to_string());
    fake.w().git = false;
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    let run = agent(&missions, &a).run_id.unwrap();
    std::fs::write(folder.path().join("a.txt"), "A").unwrap();
    fake.w().written.insert(run.clone(), vec!["a.txt".into()]);
    finish_and_pass(&missions, &fake, &a);
    if started { missions.tick(WS).unwrap(); }
    let prior = agent(&missions, &b).run_id;
    assert_eq!(prior.is_some(), started);
    missions.store.transaction(move |conn, _| {
        let count = if wrong_run {
            conn.execute("UPDATE missions_checks SET run_id='different' WHERE run_id=?1", [run])?
        } else {
            let report = json!({"status":"done","changed_files":["a.txt","b.txt"]});
            conn.execute("UPDATE missions_turns SET report_json=?1 WHERE run_id=?2", [report.to_string(), run])?
        };
        assert_eq!(count, 1);
        Ok(())
    }).unwrap();
    drop(missions);
    let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["counts"]["verified"], 0);
    let project = missions.project_of(WS).unwrap();
    let overview = crate::views::overview(&project, &missions.store.agents(WS).unwrap(), true);
    let card = overview["tasks"].as_array().unwrap().iter().find(|t| t["threadId"] == a).unwrap();
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let next = agent(&missions, &b);
    assert_eq!(next.run_id, prior);
    if let Some(run) = prior {
        assert_eq!(next.state, AgentState::Working);
        assert!(!fake.w().cancels.contains(&run));
        let notices = told(&missions).into_iter().filter(|(id, body)| id == &b && body.contains("no longer valid"));
        assert_eq!(notices.count(), 1);
    } else {
        assert_eq!(next.state, AgentState::Queued);
        assert_eq!(next.waiting_reason.as_deref(), Some("dependency_failed"));
    }
    assert_eq!(card["state"], "done_not_verified");
    assert_eq!(card["check"]["verification"], "unable");
    assert_eq!(missions.agent_dimensions(WS, &a).unwrap().verification, "unable");
    assert!(!missions.passed_now(&project, &a));
    assert_eq!(missions.store.agent_checks(WS, &a).unwrap().last().unwrap().outcome, "passed");
}

#[test]
fn late_report_rechecks_the_pass_before_releasing_or_notifying_dependents() {
    for status in ["done", "partial", "blocked"] {
        for started in [false, true] {
            for claims in [json!(["a.txt"]), json!(["a.txt", "b.txt"])] {
                late_report_dependency(status, started, claims);
            }
        }
    }
}

fn late_report_dependency(status: &str, started: bool, claims: Value) {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(folder.path().display().to_string());
    fake.w().git = false;
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    let run = agent(&missions, &a).run_id.unwrap();
    std::fs::write(folder.path().join("a.txt"), "A").unwrap();
    fake.w().written.insert(run.clone(), vec!["a.txt".into()]);
    fake.set(&run, Phase::Finished, "", 2);
    missions.tick(WS).unwrap();
    let read = json!({"agent":a, "outcome":"passed", "note":"Opened a.txt.", "covers":"A", "check":{"kind":"read"}});
    let first = tools::call(&missions, WS, "read-a", "missions_verify_agent", &args(read.clone()));
    assert_eq!(first["check"]["outcome"], "passed", "{first}");
    if started { missions.tick(WS).unwrap(); }
    let prior = agent(&missions, &b).run_id;
    assert_eq!(prior.is_some(), started);
    let report = json!({"status":status, "changed_files":claims});
    missions.record_settled_run(WS, &run, crate::watch::WatchedTurn {
        conversation_id: agent(&missions, &a).conversation_id, title: "A".into(),
        end: crate::watch::TurnEnd::Finished, answer: format!("```codevalanche-report\n{report}\n```"),
        changed_files: vec!["a.txt".into()],
    }).unwrap();
    drop(missions);
    let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let valid = status == "done" && claims == json!(["a.txt"]);
    let next = agent(&missions, &b);
    let notices = told(&missions).into_iter().filter(|(id, body)| id == &b && body.contains("no longer valid")).count();
    let current = row(&missions, &a);
    assert_eq!(missions.store.turn_of_run(&run).unwrap().unwrap().report, Some(report));
    assert_eq!(missions.store.agent_checks(WS, &a).unwrap()[0].outcome, "passed");
    assert_eq!(missions.mission_result_json(WS).unwrap()["counts"]["verified"], u32::from(valid));
    assert_eq!(current["check"], if valid { "passed" } else { "unable" }, "{status} {claims}");
    assert_eq!(next.run_id.is_some(), valid || started);
    assert_eq!(notices, usize::from(started && !valid));
    if let Some(run) = prior {
        assert_eq!(next.run_id.as_ref(), Some(&run));
        assert!(!fake.w().cancels.contains(&run));
    }
    if status != "done" {
        let retry = tools::call(&missions, WS, "retry-a", "missions_verify_agent", &args(read));
        assert_eq!(retry["check"]["reason"], "work_incomplete", "{retry}");
    }
}

#[test]
fn n10_i1_12_fan_in_waits_for_all() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let answer = start(&missions, "call_abc", json!([
        {"title": "A", "instructions": "One."},
        {"title": "B", "instructions": "Two."},
        {"title": "C", "instructions": "Join them.", "after": ["A", "B"]},
    ]));
    let (a, b, c) = (id_of(&answer, "A"), id_of(&answer, "B"), id_of(&answer, "C"));
    finish_and_pass(&missions, &fake, &a);
    missions.tick(WS).unwrap();
    let c_row = agent(&missions, &c);
    assert_eq!((c_row.state, c_row.waiting_reason.as_deref()), (AgentState::Queued, Some("waiting_dependency")), "B is not done");
    finish_and_pass(&missions, &fake, &b);
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &c).state, AgentState::Working);
    // An earlier agent can be named by its id in a later call.
    let later = start(&missions, "call_d", json!([{"title": "D", "instructions": "After C.", "after": [c.clone()]}]));
    let d = id_of(&later, "D");
    assert_eq!(agent(&missions, &d).waiting_reason.as_deref(), Some("waiting_dependency"));
}

/// U-2's overview reads the same: B's task says it runs after A, and why it waits.
#[test]
fn n10_i1_13_overview_task_says_after_whom_and_why() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let (a, b) = a_then_b(&missions);
    let run = agent(&missions, &a).run_id.unwrap();
    fake.finish(&run);
    missions.tick(WS).unwrap();
    let project = missions.store.project(WS).unwrap().unwrap();
    let agents = missions.store.agents(WS).unwrap();
    let mut view = crate::views::overview(&project, &agents, false);
    missions.mark_dependencies(WS, &mut view);
    let task = |id: &str| view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == id).cloned().unwrap();
    assert_eq!(task(&b)["after"], json!([{"assignmentId": a, "title": "A", "state": "waiting"}]));
    assert_eq!(task(&b)["queueReason"], "waiting_dependency");
    assert!(task(&a).get("after").is_none() && task(&a).get("queueReason").is_none());
}

/// N34: a task behind two agents of which one failed says which, so the screen names only that one.
#[test]
fn n34_a_queued_task_says_how_each_dependency_stands() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    busy_coordinator(&fake);
    let answer = start(&missions, "call_abcd", json!([
        {"title": "A", "instructions": "One."},
        {"title": "B", "instructions": "Two."},
        {"title": "C", "instructions": "Three."},
        {"title": "D", "instructions": "All.", "after": ["A", "B", "C"]},
    ]));
    let (a, b, d) = (id_of(&answer, "A"), id_of(&answer, "B"), id_of(&answer, "D"));
    finish_and_pass(&missions, &fake, &a);
    missions.stop_agent(WS, &b, true).unwrap();
    missions.tick(WS).unwrap();
    let project = missions.store.project(WS).unwrap().unwrap();
    let mut view = crate::views::overview(&project, &missions.store.agents(WS).unwrap(), false);
    missions.mark_dependencies(WS, &mut view);
    let task = view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == d.as_str()).unwrap();
    assert_eq!(task["queueReason"], "dependency_failed");
    let states: Vec<_> = task["after"].as_array().unwrap().iter().map(|x| (x["title"].as_str().unwrap(), x["state"].as_str().unwrap())).collect();
    assert_eq!(states, [("A", "ready"), ("B", "failed"), ("C", "waiting")]);
}

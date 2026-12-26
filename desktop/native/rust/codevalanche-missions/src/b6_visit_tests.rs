//! §5b.7 / T16 (mandate "ordinea mesajelor", 5 Dec 2026): "what changed
//! while I was away", from a persisted visit marker, with no model call.
use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, WS};
use crate::*;

fn kinds(view: &Value) -> Vec<(String, String)> {
    view["changes"].as_array().unwrap().iter()
        .map(|c| (c["kind"].as_str().unwrap().to_owned(), c["identity"].as_str().unwrap().to_owned())).collect()
}

fn read(missions: &Missions, changes: &[Value]) {
    let seen = changes.iter().map(|c| (c["identity"].as_str().unwrap().to_owned(), c["state"].clone())).collect();
    missions.visit_read(WS, "cwc_coord", &seen).unwrap();
}

fn visit(missions: &Missions) -> Value {
    missions.visit_changes(WS, "cwc_coord").unwrap()
}

fn list(view: &Value) -> Vec<Value> {
    view["changes"].as_array().unwrap().clone()
}

#[test]
fn b6_the_return_line_names_the_decision_and_the_verified_pdf_once() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(folder.path().display().to_string());
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF one").unwrap();
    let started = start(&missions, "call_1", 3);
    let ids: Vec<String> = (0..3).map(|i| started["agents"][i]["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    for run in ["run_1", "run_2", "run_3"] {
        fake.set(run, Phase::Running, "", 1);
    }
    missions.tick(WS).unwrap();
    assert!(visit(&missions)["since"].is_null(), "the first visit sets the starting point");
    assert!(kinds(&visit(&missions)).is_empty(), "nothing changed yet");

    // Away: B asks for an approval, C delivers a verified PDF, A only reports progress.
    fake.w().requests.insert("run_2".into(), json!({"kind": "approval", "runId": "run_2", "approvalId": "appr_b", "command": "npm publish"}));
    fake.set("run_2", Phase::Waiting, "", 4);
    fake.w().written.insert("run_3".into(), vec!["invoice.pdf".into()]);
    fake.set("run_3", Phase::Finished, "PDF made.", 4);
    fake.set("run_1", Phase::Running, "", 9);
    missions.tick(WS).unwrap();
    let verified = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": ids[2], "outcome": "passed",
        "note": "Opened it.", "covers": "The PDF has the totals.", "check": {"kind": "read"}})));
    assert_eq!(verified["ok"], true, "{verified}");
    fake.set("run_1", Phase::Running, "", 12);
    missions.tick(WS).unwrap();

    let back = visit(&missions);
    assert!(back["since"]["atMs"].is_number());
    assert_eq!(kinds(&back), vec![
        ("decision".to_owned(), "decision:worker:run_2:appr_b".to_owned()),
        ("verified".to_owned(), format!("worker:{}", ids[2])),
    ], "the decision first, then the verified PDF; A's progress is no news: {back}");
    assert_eq!(back["changes"][1]["versionChanged"], false);
    let result = missions.mission_result_json(WS).unwrap();
    let proof = &result["workers"].as_array().unwrap().iter().find(|w| w["agentId"] == ids[2].as_str()).unwrap()["proof"];
    assert!(proof["fingerprint"].is_string(), "{proof}");
    assert_eq!(back["changes"][1]["checkId"], proof["checkId"]);
    assert_eq!(back["changes"][1]["fingerprint"], proof["fingerprint"], "the exact verification, by its content");

    // The same events again (a replay, a re-read, another window, leaving and coming back): the same line.
    missions.tick(WS).unwrap();
    assert_eq!(kinds(&visit(&missions)), kinds(&back));

    // One change opened: only that one is read. The approval stays, unanswered and still news.
    read(&missions, &list(&back)[1..]);
    assert_eq!(kinds(&visit(&missions)), kinds(&back)[..1]);
    read(&missions, &list(&back));
    missions.tick(WS).unwrap();
    assert!(kinds(&visit(&missions)).is_empty());
    assert_eq!(missions.owner_decisions_json(WS)["items"][0]["state"], "open", "reading a request does not answer it");

    // The PDF changed after its verification: the line says the verified version is not this one.
    std::fs::write(folder.path().join("invoice.pdf"), b"%PDF two").unwrap();
    let moved = visit(&missions);
    let pdf = list(&moved).into_iter().find(|c| c["identity"] == format!("worker:{}", ids[2]).as_str()).unwrap();
    assert_eq!(pdf["versionChanged"], true, "{moved}");
}

/// F05 / P14: what arrives while the summary is open is still news after
/// "mark as read": the boundary moves to what was shown, not to now.
#[test]
fn f05_a_change_that_arrives_while_reading_stays_unread() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 3);
    let ids: Vec<String> = (0..3).map(|i| started["agents"][i]["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    for run in ["run_1", "run_2", "run_3"] {
        fake.set(run, Phase::Running, "", 1);
    }
    missions.tick(WS).unwrap();
    visit(&missions);
    fake.set("run_1", Phase::Finished, "First done.", 4);
    missions.tick(WS).unwrap();
    let shown = visit(&missions);
    assert_eq!(kinds(&shown), vec![("reported".to_owned(), format!("worker:{}", ids[0]))], "finished, waiting for a check: {shown}");

    fake.set("run_2", Phase::Finished, "Second done.", 5);
    missions.tick(WS).unwrap();
    read(&missions, &list(&shown));
    assert_eq!(kinds(&visit(&missions)), vec![("reported".to_owned(), format!("worker:{}", ids[1]))]);

    // A verdict on the first, after it was read: another state, so news again.
    let verified = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": ids[0], "outcome": "passed",
        "note": "Read it.", "covers": "The answer.", "check": {"kind": "read"}})));
    assert_eq!(verified["ok"], true, "{verified}");
    assert_eq!(kinds(&visit(&missions))[0], ("verified".to_owned(), format!("worker:{}", ids[0])));
}

/// The first visit shows the current state and keeps it unread until it is
/// read; nothing else is ever claimed to be new. A mark kept by an earlier
/// version for one window is the boundary after the update.
#[test]
fn f05_the_first_visit_and_an_earlier_versions_mark() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 3);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.w().requests.insert("run_2".into(), json!({"kind": "approval", "runId": "run_2", "approvalId": "appr_b", "command": "npm publish"}));
    fake.set("run_2", Phase::Waiting, "", 4);
    missions.tick(WS).unwrap();
    let first = visit(&missions);
    assert!(first["since"].is_null());
    assert_eq!(kinds(&first).len(), 1, "{first}");
    let again = visit(&missions);
    assert!(again["since"]["atMs"].is_number());
    assert_eq!(kinds(&again), kinds(&first), "shown is not read");
    read(&missions, &list(&again));
    assert!(kinds(&visit(&missions)).is_empty());

    let state = list(&again)[0]["state"].clone();
    let old = json!({"atMs": 5, "identities": {"decision:worker:run_2:appr_b": state}}).to_string();
    missions.store.transaction(move |conn, now| {
        conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key LIKE 'visit:%'", [WS])?;
        conn.execute("INSERT INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![WS, "visit:cwc_coord\u{1f}main", old, now])?;
        Ok(())
    }).unwrap();
    let kept = visit(&missions);
    assert_eq!(kept["since"]["atMs"], 5);
    assert!(!kinds(&kept).iter().any(|(kind, _)| kind == "decision"), "{kept}");

    assert!(missions.visit_read(WS, "cwc_coord", &serde_json::Map::new()).is_err());
    let foreign = [("else:1".to_owned(), json!({}))].into_iter().collect();
    assert!(missions.visit_read(WS, "cwc_coord", &foreign).is_err());
}

/// One agent at work since before the starting point, and the turn its next events are about.
fn at_work(dir: &tempfile::TempDir) -> (Missions, crate::engine_tests::Fake, String) {
    let (missions, fake) = setup(dir);
    let id = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    visit(&missions);
    (missions, fake, id)
}

fn ends(missions: &Missions, fake: &crate::engine_tests::Fake, id: &str, phase: Phase) {
    let run = missions.store.agent(id).unwrap().unwrap().run_id.unwrap();
    fake.w().now += 10;
    let at = fake.w().now;
    fake.set(&run, phase, "Done.", at as u64);
    missions.tick(WS).unwrap();
}

fn passed(missions: &Missions, id: &str) {
    let checked = tools::call(missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed",
        "note": "Read it.", "covers": "The answer.", "check": {"kind": "read"}})));
    assert_eq!(checked["check"]["outcome"], "passed", "{checked}");
}

/// A failure the owner was not told of waits for the repair, also when they read in between; told once, it is over.
#[test]
fn f05_a_failure_not_told_yet_is_told_with_its_repair() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = at_work(&dir);
    fake.w().classes.insert("boom".into(), crate::engine::FailureClass::Transient);
    ends(&missions, &fake, &id, Phase::Failed);
    missions.tick(WS).unwrap();
    ends(&missions, &fake, &id, Phase::Finished);
    let between = visit(&missions);
    assert_eq!(kinds(&between)[0].0, "reported", "{between}");
    read(&missions, &list(&between));
    assert!(kinds(&visit(&missions)).is_empty(), "read is read");
    passed(&missions, &id);
    let repaired = visit(&missions);
    assert_eq!((repaired["changes"][0]["recovered"].as_bool(), repaired["changes"][0]["failedRunId"].as_str()), (Some(true), Some("run_1")), "{repaired}");
}

/// Two windows: the one that shows an older state does not make a read change new again.
#[test]
fn f05_an_older_window_does_not_take_back_a_reading() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = at_work(&dir);
    ends(&missions, &fake, &id, Phase::Finished);
    let older = list(&visit(&missions));
    passed(&missions, &id);
    read(&missions, &older);
    let newer = visit(&missions);
    assert_eq!(kinds(&newer)[0].0, "verified", "an older reading does not read what came after it");
    read(&missions, &list(&newer));
    read(&missions, &older);
    assert!(kinds(&visit(&missions)).is_empty());
}

/// A state kept by an earlier version has fewer fields; what it does not say is no news.
#[test]
fn f05_an_update_of_the_app_is_no_news() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = at_work(&dir);
    ends(&missions, &fake, &id, Phase::Finished);
    read(&missions, &list(&visit(&missions)));
    let mut old = list(&visit(&missions));
    assert!(old.is_empty());
    old.push(json!({"identity": format!("worker:{id}"), "state": {"attempt": 1, "status": "reported"}}));
    read(&missions, &old);
    assert!(kinds(&visit(&missions)).is_empty(), "{}", visit(&missions));
}

/// Stopped, read, started again and stopped again: the second stop is another change.
#[test]
fn f05_a_second_stop_is_told_and_a_deleted_file_is_the_verified_version() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = at_work(&dir);
    missions.stop_agent(WS, &id, true).unwrap();
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    read(&missions, &list(&visit(&missions)));
    let agent = missions.store.agent(&id).unwrap().unwrap();
    missions.task_action_intent(WS, &id, Some(agent.revision), "reopen", Some("Go on."), Some("again")).unwrap();
    missions.tick(WS).unwrap();
    missions.stop_agent(WS, &id, true).unwrap();
    ends(&missions, &fake, &id, Phase::Cancelled);
    assert_eq!(kinds(&visit(&missions)), vec![("stopped".to_owned(), format!("worker:{id}"))]);

    assert!(crate::visits::as_verified(&json!({"now": "missing", "change": "deleted"})));
    assert!(!crate::visits::as_verified(&json!({"now": "missing", "change": "modified"})) && !crate::visits::as_verified(&json!({"now": "changed", "change": "deleted"})));
}

/// What waits for the owner on a card of its own is a decision of the summary, once, until it is settled.
#[test]
fn f05_a_check_a_merge_an_unknown_action_and_a_routine_wait_for_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = at_work(&dir);
    missions.store.update_project(WS, |p| { p.settings.local_access = false; p.autonomy = Some(json!({"mode": "controlled"})); Ok(()) }).unwrap();
    ends(&missions, &fake, &id, Phase::Finished);
    let ask = || tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran it.",
        "covers": "Tests pass.", "check": {"kind": "command", "command": "sh check.sh", "protectedPaths": []}})));
    assert_eq!(ask()["code"], "needs_owner_approval");
    let waits = visit(&missions);
    let check = &waits["changes"][0];
    assert_eq!(list(&waits).len(), 1, "the agent's own line says the same thing: {waits}");
    assert_eq!((check["kind"].as_str(), check["asks"].as_str(), check["agentId"].as_str(), check["author"]["title"].as_str(), check["summary"].as_str()),
        (Some("decision"), Some("check"), Some(id.as_str()), Some("Task 0"), Some("sh check.sh")), "{waits}");
    assert!(check["conversationId"].is_string() && check["identity"] == format!("decision:{}", check["decisionId"].as_str().unwrap()).as_str());
    read(&missions, &list(&waits));
    let request = check["decisionId"].as_str().unwrap().strip_prefix("check:").unwrap();
    missions.check_action(WS, "check_decline", &json!({"requestId": request})).unwrap();
    let declined = visit(&missions);
    assert_eq!(kinds(&declined), vec![("reported".to_owned(), format!("worker:{id}"))], "settled: only the work, still not checked");
    read(&missions, &list(&declined));
    // The same command asked again later is another request.
    fake.w().now += 1_000;
    ask();
    assert_eq!(visit(&missions)["changes"][0]["asks"], "check");
    missions.check_action(WS, "check_decline", &json!({"requestId": request})).unwrap();

    let agent = id.clone();
    missions.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(agent.clone(), json!({"state": "ready", "target": "main", "candidate": {"commit": "abc"}}));
        Ok(())
    }).unwrap();
    let row = missions.store.agent(&id).unwrap().unwrap();
    missions.store.begin_external_action(crate::approvals::NewExternalAction { action_id: "act_1".into(), workspace_id: WS.into(), agent_id: id.clone(),
        run_id: row.run_id.clone().unwrap(), approval_id: None, kind: "git_push".into(), target: "origin".into(), action: json!({}) }).unwrap();
    let sent = visit(&missions);
    assert_eq!(kinds(&sent), vec![("decision".to_owned(), format!("decision:merge:{id}"))], "an action still on its way asks nothing: {sent}");
    missions.store.settle_run_actions(&row.run_id.unwrap()).unwrap();
    missions.propose_routine(WS, Some("run_coord_1"), "Morning", "Look at the tests.", &json!({"preset": "daily", "time": "08:00"})).unwrap();
    let all = visit(&missions);
    let asks: Vec<&str> = all["changes"].as_array().unwrap().iter().map(|c| c["asks"].as_str().unwrap()).collect();
    assert_eq!(asks, vec!["action", "merge", "routine"], "{all}");
    assert_eq!((&all["changes"][2]["author"]["kind"], all["changes"][2]["conversationId"].as_str()), (&json!("coordinator"), Some("cwc_coord")));
    read(&missions, &list(&all));
    assert!(kinds(&visit(&missions)).is_empty(), "read, still open");
}

/// "What goes on": a turn begun since the last reading, told once, after what is verified and before what waits for a check.
#[test]
fn f05_work_started_since_the_last_reading_is_told_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = at_work(&dir);
    assert!(kinds(&visit(&missions)).is_empty(), "it was at work before");
    let more = tools::call(&missions, WS, "call_2", "missions_start_agents", &args(json!({"agents": [{"title": "Later", "instructions": "Do it."}]})));
    let later = more["agents"][0]["id"].as_str().unwrap().to_owned();
    missions.tick(WS).unwrap();
    let run = missions.store.agent(&later).unwrap().unwrap().run_id.unwrap();
    fake.set(&run, Phase::Running, "", 3);
    ends(&missions, &fake, &id, Phase::Finished);
    let told = visit(&missions);
    assert_eq!(kinds(&told), vec![("working".to_owned(), format!("worker:{later}")), ("reported".to_owned(), format!("worker:{id}"))], "{told}");
    read(&missions, &list(&told));
    fake.set(&run, Phase::Running, "", 9);
    missions.tick(WS).unwrap();
    assert!(kinds(&visit(&missions)).is_empty(), "progress is no news");
    tools::call(&missions, WS, "call_3", "missions_message_agent", &args(json!({"agent": id, "message": "More."})));
    missions.tick(WS).unwrap();
    assert_eq!(kinds(&visit(&missions)), vec![("working".to_owned(), format!("worker:{id}"))], "started again");
}

//! Verificare independentă F02. Fiecare test cere comportamentul din mandat 3.3.
use std::sync::{Arc, Barrier};
use serde_json::{json, Value};
use crate::engine_tests::{args, setup, start, Fake, Gate, WS};
use crate::plan::{After, PartChosen};
use crate::store_tests::open;
use crate::{tools, Agent, AgentState, Missions, Phase};

fn part(title: &str, after: &[&str]) -> Value {
    json!({"title": title, "instructions": format!("Do {title}."), "result": format!("{title} works"), "check": "npm test", "after": after})
}
fn propose(m: &Missions, call: &str, parts: Vec<Value>) -> Value {
    tools::call_in_run(m, WS, Some("run_coord_1"), call, "missions_start_agents", &args(json!({"agents": parts, "proposal": true})))
}
fn choice(part: usize, after: Vec<After>) -> PartChosen { PartChosen { part, model: None, effort: None, agent: None, after } }
fn agents(m: &Missions) -> Vec<Agent> { m.store.agents(WS).unwrap() }
fn plan_id(v: &Value) -> String { v["planId"].as_str().unwrap_or_else(|| panic!("{v}")).to_owned() }
/// Within the tool's own limits (instructions up to 20.000); the app adds the result and the check to it.
fn long() -> Value { let mut p = part("Screen", &[]); p["instructions"] = json!("x".repeat(19_990)); p }
/// An idle agent whose first turn ended.
fn idle(m: &Missions, fake: &Fake) -> Agent {
    start(m, "c0", 1);
    let old = agents(m).remove(0);
    fake.finish(old.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    m.store.agent(&old.agent_id).unwrap().unwrap()
}

#[test]
fn d1_a_part_given_to_an_existing_agent_keeps_steps_files_and_owner_words() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    let old = idle(&m, &fake);
    let mut git = part("Git", &[]);
    git["steps"] = json!(["PAS-UNU", "PAS-DOI"]);
    git["files"] = json!(["docs/cerinta.md"]);
    let id = plan_id(&propose(&m, "p1", vec![git]));
    let mut c = choice(0, vec![]);
    c.agent = Some(old.agent_id);
    m.start_plan(WS, &id, &[c]).unwrap();
    let prompt = fake.last_prompt();
    assert!(prompt.contains("Do Git."), "it was sent");
    assert!(prompt.contains("PAS-UNU") && prompt.contains("docs/cerinta.md"), "steps/files lost: {prompt}");
}

#[test]
fn d2_a_plan_shown_to_the_owner_can_start() {
    let dir = tempfile::tempdir().unwrap();
    let (m, _) = setup(&dir);
    let shown = propose(&m, "p1", vec![long()]);
    if shown["ok"] == true {
        let started = m.start_plan(WS, &plan_id(&shown), &[choice(0, vec![])]);
        assert!(started.is_ok(), "shown as startable, refused at Start: {:?}", started.unwrap_err());
    }
}

#[test]
fn d4_a_takeover_that_cannot_start_never_stops_the_old_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (m, _) = setup(&dir);
    let answer = tools::call(&m, WS, "c1", "missions_start_agents", &args(json!({"agents": [{"title": "Long", "instructions": "x".repeat(19_900)}]})));
    assert_eq!(answer["ok"], true, "{answer}");
    let old = agents(&m).remove(0);
    let taken = m.take_over(WS, &old.agent_id, None, None, None);
    let now = m.store.agent(&old.agent_id).unwrap().unwrap();
    assert!(taken.is_ok() || now.state == AgentState::Working,
        "nobody works on it: old={:?} agents={} answer={:?}", now.state, agents(&m).len(), taken.map_err(|e| e.message));
}

#[test]
fn d5_the_work_of_a_failed_agent_is_taken_over_once() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    for _ in 0..2 {
        let run = agents(&m)[0].run_id.clone().unwrap();
        fake.set(&run, Phase::Failed, "", 9);
        m.tick(WS).unwrap();
    }
    let old = agents(&m).remove(0);
    assert_eq!(old.state, AgentState::Failed);
    m.take_over(WS, &old.agent_id, None, None, None).unwrap();
    fake.advance_for_tests(5_000);
    let second = m.take_over(WS, &old.agent_id, None, None, None).map_err(|e| e.code);
    let working = agents(&m).iter().filter(|a| a.state == AgentState::Working).count();
    assert_eq!(working, 1, "second press (another window): {second:?}");
}

#[test]
fn d6_the_old_agent_put_to_work_while_the_new_one_is_made_leaves_one_author() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    let m = Arc::new(m);
    start(&m, "c1", 1);
    let old = agents(&m).remove(0);
    let run = old.run_id.clone().unwrap();
    fake.w().stubborn.push(run.clone());
    m.take_over(WS, &old.agent_id, None, None, None).unwrap();
    fake.w().stubborn.clear();
    fake.set(&run, Phase::Cancelled, "", 9);
    m.store.update_agent(&old.agent_id, None, |a| { a.waiting_reason = None; Ok(()) }).unwrap();
    let gate = Gate::after(0);
    fake.w().gate = Some((run, gate.clone()));
    let taking = { let m = m.clone(); std::thread::spawn(move || m.finish_takeovers(WS)) };
    gate.held();
    let (wrote, written) = std::sync::mpsc::channel();
    let writing = { let (m, id) = (m.clone(), old.agent_id.clone()); std::thread::spawn(move || { let said = m.message_agent(WS, &id, "Go on yourself.", false).map(|_| ()); let _ = wrote.send(()); said }) };
    // The words arrive while the new agent is being made, or wait for it.
    let _ = written.recv_timeout(std::time::Duration::from_millis(300));
    gate.open();
    taking.join().unwrap().unwrap();
    writing.join().unwrap().unwrap();
    m.tick(WS).unwrap();
    let working: Vec<_> = agents(&m).into_iter().filter(|a| a.state == AgentState::Working).map(|a| a.agent_id == old.agent_id).collect();
    assert_eq!(working.len(), 1, "two authors on one work (old?): {working:?}");
}

#[test]
fn d7_a_takeover_cut_after_its_start_is_not_called_failed() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    crate::engine_tests::n10_d2_tests::with_models(&fake);
    start(&m, "c1", 1);
    let old = agents(&m).remove(0);
    m.take_over(WS, &old.agent_id, Some("claude:claude-sonnet-5-5"), None, None).unwrap();
    let new = agents(&m).into_iter().find(|a| a.agent_id != old.agent_id).unwrap();
    // As if the app had closed between the start and its record; the model is gone at the next start.
    let mut rows: Value = serde_json::from_str(&m.store.watch_value(WS, "takeovers").unwrap().unwrap()).unwrap();
    rows[0]["state"] = json!("stopping");
    rows[0]["to"] = Value::Null;
    m.store.set_watch_value(WS, "takeovers", &rows.to_string()).unwrap();
    fake.w().models.clear();
    drop(m);
    let m = Missions::new(open(&dir), Arc::new(fake.clone()));
    m.tick(WS).unwrap();
    let mut view = json!({"tasks": [{"assignmentId": old.agent_id}]});
    m.show_takeovers(WS, &mut view).unwrap();
    assert_eq!(view["tasks"][0]["takeover"], json!({"state": "started", "by": new.agent_id}), "the new agent works: {:?}", m.store.agent(&new.agent_id).unwrap().unwrap().state);
}

/// `given`: through the plan; otherwise the coordinator writes to the agent, then starts the one after it.
fn stale_copy(given: bool) {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    m.set_launch_on_poll(true); // as the shell does (native_composition/missions.rs:1477)
    fake.set("run_coord_1", Phase::Running, "", 1);
    let first = tools::call(&m, WS, "c0", "missions_start_agents", &args(json!({"agents": [{"title": "Old", "instructions": "Read.", "isolation": "folder"}]})));
    assert_eq!(first["ok"], true, "{first}");
    m.tick(WS).unwrap();
    let old = agents(&m).remove(0);
    fake.finish(old.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let passed = tools::call(&m, WS, "v", "missions_verify_agent", &args(json!({"agent": old.agent_id, "outcome": "passed", "note": "Read it.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(passed["ok"], true, "{passed}");
    let mut screen = part("Screen", &["Git"]);
    screen["isolation"] = json!("worktree");
    if given {
        let id = plan_id(&propose(&m, "p1", vec![part("Git", &[]), screen]));
        let mut git = choice(0, vec![]);
        git.agent = Some(old.agent_id.clone());
        m.start_plan(WS, &id, &[git, choice(1, vec![After::Part(0)])]).unwrap();
    } else {
        m.message_agent(WS, &old.agent_id, "Now change the API.", false).unwrap();
        screen["after"] = json!([old.agent_id]);
        let answer = tools::call(&m, WS, "c2", "missions_start_agents", &args(json!({"agents": [screen]})));
        assert_eq!(answer["ok"], true, "{answer}");
    }
    fake.advance_for_tests(1_000);
    let from = fake.started_len();
    m.tick(WS).unwrap();
    for (run, s) in &fake.w().started[from..] { println!("STARTED {run} {:?} {}", s.role, s.conversation_id); }
    let o = m.store.agent(&old.agent_id).unwrap().unwrap();
    println!("OLD {:?} rev={} run={:?} conv={}", o.state, o.requirement_rev, o.run_id, o.conversation_id);
    let screen = agents(&m).into_iter().find(|a| a.title == "Screen").unwrap();
    assert_eq!((screen.state, screen.waiting_reason.as_deref()), (AgentState::Queued, Some("waiting_dependency")), "it waits");
    assert_eq!(screen.worktree_path, None, "its copy was made before the work it waits for");
}
#[test]
fn d8a_the_copy_of_a_waiting_part_is_made_after_the_work_it_waits_for() { stale_copy(true) }
#[test]
fn d8b_the_copy_of_a_waiting_agent_is_made_after_the_new_work_of_the_one_before() { stale_copy(false) }

#[test]
fn p05_two_windows_start_one_plan_at_once() {
    for _ in 0..60 {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let old = idle(&m, &fake);
        m.store.set_request_of(WS, &old.agent_id, Some("run_before")).unwrap();
        let id = plan_id(&propose(&m, "p1", vec![part("Git", &[]), part("Screen", &["Git"])]));
        let at = Barrier::new(2);
        std::thread::scope(|s| for _ in 0..2 {
            s.spawn(|| {
                let mut git = choice(0, vec![]);
                git.agent = Some(old.agent_id.clone());
                at.wait();
                let _ = m.start_plan(WS, &id, &[git, choice(1, vec![After::Part(0)])]);
            });
        });
        assert_eq!(agents(&m).len(), 2, "one new agent");
        assert_eq!(fake.prompts().iter().filter(|p| p.contains("Do Git.")).count(), 1, "one message");
        assert_eq!(m.store.requests_by_agent(WS).unwrap()[&old.agent_id], "run_coord_1", "under the plan's request");
    }
}

#[test]
fn p04_two_variants_one_refused_then_only_that_branch_again_and_one_review() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    crate::engine_tests::n10_d2_tests::with_models(&fake);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let call = |id: &str, a: Value| tools::call_in_run(&m, WS, Some("run_coord_1"), id, "missions_start_agents", &args(json!({"agents": a})));
    let first = call("c1", json!([{"title": "V1", "instructions": "One.", "isolation": "folder"}, {"title": "V2", "instructions": "Two.", "isolation": "folder", "model": "gone"}, {"title": "Review", "instructions": "Compare.", "after": ["V1", "V2"]}]));
    let rows = first["results"].as_array().unwrap();
    assert_eq!(rows.iter().map(|r| r["status"] == "error").collect::<Vec<_>>(), [false, true, true], "{first}");
    let v1 = agents(&m).remove(0);
    let again = call("c2", json!([{"title": "V2", "instructions": "Two.", "isolation": "folder"}, {"title": "Review", "instructions": "Compare.", "after": [v1.agent_id, "V2"]}]));
    assert_eq!(again["ok"], true, "{again}");
    assert_eq!(m.store.agent(&v1.agent_id).unwrap().unwrap().run_id, v1.run_id, "V1 was not touched");
    let review = || agents(&m).into_iter().find(|a| a.title == "Review").unwrap();
    for title in ["V1", "V2"] {
        assert_eq!(review().run_id, None, "before {title}");
        let a = agents(&m).into_iter().find(|a| a.title == title).unwrap();
        fake.finish(a.run_id.as_deref().unwrap());
        m.tick(WS).unwrap();
        let ok = tools::call(&m, WS, title, "missions_verify_agent", &args(json!({"agent": a.agent_id, "outcome": "passed", "note": "Read.", "covers": "its task", "check": {"kind": "read"}})));
        assert_eq!(ok["ok"], true, "{ok}");
        m.tick(WS).unwrap();
    }
    let run = review().run_id;
    assert!(run.is_some());
    m.tick(WS).unwrap();
    assert_eq!(review().run_id, run, "once");
}

#[test]
fn p05_same_call_once_two_calls_with_the_same_words_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (m, _) = setup(&dir);
    let same = json!({"agents": [{"title": "A", "instructions": "Do it."}]});
    for (run, id) in [("run_coord_1", "1"), ("run_coord_1", "1"), ("run_coord_1", "2"), ("run_coord_2", "1")] {
        assert_eq!(tools::call_in_run(&m, WS, Some(run), id, "missions_start_agents", &args(same.clone()))["ok"], true);
    }
    assert_eq!(agents(&m).len(), 3);
}

/// Același lucru ca d8b, pentru un agent cu copie proprie a cărui lucrare veche e deja livrată.
#[test]
fn d8c_an_old_delivery_does_not_release_what_waits_for_the_new_work() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    tools::call(&m, WS, "c0", "missions_start_agents", &args(json!({"agents": [{"title": "Git", "instructions": "Read.", "isolation": "folder"}]})));
    let old = agents(&m).remove(0);
    fake.finish(old.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let ok = tools::call(&m, WS, "v", "missions_verify_agent", &args(json!({"agent": old.agent_id, "outcome": "passed", "note": "Read.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(ok["ok"], true, "{ok}");
    let id = old.agent_id.clone();
    m.store.update_project(WS, move |p| { p.settings.agent_merges.insert(id, json!({"state": "delivered", "commit": "c0ffee"})); Ok(()) }).unwrap();
    m.message_agent(WS, &old.agent_id, "Now change the API.", false).unwrap();
    assert_eq!(m.store.agent(&old.agent_id).unwrap().unwrap().state, AgentState::Working);
    tools::call(&m, WS, "c2", "missions_start_agents", &args(json!({"agents": [{"title": "Screen", "instructions": "On the new API.", "after": [old.agent_id]}]})));
    m.tick(WS).unwrap();
    let screen = agents(&m).into_iter().find(|a| a.title == "Screen").unwrap();
    assert_eq!(screen.state, AgentState::Queued, "Git still works on what Screen waits for");
}

/// Portul real: `observe` = `observe_known(..).ok().flatten()` (missions_ports.rs:262), deci jurnal necitibil = `None`.
#[test]
fn d9_a_journal_that_cannot_be_read_now_never_starts_the_work_again() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    // Magazia scrie updated_at cu ceasul real; portul trebuie să fie pe același ceas, ca în aplicație.
    fake.w().now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    start(&m, "c1", 1);
    m.tick(WS).unwrap();
    let old = agents(&m).remove(0);
    let run = old.run_id.clone().unwrap();
    fake.advance_for_tests(90_000);
    let kept = fake.w().runs.remove(&run).unwrap(); // `observe` -> None ...
    fake.w().unreadable.push(run.clone()); // ... iar `observe_known` -> Err: rularea merge, jurnalul nu se citește acum
    let from = fake.started_len();
    for _ in 0..3 { m.tick(WS).unwrap(); fake.advance_for_tests(60_000); }
    fake.w().runs.insert(run.clone(), kept);
    fake.w().unreadable.clear();
    let now = m.store.agent(&old.agent_id).unwrap().unwrap();
    assert_eq!((fake.agent_starts_since(from), now.run_id.as_deref(), now.state), (0, Some(run.as_str()), AgentState::Working),
        "started again beside a run that still works (cancels: {:?})", fake.w().cancels);
}

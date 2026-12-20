//! A conversation can be created even if the host rejects or fails its launch.
//! Exercise the coordinator adapters, the owner projection and the saved answer.
use super::*;

const START: &str = "missions_start_agents";

fn check_failed(answer: &Value) {
    assert_eq!(answer["agents"][0]["state"], "failed", "{answer}");
    let row = &answer["results"][0];
    assert_eq!(row["id"], answer["agents"][0]["id"]);
    assert_eq!(row["status"], "error", "{answer}");
    assert_eq!(row["error"], answer["agents"][0]["lastAnswer"]);
    assert_eq!(answer["ok"], false, "{answer}");
    assert!(answer["error"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(tools::codex(answer)["success"], false);
    assert_eq!(tools::mcp(answer)["isError"], true);
    assert!(!answer["note"]
        .as_str()
        .is_some_and(|s| s.contains("Already done") || s.contains("Already started")));
}

fn owner_task(m: &Missions) -> Value {
    let project = m.store.project(WS).unwrap().unwrap();
    let agents = m.store.agents(WS).unwrap();
    crate::views::overview(&project, &agents, false)["tasks"][0].clone()
}

#[test]
fn refused_launch_agrees_with_the_owner_and_keeps_the_existing_agent_for_retry() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    f.w().refuse_start = true;
    let reply = start(&m, "call", 1);
    let task = owner_task(&m);
    assert_eq!(task["assignmentId"], reply["agents"][0]["id"]);
    assert_eq!(task["nativeError"]["outcome"], "failed");
    assert_eq!(task["nativeError"]["reason"], "the model is not available");
    assert_eq!(task["nativeWorking"], false);
    assert!(f.w().posts[0].1.ends_with("[codevalanche:missions.agentFailed]"));
    check_failed(&reply);
    f.w().refuse_start = false;
    let agent = m.store.agents(WS).unwrap().remove(0);
    m.task_action(WS, &agent.agent_id, Some(agent.revision), "reopen", None).unwrap();
    m.tick(WS).unwrap();
    assert_eq!(owner_task(&m)["assignmentId"], agent.agent_id);
    assert_eq!(m.store.agents(WS).unwrap().len(), 1);
    assert_eq!(f.agent_starts_since(0), 1);
}

#[test]
fn one_failed_launch_in_three_keeps_both_real_starts_and_their_ids() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    f.w().refuse_worktree = true;
    let tasks = args(json!({"agents":[
        {"title":"Read","instructions":"Read the notes."},
        {"title":"Copy","instructions":"Use a copy.","isolation":"worktree"},
        {"title":"Summarize","instructions":"Prepare an outline."}
    ]}));
    let answer = tools::call(&m, WS, "mixed", START, &tasks);
    assert_eq!(f.agent_starts_since(0), 2);
    assert_eq!(answer["agents"][1]["state"], "failed", "{answer}");
    for (i, status) in ["started", "error", "started"].into_iter().enumerate() {
        assert_eq!(answer["results"][i]["status"], status, "{answer}");
        assert_eq!(answer["results"][i]["id"], answer["agents"][i]["id"]);
    }
    assert_eq!(answer["ok"], false);
    assert!(answer["results"][1]["error"].as_str().unwrap().contains("too big"));
    assert_eq!(m.store.agents(WS).unwrap().len(), 3);
}

#[test]
fn failed_launch_receipt_survives_same_run_new_run_and_rewording() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    let seed = m
        .start_agents(WS, "seed", vec![("Seed".into(), "Send an event".into())])
        .unwrap()
        .remove(0);
    m.store.push_inbox(WS, COORDINATOR, &seed.agent_id, "Event").unwrap();
    f.set("run_coord_1", Phase::Finished, "", 2);
    m.tick(WS).unwrap();
    let run = f.w().started.iter().find(|(_, s)| s.role == Role::Coordinator).unwrap().0.clone();
    let batch = m.wake_batch_of_run(WS, &run).unwrap().unwrap();
    let launch = |turn: &str, call: &str, task: &str| {
        tools::call_in_batch(
            &m,
            WS,
            &batch.id,
            turn,
            call,
            START,
            &args(json!({"agents":[{"title":"Once","instructions":task}]})),
        )
    };
    f.w().refuse_start = true;
    let first = launch(&run, "first", "Record once.");
    f.w().refuse_start = false;
    let before = f.started_len();
    let same = launch(&run, "retry", "Record once.");
    let other = launch("another-run", "other", "Record once.");
    let reword = launch("another-run", "reword", "Record once!");
    assert_eq!(f.agent_starts_since(before), 0);
    for reply in [&first, &same, &other, &reword] {
        check_failed(reply);
        assert_eq!(reply["agents"][0]["id"], first["agents"][0]["id"]);
        assert!(reply.get("partial").is_none());
    }
    for (_, saved) in m.store.family_tool_calls(WS, &batch.families()).unwrap() {
        check_failed(&saved);
        let lines = tools::done_lines(START, &saved).join("\n");
        assert!(!lines.contains("started agent"), "{lines}");
        assert!(lines.contains("failed"), "{lines}");
    }
    assert_eq!(m.store.agents(WS).unwrap().len(), 2);

    // Reopen a receipt saved by a build that reported success for a failed id.
    let mut old = first.clone();
    old["ok"] = json!(true);
    old["results"][0]["status"] = json!("started");
    old.as_object_mut().unwrap().remove("error");
    old["results"][0].as_object_mut().unwrap().remove("error");
    let original = json!({"agents":[{"title":"Once","instructions":"Record once."}]});
    let key = crate::wake_batches::tool_call_key(&batch.first_family(), START, &original);
    m.store.finish_tool_call(&key, &run, Some(&old)).unwrap();
    assert!(m
        .store
        .family_tool_calls(WS, &batch.families())
        .unwrap()
        .iter()
        .any(|(_, v)| v == &old));
    check_failed(&launch("legacy", "legacy", "Record once."));
    assert_eq!(f.agent_starts_since(before), 0);
}

#[test]
fn desktop_queued_receipt_does_not_claim_a_start_or_hide_a_later_refusal() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    let seed = m
        .start_agents(WS, "seed", vec![("Seed".into(), "Send an event".into())])
        .unwrap()
        .remove(0);
    m.store.push_inbox(WS, COORDINATOR, &seed.agent_id, "New work").unwrap();
    f.set("run_coord_1", Phase::Finished, "", 2);
    m.tick(WS).unwrap();
    let run = f.w().started.iter().find(|(_, s)| s.role == Role::Coordinator).unwrap().0.clone();
    let batch = m.wake_batch_of_run(WS, &run).unwrap().unwrap();
    m.set_launch_on_poll(true);
    let before = f.started_len();
    let launch = |turn: &str, call: &str, task: &str| {
        tools::call_in_batch(
            &m,
            WS,
            &batch.id,
            turn,
            call,
            START,
            &args(json!({"agents":[{"title":"Once","instructions":task}]})),
        )
    };
    let queued = launch(&run, "first", "Record once.");
    assert_eq!(queued["agents"][0]["state"], "queued");
    assert_eq!(queued["ok"], true);
    assert_eq!(f.agent_starts_since(before), 0);
    assert_eq!(queued["results"][0]["status"], "queued", "{queued}");
    assert!(tools::done_lines(START, &queued)[0].contains("queued"));
    f.w().refuse_start = true;
    m.tick(WS).unwrap();
    f.w().refuse_start = false;
    let id = queued["agents"][0]["id"].as_str().unwrap();
    let agent = m.store.agent(id).unwrap().unwrap();
    assert_eq!(agent.state, AgentState::Failed);
    assert!(agent.run_id.is_none());
    let history = tools::family_history(&m, WS, &batch.families()).unwrap().join("\n");
    assert!(history.contains("failed") && !history.contains("started agent"), "{history}");
    for r in [launch("retry", "call", "Record once."), launch(&run, "call2", "Record once!")] {
        check_failed(&r);
        assert_eq!(r["agents"][0]["id"], id);
    }
    m.tick(WS).unwrap();
    assert_eq!(m.store.agents(WS).unwrap().len(), 2);
    assert_eq!(f.agent_starts_since(before), 0);
}

#[test]
fn a_later_failure_does_not_change_the_original_launch_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    let receipt = start(&m, "first", 1);
    assert_eq!(receipt["results"][0]["status"], "started");
    f.set("run_1", Phase::Failed, "", 2);
    m.tick(WS).unwrap();
    assert_eq!(owner_task(&m)["nativeError"]["outcome"], "failed");
    assert_eq!(tools::codex(&receipt)["success"], true);
    assert_eq!(tools::mcp(&receipt)["isError"], false);
    assert_eq!(receipt["agents"][0]["state"], "working");
}

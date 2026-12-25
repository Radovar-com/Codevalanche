use crate::engine_tests::{args, setup, WS};
use serde_json::json;

#[test]
fn reverse_dependency_refusals_keep_the_surviving_steps_and_files() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let request = args(json!({"agents": [
        {"title":"End", "instructions":"end", "after":["Middle"], "files":["end"]},
        {"title":"Middle", "instructions":"middle", "after":["Missing"], "steps":["middle"]},
        {"title":"Missing", "instructions":"missing", "model":"absent-model"},
        {"title":"Keep", "instructions":"keep", "steps":["review"], "files":[" a.txt "]}
    ]}));
    let answer = super::call(&missions, WS, "batch", "missions_start_agents", &request);
    assert_eq!(answer["ok"], true, "{answer}");
    let rows = &answer["results"];
    for (i, title) in ["Middle", "Missing", "absent-model"].iter().enumerate() {
        assert_eq!(rows[i]["status"], "error", "{answer}");
        assert!(rows[i]["error"].as_str().unwrap().contains(*title), "{answer}");
    }
    let id = crate::models::agent_id_of(WS, "batch", 3);
    assert_eq!(rows[3]["id"], id);
    assert_eq!(missions.store.agents(WS).unwrap().len(), 1);
    assert_eq!(missions.attached_files(WS, &id), ["a.txt"]);
    let settings = missions.store.project(WS).unwrap().unwrap().settings;
    assert_eq!(settings.agent_steps[&id], json!([{"text":"review","done":false}]));
}

#[test]
fn invalid_dependency_precedes_isolation_refusal_and_neither_starts_work() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let mut request = args(json!({"agents": [
        {"title":"A", "instructions":"a", "isolation":"folder", "worktreeSource":"local"},
        {"title":"B", "instructions":"b", "after":[42]}
    ]}));
    for reason in ["after must be a list of agent ids or titles.", "worktreeSource applies to an isolated copy."] {
        let answer = super::call(&missions, WS, "invalid", "missions_start_agents", &request);
        assert_eq!(answer["error"], reason);
        assert_eq!(answer["ok"], false);
        assert!(missions.store.agents(WS).unwrap().is_empty());
        request.get_mut("agents").unwrap()[1]["after"] = json!(["A"]);
    }
}

/// 23 Dec 2026 (F02): the lengths are judged with all the app adds, one agent at a time, before anything starts.
#[test]
fn a_text_or_a_title_too_long_once_composed_refuses_that_agent_only_and_says_what_to_shorten() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let most = crate::engine::INSTRUCTIONS_MAX;
    let fits = "x".repeat(most - "\n\nExpected result: ok".chars().count());
    let answer = super::call(&missions, WS, "long", "missions_start_agents", &args(json!({"agents": [
        {"title":"Fits", "instructions":fits, "result":"ok"},
        {"title":"Long", "instructions":format!("{fits}x"), "result":"ok"},
        {"title":"T".repeat(crate::engine::TITLE_MAX + 1), "instructions":"a"},
        {"title":"After", "instructions":"b", "after":["Long"]}
    ]})));
    assert_eq!(answer["ok"], true, "{answer}");
    let rows = &answer["results"];
    assert!(rows[1]["error"].as_str().unwrap().contains(&format!("{} characters", most + 1)) && rows[1]["error"].as_str().unwrap().contains("at least 1 characters"), "{answer}");
    assert!(rows[2]["error"].as_str().unwrap().contains("shorten the title"), "{answer}");
    assert!(rows[3]["error"].as_str().unwrap().contains("\"Long\""), "{answer}");
    let agents = missions.store.agents(WS).unwrap();
    assert_eq!((agents.len(), agents[0].title.as_str(), agents[0].instructions.chars().count()), (1, "Fits", most));
    assert!(answer["note"].as_str().unwrap().contains("\"Long\" did not start"), "{answer}");
}

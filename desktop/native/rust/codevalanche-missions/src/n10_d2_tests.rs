//! n10 D2: the verifier. A second agent, on another model, does the same
//! task from the start without seeing the first one's answer (D2.1–D2.4,
//! D2.9, D2-2: it waits in the project's limit like any agent).

use serde_json::{json, Value};

use super::*;

const COUNTED: &str = "I counted them: 639 files.\n\n```codevalanche-report\n{\"status\": \"done\", \"summary\": \"Counted the files in data/: 639.\", \"result\": \"639\"}\n```\n";

fn row(role: &str, text: &str) -> ChatRow {
    ChatRow { role: role.into(), at: "2026-11-15T09:00:00Z".into(), text: text.into() }
}

/// The models the app can run: two Claude models and one GPT model.
pub(crate) fn with_models(fake: &Fake) {
    let model = |id: &str, label: &str, connection: &str, driver: &str, name: &str, harness: &str| {
        json!({"id": id, "label": label, "providerStatus": "ready", "modelSource": {"kind": "subscription"},
            "modelChoice": {"connectionId": connection, "driverId": driver, "modelId": name, "harnessId": harness},
            "harnessAvailability": [{"harnessId": harness, "executable": true, "reason": Value::Null}],
            "reasoningEfforts": ["low", "high"]})
    };
    let feed = json!({
        "models": [
            model("claude:claude-sonnet-5-5", "Sonnet 5.5", "conn_claude", "anthropic-cli", "claude-sonnet-5-5", "claude-code"),
            model("anthropic:claude-sonnet-5-5", "Sonnet 5.5 (API)", "conn_api", "anthropic-api", "claude-sonnet-5-5", "claude-code"),
            model("codex:gpt-6-luna", "GPT-6 Luna", "conn_codex", "codex", "gpt-6-luna", "codex"),
        ],
        "connections": [
            {"connectionId": "conn_claude", "driverId": "anthropic-cli", "status": {"kind": "runnable"}},
            {"connectionId": "conn_api", "driverId": "anthropic-api", "status": {"kind": "runnable"}},
            {"connectionId": "conn_codex", "driverId": "codex", "status": {"kind": "runnable"}}
        ]
    });
    let modes = |harness: &str| match harness {
        "claude-code" | "codex" => vec!["controlled", "automatic", "autonomous"],
        _ => vec![],
    };
    fake.w().models = crate::resources::inventory(&json!({"tenantId": "t", "principalId": "o", "projectId": WS}), &feed, "controlled", &modes).1;
}

/// One agent on Sonnet that counted 639 files and is done.
fn counted(missions: &Missions, fake: &Fake) -> Agent {
    with_models(fake);
    let started = tools::call(missions, WS, "call_c", "missions_start_agents", &args(json!({"agents": [
        {"title": "Count the files", "instructions": "Count the files in data/ and give the number.", "model": "claude:claude-sonnet-5-5"}
    ]})));
    assert_eq!(started["ok"], true, "{started}");
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let run = missions.store.agent(&id).unwrap().unwrap().run_id.unwrap();
    fake.set(&run, Phase::Finished, COUNTED, 3);
    missions.tick(WS).unwrap();
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!(agent.state, AgentState::Idle, "{agent:?}");
    agent
}

pub(super) fn start_verifier(missions: &Missions, call: &str, agent: &str, model: &str) -> Value {
    tools::call(missions, WS, call, "missions_start_verifier", &args(json!({"agent": agent, "model": model})))
}

fn prompt_of(fake: &Fake, conversation_id: &str) -> String {
    fake.w().started.iter().find(|(_, s)| s.conversation_id == conversation_id).map(|(_, s)| s.prompt.clone()).unwrap_or_default()
}

// D2.3, n10_d2_01: the verifier gets the task, never the answer.
#[test]
fn n10_d2_01_the_verifier_prompt_has_the_task_and_never_the_candidates_answer() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    fake.w().chats.insert(candidate.conversation_id.clone(), vec![
        row("user", "Count the files in data/ and give the number."),
        row("assistant", COUNTED),
    ]);
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    assert_eq!(answer["ok"], true, "{answer}");
    let verifier = &answer["agent"];
    assert_eq!(verifier["verifierOf"], json!(candidate.agent_id), "{answer}");
    let prompt = prompt_of(&fake, verifier["conversationId"].as_str().unwrap());
    assert!(prompt.contains("Count the files in data/ and give the number."), "the task, verbatim: {prompt}");
    assert!(prompt.contains("Count the files"), "what is expected: {prompt}");
    assert!(prompt.contains("codevalanche-report") && prompt.contains("\"result\""), "it is asked for a result: {prompt}");
    for leaked in ["639", "I counted them", "Counted the files in data/: 639."] {
        assert!(!prompt.contains(leaked), "the candidate's answer must not reach the verifier ({leaked}): {prompt}");
    }
    let project = missions.store.project(WS).unwrap().unwrap();
    let record = &project.settings.verifiers[verifier["id"].as_str().unwrap()];
    assert_eq!(record["of"], json!(candidate.agent_id));
    assert_eq!(record["requirementRev"], json!(candidate.requirement_rev));
    assert_eq!(record["model"], "codex:gpt-6-luna");
    assert_eq!(record["candidateModel"], "claude:claude-sonnet-5-5");
    // D2-1: the owner sees it as the verifier of its agent.
    let view = crate::views::overview(&project, &missions.store.agents(WS).unwrap(), false);
    let task = |id: &str| view["tasks"].as_array().unwrap().iter().find(|t| t["threadId"] == id).unwrap().clone();
    assert_eq!(task(verifier["id"].as_str().unwrap())["verifierOf"], json!({"threadId": candidate.agent_id, "title": "Count the files"}));
    assert!(task(&candidate.agent_id).get("verifierOf").is_none());
    // The same call again starts nothing new.
    let again = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    assert_eq!(again["agent"]["id"], verifier["id"]);
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2);
}

// D2.1, n10_d2_02: another model, named; the same model on another
// connection is the same model.
#[test]
fn n10_d2_02_the_verifier_needs_another_model_than_the_candidate() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    for model in ["claude:claude-sonnet-5-5", "anthropic:claude-sonnet-5-5", "Sonnet 5.5 (API)"] {
        let same = start_verifier(&missions, &format!("call_{model}"), &candidate.agent_id, model);
        assert_eq!(same["ok"], false, "{model}: {same}");
        assert_eq!(same["code"], "same_model", "{same}");
    }
    let none = tools::call(&missions, WS, "call_none", "missions_start_verifier", &args(json!({"agent": candidate.agent_id})));
    assert_eq!(none["ok"], false, "the model is required: {none}");
    let unknown = start_verifier(&missions, "call_unknown", &candidate.agent_id, "no-such-model");
    assert_eq!(unknown["ok"], false, "{unknown}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 1, "nothing started");
    assert!(missions.store.project(WS).unwrap().unwrap().settings.verifiers.is_empty());
}

#[test]
fn team_verifier_refuses_ordinary_launch_and_other_workspaces() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let agent = counted(&missions, &fake);
    let before = fake.w().started.len();
    let other = "ws_venus";
    missions.on_coordinator_turn(CoordinatorTurn {
        workspace_id: other.into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_venus".into(),
        run_id: "run_venus".into(),
        model_id: Some("codex:gpt-6-luna".into()),
        words: "Check Venus.".into(),
        by_missions: false,
    }).unwrap();
    let ordinary = json!({"title":"Build","instructions":"Work on Venus."});
    let review = json!({"title":"Review","instructions":"Check Venus.","readOnly":true});
    for (call, payload) in [
        ("member", json!({"agents":[ordinary, review]})),
        ("batch", json!({"readOnly":true,"agents":[ordinary]})),
        ("malformed", json!({"agents":[{"title":"Review","instructions":"Check Venus.","readOnly":"true"}]})),
    ] {
        let input = args(payload);
        let reply = tools::call_in_run(&missions, other, Some("run_venus"), call, "missions_start_agents", &input);
        assert_eq!(reply["ok"], false, "unsupported launch: {call}");
        assert_eq!(reply["code"], "verifier_read_only_unavailable");
        let batch = tools::call_in_batch(&missions, other, "wake_venus", "run_venus", call, "missions_start_agents", &input);
        assert_eq!(batch, reply);
    }
    let foreign = tools::call_in_run(&missions, other, Some("run_venus"), "foreign", "missions_start_verifier",
        &args(json!({"agent":agent.agent_id,"model":"gpt-6-luna","readOnly":true})));
    assert_eq!(foreign["ok"], false);
    assert!(!foreign.to_string().contains("639"));
    assert!(!foreign.to_string().contains("Count the files"));
    assert_eq!(fake.w().started.len(), before);
    assert!(missions.store.agents(other).unwrap().is_empty());
    assert!(missions.store.project(other).unwrap().unwrap().settings.verifiers.is_empty());
    assert_eq!(missions.store.agents(WS).unwrap().len(), 1);
    let allowed = tools::call(&missions, other, "normal", "missions_start_agents", &args(json!({"agents":[ordinary]})));
    assert_eq!(allowed["ok"], true, "{allowed}");
    let venus = missions.store.agents(other).unwrap();
    assert_eq!(venus.len(), 1);
    assert_eq!(venus[0].instructions, "Work on Venus.");
    assert!(missions.store.project(other).unwrap().unwrap().settings.agent_targets.is_empty());
}

#[test]
fn team_verifier_read_only_is_explicit_and_never_falls_back_to_another_tool() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let agent = counted(&missions, &fake);
    let verify = |call: &str, model: &str, read: Value| tools::call(&missions, WS, call, "missions_start_verifier",
        &args(json!({"agent":agent.agent_id,"model":model,"readOnly":read})));
    for (call, model, flag) in [
        ("call_c", "gpt-6-luna", json!(true)),
        ("other", "claude:claude-sonnet-5-5", json!(true)),
        ("ambiguous", "gpt-6-luna", json!("true")),
    ] {
        let refused = verify(call, model, flag);
        assert_eq!(refused["ok"], false, "{refused}");
        if call == "other" {
            assert_eq!(refused["code"], "verifier_read_only_unavailable");
        }
        assert_eq!(missions.store.agents(WS).unwrap().len(), 1);
    }
    let started = verify("read", "gpt-6-luna", json!(true));
    assert_eq!(started["ok"], true, "{started}");
    assert_eq!(started["agent"]["readOnly"], true);
    assert_eq!(verify("read", "gpt-6-luna", json!(false))["ok"], false);
    let project = missions.store.project(WS).unwrap().unwrap();
    let verifier_id = started["agent"]["id"].as_str().unwrap();
    assert_eq!(project.settings.verifiers[verifier_id]["readOnly"], true);
    // F08: shown with the access it really has, beside an agent that has the project's.
    let tasks = crate::views::overview(&project, &missions.store.agents(WS).unwrap(), false)["tasks"].clone();
    let access = |id: &str| tasks.as_array().unwrap().iter().find(|t| t["assignmentId"] == id).unwrap()["access"].clone();
    assert_eq!(access(verifier_id), "readOnly");
    assert_eq!(access(&agent.agent_id), crate::views::agents_access(&project));
    let conversation = started["agent"]["conversationId"].as_str().unwrap();
    let mut delegated = json!({
        "selectedModelId":started["agent"]["model"],
        "modelChoice":{"harnessId":"codex"},
        "executionContext":{"additionalFolderPaths":["C:/Test"]},
        "nativePermission":{"value":":danger-full-access"}
    });
    let regular = delegated.clone();
    missions.limit_verifier(&project, &agent.conversation_id, &mut delegated).unwrap();
    assert_eq!(delegated, regular, "ordinary agent keeps the project policy");
    missions.limit_verifier(&project, conversation, &mut delegated).unwrap();
    assert_eq!(delegated["nativePermission"]["native"]["permissions"], ":read-only");
    assert_eq!(delegated["coordinatorAccess"], "verify");
    assert!(delegated.get("executionContext").is_none());
    assert!(delegated.get("coordinatorTurn").is_none());
    let mut retry = regular.clone();
    retry["modelChoice"]["harnessId"] = json!("claude-code");
    assert!(missions.limit_verifier(&project, conversation, &mut retry).is_err());
    retry = regular.clone();
    retry["selectedModelId"] = json!("different-model");
    assert!(missions.limit_verifier(&project, conversation, &mut retry).is_err());
    let mut follow_up = regular.clone();
    missions.limit_verifier(&missions.store.project(WS).unwrap().unwrap(), conversation, &mut follow_up).unwrap();
    assert_eq!(follow_up, delegated);
    assert!(missions.limit_verifier(&project, "unknown", &mut retry).is_err());
    let catalog: Value = serde_json::from_str(include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    let tool = catalog["missions"].as_array().unwrap().iter().find(|t| t["name"] == "missions_start_verifier").unwrap();
    assert!(tool["description"].as_str().unwrap().contains("readOnly=true"));
    assert_eq!(tool["inputSchema"]["properties"]["readOnly"]["type"], "boolean");
    let prompt = prompt_of(&fake, conversation);
    assert!(prompt.contains("Count the files"));
    assert!(!prompt.contains("639"));
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2);
}

// D2.4, n10_d2_06: a verifier is not verified and gets no verifier.
#[test]
fn n10_d2_06_a_verifier_is_never_verified_and_never_gets_a_verifier() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    let verifier = answer["agent"]["id"].as_str().unwrap().to_owned();
    let run = missions.store.agent(&verifier).unwrap().unwrap().run_id.unwrap();
    fake.set(&run, Phase::Finished, "```codevalanche-report\n{\"status\": \"done\", \"result\": \"795\"}\n```", 3);
    missions.tick(WS).unwrap();
    let check = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": verifier, "outcome": "passed", "note": "Read it."})));
    assert_eq!((check["ok"].as_bool(), check["code"].as_str()), (Some(false), Some("is_verifier")), "{check}");
    let nested = start_verifier(&missions, "call_vv", &verifier, "claude:claude-sonnet-5-5");
    assert_eq!((nested["ok"].as_bool(), nested["code"].as_str()), (Some(false), Some("is_verifier")), "{nested}");
    assert!(missions.store.project(WS).unwrap().unwrap().settings.agent_checks.get(&verifier).is_none(), "no check recorded");
}

// D2.3, n10_d2_08: every message the candidate got, in the order it got
// them; the app's own prompts are not part of the task.
#[test]
fn n10_d2_08_later_messages_reach_the_verifier_in_delivery_order() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    // Without the chat (it cannot be read), the delivered messages say it.
    for (call, message, mode) in [("m1", "Count the hidden files too.", "queue"), ("m2", "Leave out data/tmp.", "correction")] {
        let sent = tools::call(&missions, WS, call, "missions_message_agent", &args(json!({"agent": candidate.agent_id, "message": message, "mode": mode})));
        assert_eq!(sent["ok"], true, "{sent}");
        let run = missions.store.agent(&candidate.agent_id).unwrap().unwrap().run_id.unwrap();
        let seq = fake.w().runs.get(&run).map_or(1, |o| o.seq + 1);
        fake.set(&run, Phase::Finished, COUNTED, seq);
        missions.tick(WS).unwrap();
    }
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    let prompt = prompt_of(&fake, answer["agent"]["conversationId"].as_str().unwrap());
    let at = |needle: &str| prompt.find(needle).unwrap_or_else(|| panic!("{needle} missing: {prompt}"));
    assert!(at("Count the files in data/") < at("Count the hidden files too.") && at("Count the hidden files too.") < at("Leave out data/tmp."));

    // With the chat: the owner's own words in the agent's chat count too;
    // a restart's or a usage-limit resume's line and the status check are the
    // app's, not the task's.
    fake.w().chats.insert(candidate.conversation_id.clone(), vec![
        row("user", "Count the files in data/ and give the number."),
        row("assistant", COUNTED),
        row("user", text::NUDGE),
        row("user", "Count the hidden files too."),
        row("assistant", "Agent coordination message: the other agent says hi"),
        row("user", &format!("{}\n\nNew message(s) from the project's coordinator:\n\nCorrection:\nLeave out data/tmp.", text::RESTART_PROMPT)),
        row("user", "Owner here: only .csv files."),
        row("user", &format!("{}\n\nNew message(s) from the project's coordinator:\n\nCorrection:\nKeep data/old too.", text::LIMIT_RESUME_PROMPT)),
    ]);
    let answer = start_verifier(&missions, "call_v2", &candidate.agent_id, "gpt-6-luna");
    let prompt = prompt_of(&fake, answer["agent"]["conversationId"].as_str().unwrap());
    let at = |needle: &str| prompt.find(needle).unwrap_or_else(|| panic!("{needle} missing: {prompt}"));
    assert!(at("Count the hidden files too.") < at("Leave out data/tmp.") && at("Leave out data/tmp.") < at("Owner here: only .csv files."));
    assert!(at("Owner here: only .csv files.") < at("Keep data/old too."), "a resume after the usage limit keeps what follows its line");
    for app in [text::NUDGE, text::RESTART_PROMPT, text::LIMIT_RESUME_PROMPT, "the other agent says hi"] {
        assert!(!prompt.contains(app), "{app}: {prompt}");
    }
}

// D2.2, n10_d2_10: in a Git project the verifier gets its own checkout from
// where the candidate started; without Git it shares the project folder.
#[test]
fn n10_d2_10_the_verifier_starts_where_the_candidate_started() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    let id = candidate.agent_id.clone();
    missions.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(id, json!({"base": {"branch": "main", "sha": "0123abcd"}}));
        Ok(())
    }).unwrap();
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    let conversation = answer["agent"]["conversationId"].as_str().unwrap().to_owned();
    assert_eq!(fake.w().worktree_starts, vec![(conversation.clone(), "0123abcd".to_owned())]);
    let record = missions.store.project(WS).unwrap().unwrap().settings.verifiers[answer["agent"]["id"].as_str().unwrap()].clone();
    assert_eq!((record["startPoint"].as_str(), record["sharedFolder"].as_bool()), (Some("0123abcd"), Some(false)));

    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = false;
    let candidate = counted(&missions, &fake);
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(fake.w().worktree_starts.is_empty() && fake.w().worktrees.is_empty(), "no checkout without Git");
    let record = missions.store.project(WS).unwrap().unwrap().settings.verifiers[answer["agent"]["id"].as_str().unwrap()].clone();
    assert_eq!(record["sharedFolder"], true);
}

// D2-2, n10_d2_11: the verifier is an agent like any other. Since B2-limita2
// (decision 3A) there is no agent limit, so it starts at once next to others.
#[test]
fn n10_d2_11_the_verifier_starts_at_once_without_an_agent_limit() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    assert_eq!(start(&missions, "call_more", 3)["ok"], true);
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    assert_eq!(answer["agent"]["state"], "working", "{answer}");
}

// D2.9: the coordinator has the tool and is told when to use it.
#[test]
fn n10_d2_coordinator_has_the_tool_and_knows_when_to_use_it() {
    assert!(tools::NAMES.contains(&"missions_start_verifier"));
    let catalog: Value = serde_json::from_str(include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    let listed: Vec<&str> = catalog["missions"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).collect();
    assert_eq!(listed, tools::NAMES.to_vec(), "the catalog lists the same tools in the same order");
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let playbook = text::playbook(&missions.store.project(WS).unwrap().unwrap(), true);
    assert!(playbook.contains("missions_start_verifier") && playbook.contains("another model"), "{playbook}");
}

// ---- D2.5–D2.8: the two results compared (check kind cross).

fn report(result: &str) -> String {
    format!("Done.\n\n```codevalanche-report\n{{\"status\": \"done\", \"summary\": \"Counted.\", \"result\": {}}}\n```\n", serde_json::to_string(result).unwrap())
}

/// The candidate counted `candidate`; its verifier on GPT counted `verifier`.
fn compared(dir: &tempfile::TempDir, candidate_says: &str, verifier_says: &str) -> (Missions, Fake, Agent, String) {
    let (missions, fake) = setup(dir);
    let candidate = counted(&missions, &fake);
    if candidate_says != "639" {
        let (run, says) = (candidate.run_id.clone().unwrap(), candidate_says.to_owned());
        missions.store.transaction(move |c, _| {
            c.execute("UPDATE missions_turns SET report_json = json_set(COALESCE(report_json, '{}'), '$.result', ?2) WHERE run_id = ?1", rusqlite::params![run, says])?;
            Ok(())
        }).unwrap();
    }
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    let verifier = answer["agent"]["id"].as_str().unwrap().to_owned();
    let run = missions.store.agent(&verifier).unwrap().unwrap().run_id.unwrap();
    fake.set(&run, Phase::Finished, &report(verifier_says), 3);
    missions.tick(WS).unwrap();
    (missions, fake, candidate, verifier)
}

fn cross(missions: &Missions, agent: &str, check: Value) -> Value {
    tools::call(missions, WS, "c_cross", "missions_verify_agent", &args(json!({"agent": agent, "outcome": "passed",
        "note": "Compared with the verifier.", "covers": "The number of files in data/.", "check": check})))
}

// Proba 14: 639 against 795 never passes; the answer names both values.
#[test]
fn n10_p14_two_models_that_disagree_do_not_pass() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, candidate, verifier) = compared(&dir, "639", "795");
    let answer = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier}));
    assert_eq!((answer["ok"].as_bool(), answer["code"].as_str()), (Some(false), Some("results_differ")), "{answer}");
    let error = answer["error"].as_str().unwrap();
    assert!(error.contains("639") && error.contains("795"), "{error}");
    assert!(missions.store.agent_checks(WS, &candidate.agent_id).unwrap().is_empty(), "nothing recorded");
}

#[test]
fn n10_d2_03_equal_results_pass_as_agreement_never_as_correct() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, candidate, verifier) = compared(&dir, "795", "795");
    let answer = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier}));
    assert_eq!(answer["ok"], true, "{answer}");
    let rows = missions.store.agent_checks(WS, &candidate.agent_id).unwrap();
    let evidence = rows.last().and_then(|r| r.evidence.clone()).expect("evidence");
    assert_eq!(rows.last().unwrap().outcome, "passed");
    assert_eq!((evidence["text"].as_str(), evidence["textKey"].as_str()), (Some("agreement between two models"), Some("missions.evidence.crossAgreement")));
    assert!(!evidence.to_string().to_lowercase().contains("correct"), "{evidence}");
    assert_eq!((evidence["candidateResult"].as_str(), evidence["verifierResult"].as_str()), (Some("795"), Some("795")));
    assert_eq!((evidence["candidateModel"].as_str(), evidence["verifierModel"].as_str()), (Some("claude:claude-sonnet-5-5"), Some("codex:gpt-6-luna")));
    assert_eq!(evidence["verifier"], json!(verifier));
    assert!(evidence["candidateRunId"].is_string() && evidence["verifierRunId"].is_string() && evidence["candidateRunId"] != evidence["verifierRunId"], "{evidence}");
    assert_eq!(evidence["sharedFolder"], false, "a Git project: the verifier had its own checkout");
}

#[test]
fn n10_d2_04_numbers_compare_with_a_tolerance() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, candidate, verifier) = compared(&dir, "795", "795.0");
    let exact = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier}));
    assert_eq!(exact["code"], "results_differ", "as text 795 is not 795.0: {exact}");
    let number = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier, "compare": "number"}));
    assert_eq!(number["ok"], true, "{number}");

    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, candidate, verifier) = compared(&dir, "795", "796");
    let strict = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier, "compare": "number", "tolerance": 0}));
    assert_eq!(strict["code"], "results_differ", "{strict}");
    let loose = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier, "compare": "number", "tolerance": 1}));
    assert_eq!(loose["ok"], true, "{loose}");
}

#[test]
fn n10_d2_05_a_missing_result_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    let verifier = answer["agent"]["id"].as_str().unwrap().to_owned();
    let run = missions.store.agent(&verifier).unwrap().unwrap().run_id.unwrap();
    fake.set(&run, Phase::Finished, "I think there are about 800.", 3);
    missions.tick(WS).unwrap();
    let answer = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier}));
    assert_eq!(answer["code"], "result_missing", "{answer}");
    let none = cross(&missions, &candidate.agent_id, json!({"kind": "cross"}));
    assert_eq!(none["code"], "verifier_missing", "{none}");
}

#[test]
fn n10_d2_07_a_verifier_of_an_older_request_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, candidate, verifier) = compared(&dir, "639", "639");
    let sent = tools::call(&missions, WS, "m1", "missions_message_agent", &args(json!({"agent": candidate.agent_id, "message": "Count data/archive too."})));
    assert_eq!(sent["ok"], true, "{sent}");
    let run = missions.store.agent(&candidate.agent_id).unwrap().unwrap().run_id.unwrap();
    let seq = fake.w().runs.get(&run).map_or(1, |o| o.seq + 1);
    fake.set(&run, Phase::Finished, COUNTED, seq);
    missions.tick(WS).unwrap();
    let answer = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier}));
    assert_eq!(answer["code"], "verifier_outdated", "{answer}");
}

#[test]
fn n10_d2_09_a_result_that_is_not_a_number_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, candidate, verifier) = compared(&dir, "639", "multe");
    let answer = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier, "compare": "number"}));
    assert_eq!(answer["code"], "not_a_number", "{answer}");
}

#[test]
fn n10_d2_only_its_own_finished_verifier_counts() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    let answer = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    let verifier = answer["agent"]["id"].as_str().unwrap().to_owned();
    let working = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": verifier}));
    assert_eq!(working["code"], "verifier_not_done", "{working}");
    let other = start(&missions, "call_other", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    let stranger = cross(&missions, &candidate.agent_id, json!({"kind": "cross", "verifier": other}));
    assert_eq!(stranger["code"], "not_its_verifier", "{stranger}");
}

// SOL-G P14 (integrator, 15 Nov 2026): the Coordinator's own count never
// overrides the agent's report. The agent's report says its tests passed
// 639; a check that says it ran 795 is refused and names both; 639 passes.
#[test]
fn n10_p14_a_count_the_coordinator_claims_against_the_agents_report_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let tested = "Done.\n\n```codevalanche-report\n{\"status\": \"done\", \"summary\": \"Ran the tests.\", \"result\": \"639\", \"tests\": [{\"cmd\": \"cargo test\", \"passed\": 639}]}\n```\n";
    fake.set("run_1", Phase::Finished, &format!("Ran cargo test: 639 passed; 0 failed.\n\n{tested}"), 3);
    missions.tick(WS).unwrap();
    let id = missions.store.agents(WS).unwrap().remove(0).agent_id;
    let claim = |tests: u64| tools::call(&missions, WS, &format!("v{tests}"), "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed",
        "tests": tests, "note": format!("Ran cargo test: {tests} passed."), "covers": "The tests pass.", "check": {"kind": "read"}})));
    let wrong = claim(795);
    assert_eq!((wrong["ok"].as_bool(), wrong["code"].as_str()), (Some(false), Some("results_differ")), "{wrong}");
    let error = wrong["error"].as_str().unwrap();
    assert!(error.contains("639") && error.contains("795"), "{error}");
    let right = claim(639);
    assert_eq!(right["ok"], true, "{right}");
}

// RV3 D2 F1: the agent's result is a count of something else (42 invoices);
// the Coordinator ran 795 tests. Nothing contradicts the agent's report.
#[test]
fn n10_p14_a_result_that_is_not_a_test_count_is_not_compared_with_tests() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, &format!("There are 42 invoices in the folder. Ran cargo test: 795 passed.\n\n{}", report("42")), 3);
    missions.tick(WS).unwrap();
    let id = missions.store.agents(WS).unwrap().remove(0).agent_id;
    let answer = tools::call(&missions, WS, "v795", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed",
        "tests": 795, "note": "Ran cargo test: 795 passed; read the count.", "covers": "The count and the tests.", "check": {"kind": "read"}})));
    assert_eq!(answer["ok"], true, "{answer}");
}

// Several test commands in the report: the Coordinator may give one of them
// or their total; anything else is refused.
#[test]
fn n10_p14_several_test_commands_count_alone_or_together() {
    let claim = |tests: u64| {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        start(&missions, "call_1", 1);
        fake.set("run_coord_1", Phase::Finished, "", 1);
        let tested = "Done.\n\n```codevalanche-report\n{\"status\": \"done\", \"tests\": [\"cargo fmt --check\", {\"cmd\": \"cargo test\", \"passed\": 600}, {\"cmd\": \"npm test\", \"passed\": 39, \"ok\": true}]}\n```\n";
        fake.set("run_1", Phase::Finished, tested, 3);
        missions.tick(WS).unwrap();
        let id = missions.store.agents(WS).unwrap().remove(0).agent_id;
        tools::call(&missions, WS, "v1", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed",
            "tests": tests, "note": format!("Ran the tests: {tests} passed."), "covers": "The tests pass.", "check": {"kind": "read"}})))
    };
    let wrong = claim(640);
    assert_eq!(wrong["code"], "results_differ", "{wrong}");
    assert!(wrong["error"].as_str().unwrap().contains("639"), "{wrong}");
    for right in [600, 39, 639] {
        let answer = claim(right);
        assert_eq!(answer["ok"], true, "{right}: {answer}");
    }
}

#[test]
fn receipt22_cross_cannot_reuse_a_verifier_from_an_earlier_attempt() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, candidate, verifier) = compared(&dir, "639", "639");
    let later = missions.on_agent_turn_started(WS, &candidate.conversation_id, "new-count", crate::turns::TurnOrigin::Coordinator, None).unwrap();
    assert_eq!(later.requirement_rev, candidate.requirement_rev);
    missions.store.update_agent(&candidate.agent_id, None, |a| {
        a.run_id = Some("new-count".into());
        a.state = AgentState::Idle;
        Ok(())
    }).unwrap();
    fake.set("new-count", Phase::Finished, COUNTED, 4);
    missions.on_agent_turn_finished(WS, &candidate.conversation_id, "new-count", crate::turns::TurnEnd::Finished, COUNTED, None, None, None, json!({})).unwrap();
    let answer = cross(&missions, &candidate.agent_id, json!({"kind":"cross","verifier":verifier}));
    assert_eq!(answer["code"], "verifier_outdated", "{answer}");
    assert!(missions.store.agent_checks(WS, &candidate.agent_id).unwrap().is_empty());
}

#[test]
fn receipt22_a_partial_verifier_is_not_independent_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _, candidate, verifier) = compared(&dir, "639", "639");
    let id = verifier.clone();
    missions.store.transaction(move |conn, _| {
        conn.execute("UPDATE missions_turns SET report_json = json_set(report_json, '$.status', 'partial') WHERE agent_id = ?1", [id])?;
        Ok(())
    }).unwrap();
    let answer = cross(&missions, &candidate.agent_id, json!({"kind":"cross","verifier":verifier}));
    assert_eq!(answer["code"], "verifier_not_done", "{answer}");
    assert!(missions.store.agent_checks(WS, &candidate.agent_id).unwrap().is_empty());
}

/// A verifier is never checked itself, so an agent told to start after it
/// would wait for a pass that cannot come: the call is refused and says so.
#[test]
fn n10_d2_no_agent_waits_for_a_verifier() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let candidate = counted(&missions, &fake);
    let verifier = start_verifier(&missions, "call_v", &candidate.agent_id, "gpt-6-luna");
    assert_eq!(verifier["ok"], true, "{verifier}");
    let before = missions.store.agents(WS).unwrap().len();
    let answer = tools::call(&missions, WS, "call_after", "missions_start_agents", &args(json!({"agents": [
        {"title": "Write it down", "instructions": "Write the number down.", "after": [verifier["agent"]["id"]]}
    ]})));
    assert_eq!(answer["code"], "is_verifier", "{answer}");
    assert!(answer["error"].as_str().unwrap().contains("nothing can start after it"), "{answer}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), before, "nothing was started");
}

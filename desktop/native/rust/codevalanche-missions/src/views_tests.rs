use super::*;
include!("views/attention_list_tests.rs");
#[test]
fn attention_label_counts_scalars() {
    let mut agent = waiting_agent();
    agent.title = "🟦".repeat(attention_limits::ITEM_LABEL_SCALARS + 1);
    assert_eq!(attention_item(&agent, None)["label"], "🟦".repeat(attention_limits::ITEM_LABEL_SCALARS));
}
#[test]
fn iso_is_rfc3339_utc() {
    assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso(1_762_171_234_567), "2025-11-03T12:00:34.567Z");
}

#[test]
fn attention_discovery_uses_the_canonical_studio_path_and_scoped_query() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = crate::engine_tests::setup(&dir);
    let mut project = missions.store.project(crate::engine_tests::WS).unwrap().unwrap();
    project.workspace_id = "cws_01234567-89ab-4cde-8fab-0123456789ab".into();
    project.coordinator_conversation_id = "cwc_ș +?#".into();
    let urls = discovery(&project, &[]);
    let path = "/api/codevalanche/workspaces/cws_01234567-89ab-4cde-8fab-0123456789ab/projects/attention";
    assert_eq!(urls["readUrl"], format!("{path}?conversationId=cwc_%C8%99%20%2B%3F%23"));
    assert_eq!(urls["streamUrl"], format!("{path}/stream?conversationId=cwc_%C8%99%20%2B%3F%23"));
    assert_eq!(urls["conversationId"], project.coordinator_conversation_id);
    assert_eq!(urls["workspaceId"], project.workspace_id);
}

pub(super) fn waiting_agent() -> Agent {
    Agent {
        agent_id: "agent_1".into(),
        workspace_id: "ws1".into(),
        conversation_id: "cwc_a".into(),
        title: "Tests".into(),
        instructions: String::new(),
        state: AgentState::Waiting,
        run_id: Some("run_a".into()),
        worktree_path: None,
        waiting_reason: Some("approval".into()),
        last_answer: None,
        unread: true,
        restarts: 0,
        nudged_at_ms: None,
        observed_seq: 0,
        last_activity_at_ms: None,
        revision: 1,
        created_at_ms: 0,
        updated_at_ms: 0,
        requirement_rev: 1,
        expected: None,
    }
}

#[test]
fn overview_library_settings_and_attention_agree_on_the_same_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = crate::engine_tests::setup(&dir);
    let workspace = crate::engine_tests::WS;
    let project = missions.set_settings(workspace, 0, &json!({"nudgeAfterSeconds": 120})).unwrap();
    let waiting = waiting_agent();
    let finished = Agent {
        agent_id: "agent_2".into(),
        conversation_id: "cwc_b".into(),
        state: AgentState::Idle,
        waiting_reason: None,
        last_answer: Some("Exact result".into()),
        revision: 3,
        ..waiting.clone()
    };
    let agents = [waiting, finished];

    let overview = overview(&project, &agents, false);
    assert_eq!(overview["coordinatorConversationId"], "cwc_coord");
    assert_eq!(overview["summary"]["counts"]["waiting"], 1);
    assert_eq!(overview["threads"][0]["parentThreadId"], COORDINATOR_THREAD);
    assert_eq!(overview["tasks"][0]["state"], "waiting_on_you");
    assert_eq!(overview["tasks"][1]["assignmentId"], "agent_2");
    assert_eq!(overview["tasks"][1]["taskRevision"], 3);
    assert_eq!(overview["tasks"][1]["summary"], "Exact result");
    let state = public_state(&project, &agents, false);
    assert_eq!(state["project"]["settings"]["revision"], 1);
    assert_eq!(state["project"]["settings"]["nudgeAfterSeconds"], 120);
    assert!(state["project"]["settings"].get("maxParallel").is_none(), "B2-limita2: no agent limit in the settings");
    assert_eq!(library(&agents)["items"], json!([{
        "id": "result:agent_2", "label": "Tests", "kind": "result", "threadId": "agent_2",
        "conversationId": "cwc_b", "createdAt": "1970-01-01T00:00:00.000Z"
    }]));

    let attention = attention(&project, &agents, &|a| Some(format!("posted:{}", a.agent_id)), &|_| None);
    assert_eq!(attention["blocks"].as_array().unwrap().len(), 1);
    assert_eq!(attention["blocks"][0]["messageId"], "posted:agent_1");
    assert_eq!(attention["blocks"][0]["conversationId"], overview["coordinatorConversationId"]);
    assert_eq!(attention["materializationRevision"], state["revision"]);
}

fn approval(command: &str, cwd: &str) -> Vec<Value> {
    vec![
        json!({"seq": 3, "kind": "run.started", "runId": "run_a", "payload": {}}),
        json!({"seq": 7, "kind": "approval.requested", "runId": "run_a", "payload": {"approvalId": "ap_1", "scope": "command",
            "nativeRequest": {"harnessId": "claude-code", "method": "Bash", "commandPreview": command, "cwd": cwd}}}),
    ]
}

#[test]
fn an_approval_card_is_classified_like_node() {
    let state = json!({"runId": "run_a", "pendingApprovalIds": ["ap_1"]});
    let same = |s: &str| s.to_owned();
    let (seq, card) = request_card(&approval("npm test", "/w/shop"), &state, "/w/shop", &same).unwrap();
    assert_eq!(seq, 7);
    assert_eq!(card, json!({"kind": "approval", "runId": "run_a", "approvalId": "ap_1", "scope": "command", "command": "npm test",
        "cwd": "/w/shop", "complete": true, "risk": "benign"}));
    let risk = |command: &str, cwd: &str| request_card(&approval(command, cwd), &state, "/w/shop", &same).unwrap().1["risk"].clone();
    assert_eq!(risk("rm -rf build", "/w/shop/src"), "risky");
    assert_eq!(risk("npm test", "/w/other"), "outside_project");
    assert_eq!(risk("npm test", "/w/shop/../other"), "outside_project");
    assert_eq!(risk("cat …", "/w/shop"), "unknown");
    let secret = |s: &str| s.replace("sk-123", "[REDACTED]");
    let (_, card) = request_card(&approval("curl -H sk-123", "/w/shop"), &state, "/w/shop", &secret).unwrap();
    assert_eq!((card["command"].as_str(), card["complete"].as_bool()), (Some("curl -H [REDACTED]"), Some(false)));
    assert!(request_card(&approval("npm test", "/w/shop"), &json!({"runId": "run_a", "pendingApprovalIds": []}), "/w/shop", &same).is_none(),
        "an answered approval has no card");
}

/// F06-D5: a turn that asks for several approvals at once waits on each of them.
#[test]
fn every_pending_approval_of_a_turn_has_its_own_card_and_item() {
    let same = |s: &str| s.to_owned();
    let ask = |seq: u64, id: &str| json!({"seq": seq, "kind": "approval.requested", "runId": "run_a", "payload": {"approvalId": id, "scope": "terminal.exec",
        "nativeRequest": {"harnessId": "codex", "method": "item/commandExecution/requestApproval", "commandPreview": format!("npm run {id}"), "cwd": "/w"}}});
    let events = vec![ask(3, "a"), ask(4, "b"), ask(5, "c")];
    let state = |pending: Value| json!({"runId": "run_a", "pendingApprovalIds": pending});
    let ids = |pending: Value| request_cards(&events, &state(pending), "/w", &same)
        .map(|cards| cards.iter().map(|(seq, card)| (*seq, card["approvalId"].as_str().unwrap().to_owned())).collect::<Vec<_>>());
    assert_eq!(ids(json!(["c", "a"])), Some(vec![(3, "a".into()), (5, "c".into())]), "the oldest first");
    assert_eq!(ids(json!([])), Some(vec![]), "nothing waits");
    assert_eq!(ids(json!(["a", "lost"])), None, "one of them cannot be shown: what waits is not known");

    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = crate::engine_tests::setup(&dir);
    let project = missions.store.project(crate::engine_tests::WS).unwrap().unwrap();
    let view = attention(&project, &[waiting_agent()], &|_| Some("posted".into()), &|_| request_cards(&events, &state(json!(["a", "b"])), "/w", &same));
    let items = view["blocks"][0]["items"].as_array().unwrap();
    assert_eq!(items.iter().map(|i| i["request"]["approvalId"].as_str().unwrap()).collect::<Vec<_>>(), ["a", "b"]);
    assert_ne!(items[0]["itemId"], items[1]["itemId"]);
}

#[test]
fn a_question_card_carries_its_choices_and_the_item_names_its_event() {
    let events = vec![json!({"seq": 9, "kind": "user_question.requested", "runId": "run_a", "payload": {"requestId": "q_1",
        "expiresAt": "2026-11-03T12:00:00.000Z",
        "questions": [{"id": "q", "prompt": "Which database?", "multiSelect": false, "allowOther": true,
            "options": [{"id": "a", "label": "SQLite"}, {"id": "b", "label": "Postgres", "description": "Server"}]}]}})];
    let state = json!({"runId": "run_a", "pendingUserQuestion": {"status": "waiting", "requestId": "q_1"}});
    let card = request_card(&events, &state, "/w", &|s: &str| s.to_owned()).unwrap();
    assert_eq!(card.1["kind"], "question");
    assert_eq!(card.1["questions"][0]["options"][1], json!({"id": "b", "label": "Postgres", "description": "Server"}));
    assert_eq!(card.1["complete"], true);
    let item = attention_item(&waiting_agent(), Some(&card));
    assert_eq!((item["requestRevision"].as_u64(), item["requestEventRef"].as_str()), (Some(9), Some("native-request:run_a:9")));
    assert_eq!(item["request"]["requestId"], "q_1");
    let plain = attention_item(&waiting_agent(), None);
    assert!(plain.get("request").is_none() && plain["requestRevision"] == 1);
    let answered = json!({"runId": "run_a", "pendingUserQuestion": {"status": "answered", "requestId": "q_1"}});
    assert!(request_card(&events, &answered, "/w", &|s: &str| s.to_owned()).is_none());
}

#[test]
fn two_questions_asked_at_once_are_two_cards_the_oldest_first() {
    let asked = |seq: u64, id: &str| json!({"seq": seq, "kind": "user_question.requested", "runId": "run_a", "payload": {"requestId": id,
        "questions": [{"id": "q", "prompt": format!("Prompt of {id}"), "options": [{"id": "a", "label": "Yes"}]}]}});
    let events = vec![asked(9, "q_1"), asked(10, "q_2")];
    let of = |state: Value| -> Vec<(u64, String)> {
        let cards = request_cards(&events, &state, "/w", &|s: &str| s.to_owned()).unwrap();
        cards.iter().map(|(seq, card)| (*seq, card["requestId"].as_str().unwrap().to_owned())).collect()
    };
    let state = |first: &str, id: &str, queued: Value| json!({"runId": "run_a", "pendingUserQuestion": {"status": first, "requestId": id}, "queuedUserQuestions": queued});
    assert_eq!(of(state("waiting", "q_1", json!([{"status": "waiting", "requestId": "q_2"}]))), [(9, "q_1".to_owned()), (10, "q_2".to_owned())]);
    assert_eq!(of(state("waiting", "q_2", json!([{"status": "answered", "requestId": "q_1"}]))), [(10, "q_2".to_owned())], "an answered one is not asked again");
}

/// The app refuses the whole view for one empty prompt (`ProjectsAttentionViewSchema`).
#[test]
fn an_unworded_question_never_reaches_the_attention_view_empty() {
    let of = |card: Value| attention_item(&waiting_agent(), Some(&(7, card)));
    let question = |prompt: &str| of(json!({"kind": "question", "questions": [{"id": "q", "prompt": prompt}]}));
    assert!(question("").get("request").is_none(), "the item stays and opens the agent's chat");
    assert_eq!(question("")["agentId"], question("Pick")["agentId"]);
    assert_eq!(question("Pick")["request"]["questions"][0]["prompt"], "Pick");
    assert_eq!(of(json!({"kind": "approval"}))["request"]["kind"], "approval");
}

/// n10 V5: an MCP server's own form waits on the owner as its own kind,
/// named by its server, so the coordinator never reads it as a question.
#[test]
fn n10_v5_an_mcp_form_waits_as_an_elicitation_named_by_its_server() {
    let events = vec![json!({"seq": 4, "kind": "user_question.requested", "runId": "run_a", "ts": "2026-11-15T16:00:00.000Z", "payload": {"requestId": "codex_elicitation_7",
        "questions": [{"id": "question_1", "prompt": "Which repository?", "options": []}],
        "elicitation": {"requestId": "codex_elicitation_7", "serverName": "github", "mode": "form", "message": "Which repository?", "fields": []}}})];
    let state = json!({"runId": "run_a", "pendingUserQuestion": {"status": "waiting", "requestId": "codex_elicitation_7"}});
    let (_, card) = request_card(&events, &state, "/w", &|s: &str| s.to_owned()).unwrap();
    assert_eq!((card["kind"].as_str(), card["serverName"].as_str(), card["mode"].as_str()), (Some("elicitation"), Some("github"), Some("form")));
    assert_eq!(card["requestedAt"], "2026-11-15T16:00:00.000Z");
    let mut plain = events.clone();
    plain[0]["payload"].as_object_mut().unwrap().remove("elicitation");
    assert_eq!(request_card(&plain, &state, "/w", &|s: &str| s.to_owned()).unwrap().1["kind"], "question");
}

/// 8 Nov 2026: an agent paused at its provider's usage limit read as
/// "Waiting on you" (warning icon, a "needs your approval" sidebar card,
/// an attention badge) although the owner had nothing to do: the run
/// resumes by itself when the limit resets. It now reads as queued work.
#[test]
fn a_usage_limit_pause_is_queued_work_not_a_wait_for_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = crate::engine_tests::setup(&dir);
    let project = missions.set_settings(crate::engine_tests::WS, 0, &json!({"nudgeAfterSeconds": 120})).unwrap();
    let paused = Agent { waiting_reason: Some("quota".into()), ..waiting_agent() };
    let asking = Agent { agent_id: "agent_2".into(), conversation_id: "cwc_b".into(), ..waiting_agent() };

    let card = summary(&project, &[paused.clone()], false);
    assert_eq!((card["waitingCount"].as_u64(), card["counts"]["waiting"].as_u64()), (Some(0), Some(0)));
    assert_eq!(card["waitingForLimit"], true, "nothing runs, the work waits for the limit");
    assert!(summary(&project, &[paused.clone()], true).get("waitingForLimit").is_none(), "the coordinator itself is working");
    assert!(summary(&project, &[asking.clone()], false).get("waitingForLimit").is_none());
    assert_eq!(card["counts"]["queued"], 1);
    assert!(card["oldestAttention"].is_null());

    let view = overview(&project, &[paused.clone(), asking.clone()], false);
    assert_eq!(view["tasks"][0]["state"], "queued");
    assert_eq!(view["tasks"][0]["waitingForLimit"], true, "its window says it waits for the limit");
    assert!(view["tasks"][1].get("waitingForLimit").is_none());
    assert_eq!(view["tasks"][0]["attentionItems"], json!([]));
    assert_eq!(view["threads"][0]["status"], "pending");
    assert_eq!(view["threads"][0]["attentionCount"], 0);
    assert_eq!(view["tasks"][1]["state"], "waiting_on_you", "an approval still waits for the owner");
    assert_eq!(view["threads"][1]["attentionCount"], 1);
    assert_eq!(view["summary"]["oldestAttention"]["conversationId"], "cwc_b");

    let blocks = attention(&project, &[paused, asking], &|a| Some(format!("posted:{}", a.agent_id)), &|_| None);
    assert_eq!(blocks["blocks"].as_array().unwrap().len(), 1);
    assert_eq!(blocks["blocks"][0]["messageId"], "posted:agent_2");
}

#[test]
fn a_task_shows_the_model_its_agent_runs_on_not_the_coordinators() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = crate::engine_tests::setup(&dir);
    let mut project = missions.set_settings(crate::engine_tests::WS, 0, &json!({"nudgeAfterSeconds": 120})).unwrap();
    project.model_id = Some("codex:gpt-6-luna".into());
    project.settings.agent_targets.insert("agent_2".into(), json!({"selectedModelId": "codex:gpt-6-astra"}));
    let own = Agent { agent_id: "agent_2".into(), conversation_id: "cwc_b".into(), ..waiting_agent() };

    let view = overview(&project, &[waiting_agent(), own], false);
    assert_eq!(view["tasks"][0]["modelId"], "codex:gpt-6-luna", "no model of its own: the coordinator's");
    assert_eq!(view["tasks"][1]["modelId"], "codex:gpt-6-astra", "the model the coordinator gave it");
}

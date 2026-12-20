use crate::engine::ChatRow;
use crate::engine_tests::{args, setup, start, WS};
use crate::{tools, Phase};
use serde_json::{json, Value};

thread_local! {
    pub(crate) static TURN_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static USAGE_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[test]
fn repetition_failures_with_actual_progress_are_not_the_same_blocker() {
    for (case, expected_block) in [
        ("same", true),
        ("error", false),
        ("answer", false),
        ("write", false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let started = start(&missions, "seed", 1);
        let id = started["agents"][0]["id"].as_str().unwrap();
        for n in 0..3 {
            if n > 0 {
                missions
                    .message_agent(WS, id, "Inspect the failure", false)
                    .unwrap();
            }
            let agent = missions.resolve(WS, id).unwrap();
            let run = agent.run_id.unwrap();
            let answer = if case == "answer" && n == 2 {
                "Completed the first part."
            } else {
                ""
            };
            fake.set(&run, Phase::Failed, answer, 4);
            if case == "error" && n == 2 {
                fake.w().runs.get_mut(&run).unwrap().error = Some("different issue".into());
            }
            if case == "write" && n == 2 {
                fake.w()
                    .written
                    .insert(run.clone(), vec!["updated.rs".into()]);
            }
            missions.tick(WS).unwrap();
            assert_eq!(
                missions.resolve(WS, id).unwrap().state,
                crate::AgentState::Failed
            );
        }
        let list = tools::call(
            &missions,
            WS,
            "list",
            "missions_list_agents",
            &args(json!({})),
        );
        let read = tools::call(
            &missions,
            WS,
            "read",
            "missions_read_agent",
            &args(json!({"agent":id})),
        );
        let before = fake.started_len();
        let sent = tools::call(
            &missions,
            WS,
            "send",
            "missions_message_agent",
            &args(json!({"agent":id,"message":"Inspect the failure"})),
        );
        let blocked = sent["code"] == "agent_circuit_breaker_tripped";
        assert_eq!(blocked, expected_block, "{case}");
        assert_eq!(
            list["agents"][0]["circuitBreaker"]["tripped"] == true,
            blocked
        );
        assert_eq!(read["circuitBreaker"]["tripped"] == true, blocked);
        assert_eq!(fake.agent_starts_since(before), usize::from(!blocked));
        assert!(fake.w().cancels.is_empty());
    }
}

#[test]
fn repetition_history_reads_are_shared_only_within_one_tool_request() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "seed", 8);
    let id = started["agents"][0]["id"].as_str().unwrap();
    let run = fake.w().started[0].0.clone();
    let agent = missions.resolve(WS, id).unwrap();
    let read = |tool: &str, input: Value| {
        TURN_READS.set(0);
        USAGE_READS.set(0);
        let output = tools::call(&missions, WS, "test", tool, &args(input));
        assert_eq!(output["ok"], true);
        let counts = (TURN_READS.get(), USAGE_READS.get());
        eprintln!("{tool} turn/usage reads = {counts:?}");
        (output, counts)
    };
    let (list, l) = read("missions_list_agents", json!({}));
    assert_eq!(list["agents"].as_array().unwrap().len(), 8);
    let (one, r) = read("missions_read_agent", json!({"agent":id}));
    assert_eq!(one["turnTokens"][0]["tokens"]["reported"], false);
    let (_, u) = read("missions_get_usage", json!({}));
    // Same agent and call ID in a later poll must see new measurements.
    missions
        .store
        .record_usage(&crate::model::UsageRecord {
            run_id: run,
            workspace_id: WS.into(),
            conversation_id: agent.conversation_id,
            model_id: None,
            input: Some(42),
            output: Some(1),
            cache_read: Some(0),
            cache_write: Some(0),
            total: 43,
            recorded_at_ms: 1_700_000_001_000,
        })
        .unwrap();
    let (later, again) = read("missions_read_agent", json!({"agent":id}));
    assert_eq!(later["turnTokens"][0]["tokens"]["totalTokens"], 43);
    assert_eq!(r, again);
    // The independent delivery projection still reads each ledger once.
    assert_eq!((l, r, u), ((16, 1), (2, 1), (0, 1)));
}

const BLOCKED: &str = "```codevalanche-report\n{\"status\":\"blocked\",\"summary\":\"Missing setting\",\"changed_files\":[]}\n```";

fn codex_read(run: &str, output: &str) -> Vec<Value> {
    let frame = json!({
        "schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex",
        "eventType":"item/completed","raw":{"type":"item/completed","item":{
            "type":"commandExecution","id":format!("item-{run}"),"status":"completed",
            "command":"cat config.txt","cwd":"/example","exitCode":0,
            "commandActions":[{"type":"read","path":"config.txt","command":"cat config.txt"}],
            "aggregatedOutput":output
        }}
    });
    vec![json!({"kind":"tool.stdout","payload":{"chunk":frame.to_string()}})]
}

pub(super) fn native(frame: Value) -> Value {
    json!({"kind":"evidence.added","payload":{"kind":"stream_json","capabilityId":"external_agent.run",
        "stdoutLine":true,"content":frame.to_string()}})
}

pub(super) fn native_codex(run: &str, output: &str) -> Vec<Value> {
    let item: Value = serde_json::from_str(
        codex_read(run, output)[0]["payload"]["chunk"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let event = |raw: Value| {
        native(
            json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex","eventType":raw["type"],"raw":raw}),
        )
    };
    let mut result = item["raw"].clone();
    result["turnId"] = json!(run);
    vec![
        event(json!({"type":"thread/started","thread":{"id":"thread"}})),
        event(json!({"type":"turn/started","turn":{"id":run}})),
        event(
            json!({"type":"item/started","turnId":run,"item":{"id":format!("item-{run}"),"type":"commandExecution","status":"inProgress"}}),
        ),
        event(result),
        event(json!({"type":"turn/completed","turn":{"id":run,"status":"completed","error":null}})),
    ]
}

pub(super) fn claude_read(run: &str, output: &str) -> Vec<Value> {
    vec![
        native(json!({"type":"system","subtype":"init"})),
        native(
            json!({"type":"assistant","parent_tool_use_id":null,"message":{"content":[{
                "type":"tool_use","id":run,"name":"Read","input":{"file_path":"/example/config.txt","offset":1}
            }]}}),
        ),
        native(
            json!({"type":"user","parent_tool_use_id":null,"message":{"content":[{
                "type":"tool_result","tool_use_id":run,"is_error":false,"content":output
            }]}}),
        ),
        native(json!({"type":"result","subtype":"success","is_error":false})),
    ]
}

#[test]
fn repetition_automatic_blocked_read_does_not_launch_same_work_again() {
    scenario("codex", true);
}

#[test]
fn repetition_native_codex_without_parked_ledger() {
    scenario("native", true);
}

#[test]
fn repetition_native_claude_read() {
    scenario("claude", true);
}

#[test]
fn repetition_retry_guard_reads_turns_only_once() {
    scenario("count_reads", true);
}

#[test]
fn repetition_retry_guard_accepts_empty_optional_fields_as_defaults() {
    scenario("defaults", true);
}

#[test]
fn repetition_progress_uncertainty_or_deliberate_work_is_allowed() {
    for case in [
        "file",
        "outside",
        "written",
        "unclosed",
        "missing",
        "new_output",
        "new_answer",
        "new_request",
        "background",
        "owner",
        "incomplete",
        "poll",
        "changed_range",
        "edit",
        "plan",
    ] {
        scenario(case, false);
    }
}

fn scenario(case: &str, prevent: bool) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().active_tasks = (!matches!(case, "native" | "incomplete")).then_some(0);
    let started = start(&missions, "start", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    let mut request = json!({"agent":id, "message":"Find the setting. ".repeat(100)});
    if case == "defaults" {
        request["attach_owner_message"] = json!(false);
        request["steps"] = json!([]);
    }
    let mut coordinator = "run_coord_1".to_string();
    let mut followup_bytes = 0;
    for pass in 0..3 {
        let run = missions.resolve(WS, id).unwrap().run_id.unwrap();
        let output = "α".repeat(4096)
            + if pass == 2 && case == "new_output" {
                "!"
            } else {
                ""
            };
        let mut events = match case {
            "claude" | "changed_range" | "edit" | "poll" => claude_read(&run, &output),
            _ => native_codex(&run, &output),
        };
        let mut files = crate::TurnFiles {
            finished: true,
            ..Default::default()
        };
        let mut answer = BLOCKED.to_owned();
        if pass == 2 {
            match case {
                "file" => files.inside.push("config.txt".into()),
                "outside" => files.outside.push("other.txt".into()),
                "written" => {
                    fake.w().written.insert(run.clone(), vec!["new.rs".into()]);
                }
                "unclosed" => files.finished = false,
                "missing" => events.clear(),
                "new_answer" => answer = answer.replace("setting", "configuration"),
                "new_request" => request["message"] = json!("Inspect another setting."),
                "background" => fake.w().active_tasks = Some(1),
                "owner" => fake.w().owner_queued = true,
                "incomplete" => {
                    events.remove(3);
                }
                "edit" | "poll" | "changed_range" => {
                    let mut raw: Value =
                        serde_json::from_str(events[1]["payload"]["content"].as_str().unwrap())
                            .unwrap();
                    let call = &mut raw["message"]["content"][0];
                    match case {
                        "edit" => call["name"] = json!("Edit"),
                        "poll" => call["name"] = json!("TaskOutput"),
                        _ => call["input"]["offset"] = json!(21),
                    }
                    events[1] = native(raw);
                }
                "plan" => missions
                    .set_agent_steps(WS, id, &["Confirm".into()])
                    .unwrap(),
                _ => {}
            }
        }
        fake.w().file_observations.insert(run.clone(), files);
        fake.w().run_events.insert(run.clone(), events);
        fake.finish(&coordinator);
        fake.set(&run, Phase::Finished, &answer, 5);
        fake.w().owner_queued = false;
        missions.tick(WS).unwrap();
        let (wake, start) = fake.w().started.last().cloned().unwrap();
        assert_eq!(start.role, crate::Role::Coordinator);
        assert!(missions.wake_batch_of_run(WS, &wake).unwrap().is_some());
        coordinator = wake;
        if pass == 2 && case == "owner" {
            fake.w().owner_queued = true;
        }
        let before = fake.started_len();
        TURN_READS.set(0);
        USAGE_READS.set(0);
        let result = tools::call_in_run(
            &missions,
            WS,
            Some(&coordinator),
            &format!("send-{pass}"),
            "missions_message_agent",
            &args(request.clone()),
        );
        let starts = fake.agent_starts_since(before);
        if pass < 2 || !prevent {
            assert_eq!(result["ok"], true, "{case} pass {pass}");
            assert_eq!(starts, 1, "{case} pass {pass}");
            followup_bytes = fake.last_prompt().len();
        } else {
            eprintln!(
                "{case}: duplicate launches={starts}, previous prompt bytes={followup_bytes}"
            );
            assert_eq!(starts, 0);
            if case == "count_reads" {
                let counts = (TURN_READS.get(), USAGE_READS.get());
                eprintln!("replay turn/usage reads = {counts:?}");
                assert_eq!(counts, (1, 1));
            }
            assert_eq!(result["code"], "agent_circuit_breaker_tripped");
            assert_eq!(result["circuitBreaker"]["reason"], "repeated_blocked_work");
            assert!(!result.to_string().contains("config.txt"));
            assert!(!result.to_string().contains('α'));
            assert_eq!(fake.w().cancels.len(), 0);
            assert!(missions.store.pending_inbox(WS, id).unwrap().is_empty());
        }
    }
    if !prevent {
        return;
    }
    // Explicitly scheduling a retry remains possible, including the identical words.
    let mut retry = request.clone();
    retry["mode"] = json!("queue");
    let before = fake.started_len();
    let sent = tools::call_in_run(
        &missions,
        WS,
        Some(&coordinator),
        "retry",
        "missions_message_agent",
        &args(retry),
    );
    assert_eq!(sent["ok"], true);
    assert_eq!(fake.agent_starts_since(before), 1);
    assert_eq!(fake.last_prompt().len(), followup_bytes);
}

#[test]
fn repetition_one_copy_of_assistant_text_per_read_on_both_bridges() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "start", 1);
    let agent = &started["agents"][0];
    let run = fake.w().started[0].0.clone();
    let answer = "OK ✓\n".repeat(1500);
    let previous = "Earlier 🧪".repeat(300);
    let changed = format!("{previous}!");
    let rows = [
        ("assistant", &previous),
        ("user", &previous),
        ("assistant", &changed),
        ("assistant", &previous),
        ("assistant", &answer),
    ];
    let chat = rows
        .iter()
        .enumerate()
        .map(|(i, (role, text))| ChatRow {
            role: role.to_string(),
            at: i.to_string(),
            text: text.to_string(),
        })
        .collect();
    fake.w()
        .chats
        .insert(agent["conversationId"].as_str().unwrap().into(), chat);
    fake.set(&run, Phase::Finished, &answer, 3);
    missions.tick(WS).unwrap();
    let read = tools::call_in_run(
        &missions,
        WS,
        Some("run_coord_1"),
        "read",
        "missions_read_agent",
        &args(json!({"agent": agent["id"]})),
    );
    assert_eq!(read["ok"], true);
    assert_eq!(read["answer"], answer);
    let mut expanded = read.clone();
    for (i, (role, expected)) in rows.iter().enumerate() {
        let row = &read["messages"][i];
        assert_eq!(row["at"], i.to_string());
        assert_eq!(row["role"], *role);
        let body = row
            .get("text")
            .or_else(|| read.pointer(row["textRef"].as_str()?))
            .unwrap();
        assert_eq!(body.as_str(), Some(expected.as_str()));
        expanded["messages"][i]
            .as_object_mut()
            .unwrap()
            .remove("textRef");
        expanded["messages"][i]["text"] = body.clone();
    }
    let bytes = |v: Value| serde_json::to_vec(&v).unwrap().len();
    for bridge in [tools::codex, tools::mcp] {
        let (before, after) = (bytes(bridge(&expanded)), bytes(bridge(&read)));
        eprintln!("read: {before} -> {after} bytes");
        assert!(before - after > answer.len());
    }
    assert_eq!(read["messages"][1]["text"], previous);
    assert_eq!(read["messages"][2]["text"], changed);
    assert_eq!(read["messages"][3]["textRef"], "/messages/0/text");
    assert_eq!(read["messages"][4]["textRef"], "/answer");
}

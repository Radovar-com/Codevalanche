#[path = "fn3a-codex-recorded.rs"]
mod recorded;
use codevalanche_codex_adapter::NotificationProjector;
use serde_json::json;
#[test]
fn notification_state_and_emission_order_match_existing_typescript_owner() {
    let recording = json!([
     {"method":"thread/started","params":{"thread":{"id":"root"}}},
     {"method":"turn/started","params":{"threadId":"root","turn":{"id":"turn"}}},
     {"method":"item/completed","params":{"threadId":"root","item":{"id":"user","type":"userMessage","content":[{"type":"text","text":"hello"}]}}},
     {"method":"turn/plan/updated","params":{"threadId":"root","plan":[{"step":"Inspect","status":"in_progress"},{"step":"Verify","status":"pending"}]}},
     {"method":"item/started","params":{"threadId":"root","item":{"id":"cmd","type":"commandExecution","command":"powershell -Command 'git status'"}}},
     {"method":"item/commandExecution/outputDelta","params":{"threadId":"root","turnId":"turn","itemId":"cmd","delta":"clean"}},
     {"method":"item/completed","params":{"threadId":"root","item":{"id":"cmd","type":"commandExecution","command":"git status","status":"completed"}}},
     {"method":"item/started","params":{"threadId":"root","item":{"id":"file","type":"fileChange","changes":[{"path":"example.rs"}]}}},
     {"method":"item/completed","params":{"threadId":"root","item":{"id":"file","type":"fileChange","changes":[{"path":"example.rs"}]}}},
     {"method":"item/agentMessage/delta","params":{"threadId":"child-unclassified","turnId":"childturn","itemId":"wrong","delta":"should not enter parent"}},
     {"method":"item/completed","params":{"threadId":"root","item":{"id":"answer","type":"agentMessage","text":"finished"}}},
     {"method":"thread/tokenUsage/updated","params":{"threadId":"root","turnId":"turn","tokenUsage":{"last":{"inputTokens":8,"cachedInputTokens":2,"outputTokens":4,"reasoningOutputTokens":1,"totalTokens":15},"modelContextWindow":258400}}},
     {"method":"turn/completed","params":{"threadId":"root","turn":{"id":"turn","status":"completed"}}}
    ]);
    let mut native = NotificationProjector::new("model", "connection");
    for event in recording.as_array().unwrap() {
        native.push(event["method"].as_str().unwrap(), &event["params"]);
    }
    let expected = recorded::expected("notification state", &json!([recording]));
    assert_eq!(native.snapshot(), expected[0]);
}

#[test]
fn redacted_root_state_and_delegated_thread_forwarding_match_the_typescript_owner() {
    let recording = json!({"known":["opaque-key"],"events":[
    {"method":"thread/started","params":{"thread":{"id":"root"}}},
    {"method":"item/completed","params":{"threadId":"child","item":{"id":"c","type":"agentMessage","text":"child answer"}}},
    {"method":"item/started","params":{"threadId":"root","item":{"id":"spawn","type":"collabAgentToolCall","receiverThreadIds":["child"]}}},
    {"method":"turn/plan/updated","params":{"plan":[{"step":"Inspect opaque-key","status":"in_progress"}]}},
    {"method":"item/started","params":{"item":{"id":"cmd","type":"commandExecution","command":"git diff opaque-key"}}},
    {"method":"item/completed","params":{"threadId":"root","item":{"id":"a","type":"agentMessage","text":"opaque-key TOKEN=literal"}}},
    {"method":"turn/completed","params":{"threadId":"child","turn":{"id":"cu","status":"completed"}}},
    {"method":"turn/completed","params":{"threadId":"root","turn":{"id":"ru","status":"completed"}}}
    ]});
    let mut native = NotificationProjector::new("model", "connection");
    native.set_known_secrets(vec!["opaque-key".into()]);
    for event in recording["events"].as_array().unwrap() {
        native.push(event["method"].as_str().unwrap(), &event["params"]);
    }
    let expected = recorded::expected("redacted notification state", &json!([recording]));
    assert_eq!(native.snapshot(), expected[0]);
}

#[test]
fn ten_thousand_native_delta_notifications_emit_one_stop_without_losing_a_protocol_frame() {
    let mut owner=NotificationProjector::new("fixture-model","fixture-connection");
    owner.set_thread_id("root");owner.push("turn/started",&json!({"threadId":"root","turn":{"id":"turn-one"}}));
    assert_eq!(owner.take_actions().iter().filter(|v|v["kind"]=="prefill_started").count(),1);
    let mut stops=0;let mut protocols=Vec::new();
    for index in 0..10_000 {
        let params=json!({"threadId":"root","turnId":"turn-one","itemId":"answer","delta":format!("part-{index} ș🙂 ")});
        owner.push("item/agentMessage/delta",&params);
        let actions=owner.take_actions();
        stops+=actions.iter().filter(|v|v["kind"]=="prefill_stopped").count();
        let raw=actions.iter().find(|v|v["kind"]=="protocol_event").expect("every native delta remains projected");
        assert_eq!(raw["method"],"item/agentMessage/delta");assert_eq!(raw["params"],params);
        protocols.push(raw["params"].clone());
    }
    assert_eq!(protocols.len(),10_000);assert_eq!(stops,1,"stopping the same prefill state is one transition, not one durable event per token delta");
}

#[test]
fn prefill_transitions_rearm_for_same_turn_cycles_and_retained_local_turns() {
    let mut owner=NotificationProjector::new("fixture-model","fixture-connection");owner.set_thread_id("root");
    let mut controls=Vec::new();
    for (method,params) in [
        ("thread/started",json!({"thread":{"id":"root"}})),
        ("warning",json!({"message":"native startup notice"})),
        ("turn/started",json!({"threadId":"root","turn":{"id":"turn-one"}})),
        ("turn/started",json!({"threadId":"root","turn":{"id":"turn-one"}})),
        ("item/completed",json!({"threadId":"root","item":{"id":"input","type":"userMessage"}})),
        ("item/reasoning/textDelta",json!({"threadId":"root","turnId":"turn-one","itemId":"reason","delta":"fixture reasoning delta"})),
        ("item/commandExecution/outputDelta",json!({"threadId":"root","turnId":"turn-one","itemId":"command","delta":"fixture command output"})),
        // A live Steer echo does not invent a new prefill cycle.
        ("item/completed",json!({"threadId":"root","item":{"id":"steer-input","type":"userMessage"}})),
        ("item/agentMessage/delta",json!({"threadId":"root","turnId":"turn-one","itemId":"answer","delta":"after live Steer"})),
        // A later native prefill within the same turn must be stopped again.
        ("turn/started",json!({"threadId":"root","turn":{"id":"turn-one"}})),
        ("item/agentMessage/delta",json!({"threadId":"root","turnId":"turn-one","itemId":"next","delta":"next prefill completed"})),
        ("turn/completed",json!({"threadId":"root","turn":{"id":"turn-one","status":"completed"}})),
        // A retained/local continuation has its own native turn and prefill.
        ("turn/started",json!({"threadId":"root","turn":{"id":"turn-two"}})),
        ("item/reasoning/summaryTextDelta",json!({"threadId":"root","turnId":"turn-two","itemId":"reason-two","delta":"next turn reasoning"})),
        ("turn/completed",json!({"threadId":"root","turn":{"id":"turn-two","status":"completed"}})),
    ] {
        owner.push(method,&params);
        let actions=owner.take_actions();
        assert!(actions.iter().any(|v|v["kind"]=="protocol_event"&&v["method"]==method&&v["params"]==params));
        controls.extend(actions.into_iter().filter_map(|v|v["kind"].as_str().filter(|s|s.starts_with("prefill_")).map(str::to_owned)));
    }
    assert_eq!(controls,["prefill_stopped","prefill_started","prefill_stopped","prefill_started","prefill_stopped","prefill_started","prefill_stopped"]);
}

/// A known credential is redacted in the original words, before the activity
/// line clips, trims or folds them; the raw record stays Codex's own.
#[test]
fn a_known_credential_is_redacted_before_the_visible_words_are_clipped_or_folded() {
    const LIMIT: usize = 200;
    let activity = |key: &str, item: serde_json::Value| {
        let mut owner = NotificationProjector::new("model", "connection");
        owner.set_known_secrets(vec![key.into()]);
        owner.set_thread_id("root");
        owner.push("item/started", &json!({"threadId":"root","item":item}));
        let raw = owner.take_actions().into_iter().find(|v| v["kind"] == "protocol_event").expect("the raw frame");
        assert_eq!(raw["params"]["item"], item, "the native record is preserved");
        owner.state()["planActivity"].clone()
    };
    let key = "opaque-r08-key";
    let mut plan = NotificationProjector::new("model", "connection");
    plan.set_known_secrets(vec![key.into()]);
    let padding = "x".repeat(LIMIT - 6);
    plan.push("turn/plan/updated", &json!({"plan":[{"step":format!("{padding}{key} ordinary suffix"),"status":"pending"}]}));
    assert_eq!(plan.state()["planSteps"], json!([{"id":"step_1","title":format!("{padding}[REDAC"),"state":"pending"}]));
    let padding = "x".repeat(LIMIT - 11);
    assert_eq!(
        activity(key, json!({"id":"i","type":"commandExecution","command":format!("echo {padding}{key} ordinary suffix")})),
        json!({"kind":"run","target":format!("echo {padding}[REDA")})
    );
    assert_eq!(
        activity(key, json!({"id":"i","type":"webSearch","query":format!("{padding}{key} ordinary suffix")})),
        json!({"kind":"web_search","target":format!("{padding}[REDACTED]")})
    );
    let key = "opaque  r08-key";
    for command in [
        json!({"command":format!("echo {key}")}),
        json!({"command":["bash","-lc",format!("echo {key}")]}),
        json!({"command":"ignored","commandActions":[{"command":format!("echo {key}")}]}),
    ] {
        let mut item = json!({"id":"i","type":"commandExecution"});
        item.as_object_mut().unwrap().extend(command.as_object().unwrap().clone());
        assert_eq!(activity(key, item), json!({"kind":"run","target":"echo [REDACTED]"}));
    }
    let padded = " opaque-r08-key ";
    assert_eq!(activity(padded, json!({"id":"i","type":"webSearch","query":padded})), json!({"kind":"web_search","target":"[REDACTED]"}));
    assert_eq!(activity("REDACTED", json!({"id":"i","type":"commandExecution","command":"echo REDACTED"})), json!({"kind":"run","target":"echo [REDACTED]"}), "the marker is not masked again");
}

/// A short known value is masked in the answer's words, never in the ids,
/// paths and tool names the run is followed by.
#[test]
fn a_short_known_value_changes_the_answer_and_no_id_path_or_tool_name() {
    let mut owner = NotificationProjector::new("model", "connection");
    owner.set_known_secrets(vec!["401".into()]);
    owner.set_thread_id("thread401");
    let text = r#"{"401":"ordinary","status":401,"seq":900719925474099312345,"message":"401","escaped":"\u0034\u0030\u0031"}"#;
    let params = json!({"threadId":"thread401","turnId":"turn401","item":{"id":"item401","type":"agentMessage","text":text}});
    owner.push("item/completed", &params);
    assert_eq!(owner.state()["assistantMessage"], r#"{"401":"ordinary","status":401,"seq":900719925474099312345,"message":"[REDACTED]","escaped":"[REDACTED]"}"#);
    assert!(owner.take_actions().iter().any(|v| v["kind"] == "protocol_event" && v["params"] == params));
    owner.push("item/started", &json!({"threadId":"thread401","item":{"id":"edit401","type":"fileChange","changes":[{"path":"C:\\false\\folder401\\a.ts"}]}}));
    assert_eq!(owner.state()["planActivity"], json!({"kind":"edit","target":"C:\\false\\folder401\\a.ts"}));
    owner.push("item/started", &json!({"threadId":"thread401","item":{"id":"tool401","type":"mcpToolCall","tool":"false.tool401"}}));
    assert_eq!(owner.state()["planActivity"], json!({"kind":"tool","toolName":"false.tool401"}));
}

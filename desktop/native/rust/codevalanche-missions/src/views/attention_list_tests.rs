fn mixed_attention(events: &[Value], state: &Value) -> Vec<Value> {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = crate::engine_tests::setup(&dir);
    let project = missions.store.project(crate::engine_tests::WS).unwrap().unwrap();
    let same = |s: &str| s.to_owned();
    let view = attention_from_rows(&project, &[waiting_agent()], &|_| Some("posted".into()),
        &|_| Some(attention_rows(events, state, "/w", &same, &|scope| scope == "terminal.exec")));
    println!("ATTENTION_SAMPLE {view}");
    assert_eq!(view["blocks"].as_array().unwrap().len(), 1);
    view["blocks"][0]["items"].as_array().unwrap().clone()
}

fn ask_at(seq: u64, id: Value, scope: &str) -> Value {
    json!({"seq":seq,"kind":"approval.requested","runId":"run_a",
        "payload":{"approvalId":id,"scope":scope,"nativeRequest":{
            "harnessId":"claude-code","method":"Bash","commandPreview":"npm test","cwd":"/w"
        }}})
}

fn assert_neighbors(items: &[Value]) {
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["request"]["approvalId"], "a");
    assert_eq!(items[0]["requestEventRef"], "native-request:run_a:3");
    assert_eq!(items[0]["itemId"], "missions:agent_1:run_a");
    assert_eq!(items[2]["request"]["approvalId"], "c");
    assert_eq!(items[2]["requestEventRef"], "native-request:run_a:5");
    assert_eq!(items[2]["itemId"], "missions:agent_1:run_a:5");
    assert_eq!(items[1]["itemId"], "missions:agent_1:run_a:4");
    assert_eq!(items[1]["requestEventRef"], "native-request:run_a:4");
    for i in [0, 2] {
        assert_eq!(items[i]["request"]["scope"], "terminal.exec");
        assert_eq!(items[i]["request"]["command"], "npm test");
        assert_eq!(items[i]["request"]["complete"], true);
    }
}

#[test]
fn attention_never_offers_an_unknown_scope_as_an_approval() {
    let state = json!({"runId":"run_a","pendingApprovalIds":["a","b","c"]});
    let events = [ask_at(3,json!("a"),"terminal.exec"), ask_at(4,json!("b"),"future.permission"),
        ask_at(5,json!("c"),"terminal.exec")];
    let items = mixed_attention(&events, &state);
    assert_neighbors(&items);
    let strict = request_cards(&events, &state, "/w", &str::to_owned).unwrap();
    assert_eq!(strict[1].1["scope"], "future.permission");
    assert!(items[1].get("request").is_none());
}

#[test]
fn attention_isolates_an_unreadable_approval_id() {
    let state = json!({"runId":"run_a","pendingApprovalIds":["a",7,"c"]});
    let events = [ask_at(3,json!("a"),"terminal.exec"), ask_at(4,json!(7),"terminal.exec"),
        ask_at(5,json!("c"),"terminal.exec")];
    assert!(request_cards(&events, &state, "/w", &str::to_owned).is_none());
    let items = mixed_attention(&events, &state);
    assert_neighbors(&items);
    assert!(items[1].get("request").is_none());
}

#[test]
fn attention_isolates_an_unrenderable_question() {
    let state = json!({"runId":"run_a","pendingApprovalIds":["c","a"],
        "pendingUserQuestion":{"requestId":"q","status":"waiting"}});
    let events = [ask_at(3,json!("a"),"terminal.exec"),
        json!({"seq":4,"kind":"user_question.requested","runId":"run_a",
            "payload":{"requestId":"q","questions":[]}}),
        ask_at(5,json!("c"),"terminal.exec")];
    assert!(request_cards(&events, &state, "/w", &str::to_owned).is_none());
    let items = mixed_attention(&events, &state);
    assert_neighbors(&items);
    assert!(items[1].get("request").is_none());
}

#[test]
fn attention_does_not_invent_an_occurrence_when_an_event_is_missing() {
    let state = json!({"runId":"run_a","pendingApprovalIds":["a","lost","c"]});
    let events = [ask_at(3,json!("a"),"terminal.exec"), ask_at(5,json!("c"),"terminal.exec")];
    assert!(request_cards(&events, &state, "/w", &str::to_owned).is_none());
    let items = mixed_attention(&events, &state);
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["request"]["approvalId"], "a");
    assert_eq!(items[1]["request"]["approvalId"], "c");
    assert!(items[2].get("request").is_none());
    assert!(items[2].get("requestEventRef").is_none());
    assert_ne!(items[2]["itemId"], items[0]["itemId"]);
    assert_ne!(items[2]["itemId"], items[1]["itemId"]);
}

#[test]
fn attention_keeps_unsequenced_rows_distinct_without_fabricating_event_refs() {
    let events = [ask_at(3,json!("a"),"terminal.exec"), ask_at(0,json!("b"),"terminal.exec"),
        ask_at(5,json!("c"),"terminal.exec")];
    let state = json!({"runId":"run_a","pendingApprovalIds":["lost","b","a","c"]});
    let items = mixed_attention(&events, &state);
    assert_eq!(items.len(), 4);
    assert_eq!(items[0]["request"]["approvalId"], "a");
    assert_eq!(items[1]["request"]["approvalId"], "c");
    for (index, item) in items.iter().enumerate().skip(2) {
        assert_eq!(item["itemId"], format!("missions:agent_1:run_a:unavailable:{index}"));
        assert!(item.get("requestEventRef").is_none());
        assert!(item.get("request").is_none());
    }
}

#[test]
fn attention_retains_a_valid_queued_question_after_a_broken_one() {
    let events = [
        json!({"seq":4,"kind":"user_question.requested","runId":"run_a","payload":{"requestId":"q","questions":[]}}),
        json!({"seq":7,"kind":"user_question.requested","runId":"run_a","payload":{"requestId":"next",
            "questions":[{"id":"one","prompt":"Next?"}]}}),
    ];
    let state = json!({"runId":"run_a","pendingUserQuestion":{"requestId":"q","status":"waiting"},
        "queuedUserQuestions":[{"requestId":"next","status":"waiting"}]});
    assert!(request_card(&events, &state, "/w", &str::to_owned).is_none());
    let items = mixed_attention(&events, &state);
    assert_eq!(items.len(), 2);
    assert!(items[0].get("request").is_none());
    assert_eq!(items[0]["itemId"], "missions:agent_1:run_a");
    assert_eq!(items[1]["request"]["requestId"], "next");
    assert_eq!(items[1]["requestEventRef"], "native-request:run_a:7");
}

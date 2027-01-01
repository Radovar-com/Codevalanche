use super::*;

#[test]
fn coordinator_tool_list_fits_the_small_turn_budget() {
    for progressive in ["0", "1"] {
        let env = HashMap::from([
            ("CODEVALANCHE_MISSIONS_TOOLS_ENABLED".into(), "1".into()),
            ("CODEVALANCHE_PROGRESSIVE_TOOLS".into(), progressive.into()),
        ]);
        let bridge = BridgeSession::new(&env);
        let Action::Reply(reply) = bridge.prepare(r#"{"id":1,"method":"tools/list"}"#) else {
            panic!("missing tool list");
        };
        let tools = reply["result"]["tools"].as_array().unwrap();
        // The original 24 plus the three result-library operations and
        // the helper answer must all fit the original wire budget.
        let names: Vec<_> = tools.iter()
            .filter_map(|tool| tool["name"].as_str()?.strip_prefix("missions_"))
            .collect();
        assert_eq!(names, [
            "start_agents", "message_agent", "list_agents", "read_agent", "stop_agent",
            "remember", "close_agents", "reopen_agent", "rename_agent", "finish", "watch",
            "list_models", "verify_agent", "correct", "get_usage", "ask_owner", "wait_agent",
            "read_owner", "start_verifier", "restore_file", "open_pr", "pr_status",
            "propose_routine", "list_routines", "save_result", "list_results", "read_result",
            "answer_agent", "message_project",
        ]);
        let bytes = serde_json::to_vec(tools).unwrap().len();
        // 18 650: the short descriptions, the rules they must keep (below) and
        // the read-only verifier of 1.1.89 (216 bytes).
        assert!(bytes <= 18_650, "{bytes} bytes of tool definitions");
    }
}

#[test]
fn a_local_coordinator_gets_its_four_working_tools_without_a_search() {
    let list = |first: &str| {
        let env = HashMap::from([
            ("CODEVALANCHE_MISSIONS_TOOLS_ENABLED".into(), "1".into()),
            ("CODEVALANCHE_MISSIONS_FIRST_ENABLED".into(), first.into()),
        ]);
        let Action::Reply(reply) = BridgeSession::new(&env).prepare(r#"{"id":1,"method":"tools/list"}"#) else {
            panic!("missing tool list");
        };
        reply["result"]["tools"].as_array().unwrap().clone()
    };
    let marked: Vec<_> = list("1").into_iter().filter(|tool| tool["_meta"]["anthropic/alwaysLoad"] == true).collect();
    let names: Vec<_> = marked.iter().map(|tool| tool["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["missions_start_agents", "missions_list_agents", "missions_read_agent", "missions_verify_agent"]);
    // They are read on every turn, so they stay small.
    assert!(serde_json::to_vec(&marked).unwrap().len() <= 6_400);
    assert!(list("0").iter().all(|tool| tool.get("_meta").is_none()));
}

/// 29 Dec 2026: "thanks" got no reaction, because the tool was behind Claude Code's search step.
#[test]
fn the_reaction_is_offered_without_a_search_and_nothing_beside_it() {
    let env = HashMap::from([
        ("CODEVALANCHE_REACTION_TOOL_ENABLED".into(), "1".into()),
        ("CODEVALANCHE_TASK_SUGGESTIONS_ENABLED".into(), "1".into()),
        ("CODEVALANCHE_MISSIONS_TOOLS_ENABLED".into(), "1".into()),
    ]);
    let Action::Reply(reply) = BridgeSession::new(&env).prepare(r#"{"id":1,"method":"tools/list"}"#) else {
        panic!("missing tool list");
    };
    let tools = reply["result"]["tools"].as_array().unwrap();
    let marked: Vec<_> = tools.iter().filter(|tool| tool.get("_meta").is_some()).collect();
    assert_eq!(marked.len(), 1);
    assert_eq!(marked[0]["name"], "codevalanche_react");
    assert_eq!(marked[0]["_meta"], json!({"anthropic/alwaysLoad": true}));
    // It is read on every turn, so it stays small.
    assert!(serde_json::to_vec(marked[0]).unwrap().len() <= 1_000);
    let words = marked[0]["description"].as_str().unwrap();
    for rule in ["Call it first", "always answered", "most messages need none"] {
        assert!(words.contains(rule), "{rule}");
    }
}

/// 17 Nov 2026: the shortened descriptions had lost these rules.
#[test]
fn coordinator_tool_descriptions_keep_their_rules() {
    let env = HashMap::from([("CODEVALANCHE_MISSIONS_TOOLS_ENABLED".into(), "1".into())]);
    let bridge = BridgeSession::new(&env);
    let Action::Reply(reply) = bridge.prepare(r#"{"id":1,"method":"tools/list"}"#) else {
        panic!("missing tool list");
    };
    let tools = reply["result"]["tools"].as_array().unwrap();
    for (name, rule) in [
        ("missions_verify_agent", "never pushes"),
        ("missions_read_agent", "never estimate"),
        ("missions_propose_routine", "never creates an automation"),
        ("missions_open_pr", "extra permission card"),
        ("missions_ask_owner", "does not expire"),
    ] {
        let tool = tools.iter().find(|t| t["name"] == name).expect(name);
        assert!(tool["description"].as_str().unwrap().contains(rule), "{name}: {rule}");
    }
}

#[test]
fn n10_i4_lesson_is_advertised_and_forwarded_by_the_real_mcp_bridge() {
    for progressive in [false, true] {
        let mut env = HashMap::from([("CODEVALANCHE_MISSIONS_TOOLS_ENABLED".into(), "1".into())]);
        if progressive {
            env.insert("CODEVALANCHE_PROGRESSIVE_TOOLS".into(), "1".into());
        }
        let bridge = BridgeSession::new(&env);
        let Action::Reply(list) =
            bridge.prepare(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
        else {
            panic!("tools/list reply")
        };
        let tool = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "missions_remember")
            .unwrap();
        // F3b's owner_decision and coordinator_note stay beside it.
        assert!(
            tool["inputSchema"]["properties"]["kind"]["enum"].as_array().unwrap().contains(&json!("lesson")),
            "the live tool catalogue must offer and admit kind=lesson"
        );
        let Action::Post{body,computer,..}=bridge.prepare(r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"missions_remember","arguments":{"kind":"lesson","note":"Synthetic lesson"}}}"#) else {panic!("lesson must reach dispatch")};
        assert!(!computer);
        assert_eq!(body["kind"], "missions");
        assert_eq!(body["tool"], "missions_remember");
        assert_eq!(body["arguments"]["kind"], "lesson");
        assert_eq!(body["arguments"]["note"], "Synthetic lesson");
    }
}

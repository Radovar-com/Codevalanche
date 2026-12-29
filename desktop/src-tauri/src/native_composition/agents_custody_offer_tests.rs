//! Observe what the real run and the MCP server offer. The expected wire
//! name is independent of the implementation, so this compiles on the base.
use super::*;
use codevalanche_claude_permission_bridge::{
    host::{Cancellation, RunOptions},
    Action, BridgeSession,
};

const ONCE: &str = "request_secret_for_https";

fn count_named(value: &Value) -> usize {
    match value {
        Value::Array(values) => values.iter().map(count_named).sum(),
        Value::Object(object) => {
            usize::from(value["name"] == ONCE) + object.values().map(count_named).sum::<usize>()
        }
        _ => 0,
    }
}

#[test]
fn codex_offers_one_request_even_in_full_access_with_no_value_or_grant_field() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (context, run) = (ctx(&root), scope(&root));
    let plans = native_plans(&root, Arc::default(), Arc::default());
    for driver in ["codex", "openai"] {
        let reservation = Reservation::new("codex", driver, "gpt-5.5");
        for mode in [
            ":danger-full-access",
            ":workspace",
            ":read-only",
            "codevalanche:harness-default",
        ] {
            let call = request(
                "external_agent.run",
                json!({
                    "prompt":"Check service availability",
                    "nativePermission":{"contractId":"codex","value":mode,"native":{"permissions":mode}}
                }),
            );
            let NativeActorPlan::Codex(plan) =
                plans.prepare(&context, &run, &reservation, &call).unwrap()
            else {
                panic!("Codex plan expected")
            };
            let actors::codex::ThreadAction::Start(start) = &plan.thread else {
                panic!("Fresh thread expected")
            };
            if mode != "codevalanche:harness-default" {
                assert_eq!(start["permissions"], mode);
                assert_eq!(plan.turn["permissions"], mode);
            }
            if mode == ":danger-full-access" {
                assert_eq!(
                    start["approvalPolicy"], "never",
                    "the ordinary Full profile remains intact"
                );
            }
            assert_eq!(
                count_named(&start["dynamicTools"]),
                1,
                "{driver} {mode} must offer the one-time request once"
            );
            let tool = start["dynamicTools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["name"] == ONCE)
                .expect("direct function, outside namespaces or the tool guide");
            assert_eq!(tool["type"], "function");
            assert_eq!(tool["deferLoading"], false);
            assert!(tool["description"].as_str().is_some_and(|s| !s.is_empty()));
            assert_eq!(
                tool.as_object().unwrap().len(),
                5,
                "no automatic authorization or other side channels"
            );
            assert_eq!(
                tool["inputSchema"],
                json!({
                    "type":"object","additionalProperties":false,
                    "properties":{"url":{"type":"string","maxLength":2048},"purpose":{"type":"string","maxLength":180}},
                    "required":["url","purpose"]
                })
            );
            let mut rest = start.clone();
            rest.as_object_mut().unwrap().remove("dynamicTools");
            for value in [&rest, &plan.turn, &plan.initialize] {
                assert!(!value.to_string().contains(ONCE));
            }
            for value in [start, &plan.turn, &plan.initialize] {
                let wire = value.to_string();
                assert!(!wire.contains("sk-fixture-openai") && !wire.contains("sk-ant-fixture"));
            }
            if driver == "codex" {
                assert!(plan.known_secrets.is_empty() && plan.startup.api_key.is_none());
            } else {
                assert_eq!(plan.known_secrets, vec!["sk-fixture-openai"]);
            }
            assert_eq!(plan.turn["input"][0]["text"], "Check service availability");
        }
    }
}

#[test]
fn other_codex_providers_and_claude_full_access_do_not_offer_the_request() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (context, run) = (ctx(&root), scope(&root));
    let owners = sources(Arc::default(), Arc::default());
    for reservation in [
        gateway_reservation("codex", "grok", "grok-4", &root),
        Reservation::new("codex", "lmstudio", "Auto"),
        Reservation::new("codex", "openai-compatible-local", "local-model"),
        codex_engine_reservation(&root.join("codex-local-homes").join("scope")),
    ] {
        let TransportFacts::Codex(facts) = owners
            .transport_with_permission(&context, &run, &reservation, Some(":danger-full-access"))
            .unwrap()
        else {
            panic!("Codex transport expected")
        };
        assert_eq!(
            count_named(&Value::Array(facts.dynamic_tools)),
            0,
            "{}",
            reservation.facts.choice.driver_id
        );
    }
    let claude = Arc::new(Store::default());
    *claude.continuity.lock().unwrap() = Some(Continuity::ClaudeStart {
        session_id: "e6402432-1044-4bd1-8de7-54f842e56492".into(),
    });
    let plans = native_plans(&root, Arc::default(), claude);
    let claude_request = request(
        "external_agent.run",
        json!({
            "prompt":"Check service availability",
            "nativePermission":{"contractId":"claude-code","value":"bypassPermissions",
                "native":{"permissionMode":"bypassPermissions"}}
        }),
    );
    let reservation = Reservation::new("claude-code", "anthropic-cli", "claude-opus-4-8");
    let NativeActorPlan::Claude(plan) = plans
        .prepare(&context, &run, &reservation, &claude_request)
        .unwrap()
    else {
        panic!("Claude plan expected")
    };
    assert_eq!(plan.launch_options["permissionMode"], "bypassPermissions");
    assert!(!plan.launch_options.to_string().contains(ONCE));
    assert!(!plan.initial_input.to_string().contains(ONCE));
    assert!(plan.mcp.is_none());
    let local = deepseek_reservation("creator-local:qwen3.8:27b", true, &root);
    let mut call = request(
        "external_agent.run",
        json!({"prompt":"Check service availability"}),
    );
    call.policy_context = json!({"permissionMode":"edit"});
    let NativeActorPlan::Deepseek(local_plan) =
        plans.prepare(&context, &run, &local, &call).unwrap()
    else {
        panic!("Deepseek plan expected")
    };
    assert!(!local_plan.requests.is_empty());
    assert!(local_plan
        .requests
        .iter()
        .all(|(method, params)| !method.contains(ONCE) && !params.to_string().contains(ONCE)));
}

#[test]
fn the_mcp_bridges_neither_list_nor_forward_the_request() {
    let temp = tempfile::tempdir().unwrap();
    let env = ToolEnv::default();
    let all = Offer {
        browser: Some(true),
        user_browser: None,
        preview: Some(true),
        peer: true,
        wake: Some(true),
        supabase: true,
        computer: true,
        automation: true,
        missions: true,
        android: true,
        pages: true,
        reactions: true,
        suggest_tasks: true,
    };
    assert!(!agents_tools::catalog().to_string().contains(ONCE));
    for harness in [agents_tools::Harness::Claude, agents_tools::Harness::Gemini] {
        let offer = harness.narrow(all);
        let options = agents_tools::bridge_flags(
            &env,
            offer,
            harness,
            RunOptions::new(temp.path(), temp.path().join("never-started"), "run-1"),
        );
        let session = BridgeSession::new(&options.flags);
        let Action::Reply(list) =
            session.prepare(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
        else {
            panic!("tools/list must reply")
        };
        let tools = list["result"]["tools"].as_array().unwrap();
        assert!(
            !tools.is_empty(),
            "a disabled bridge is not a negative control"
        );
        assert!(!list.to_string().contains(ONCE));
        let call = |name: &str| {
            session.prepare(&json!({
            "jsonrpc":"2.0","id":2,"method":"tools/call",
            "params":{"name":name,"arguments":{"url":"https://api.example.com/check","purpose":"Check"}}
        }).to_string())
        };
        assert!(matches!(
            call("codevalanche_page_guide"),
            Action::Post { .. }
        ));
        let Action::Reply(refusal) = call(ONCE) else {
            panic!("unknown MCP tool must be refused locally")
        };
        assert_eq!(refusal["error"]["code"], -32602);
        let handler = agents_tools::mcp_handler(
            env.clone(),
            None,
            scope(temp.path()),
            "run-1".into(),
            offer,
            None,
        );
        let reply = handler(
            json!({"kind":"custody","tool":ONCE,"arguments":{}}),
            Cancellation::default(),
        );
        assert_eq!(reply.unwrap_err(), "claude_permission_bridge_tool_unknown");
    }
}

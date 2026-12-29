//! Admission only. An empty environment stops each adapter before store
//! access, credential leasing or a launch. These cases also run on Windows.
use codevalanche_agent_runtime::{
    acp_connections::admission as acp, dedicated::NoCredentials, muse::admission as muse,
    opencode::admission as opencode, pi::admission as pi,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

const DRIVERS: [&str; 4] = ["pi", "muse", "opencode", "acp"];

fn fixture(driver: &str) -> (Value, Value) {
    let choice = json!({
        "kind": "agent_default", "connectionId": "fixture",
        "driverId": driver, "harnessId": driver
    });
    let policy = json!({"modelChoice": choice, "workspace": {"rootRef": "local:demo/work"}});
    let input = json!({
        "modelChoice": choice, "workspaceRoot": "demo/unused/../work", "prompt": "fixture"
    });
    (policy, input)
}

fn refusal(driver: &str, policy_context: &Value, input: &Value, run_id: Option<&str>) -> String {
    let env = &BTreeMap::new();
    let workspace = Path::new("demo/work");
    match driver {
        "pi" => pi::admit(
            &pi::Request { input, policy_context, run_id, workspace, env },
            &NoCredentials,
        ).err(),
        "muse" => muse::admit(
            &muse::Request { input, policy_context, run_id, workspace, env },
            &NoCredentials,
        ).err(),
        "opencode" => opencode::admit(
            &opencode::Request { input, policy_context, run_id, workspace, env },
            &NoCredentials,
            &uuid::Uuid::new_v4().simple().to_string(),
        ).err(),
        "acp" => acp::admit(&acp::Request {
            input, policy_context, workspace, env, platform: "win32",
        }).err(),
        _ => unreachable!(),
    }.expect("a request without a store must never be admitted")
}

#[test]
fn refusal_order_keeps_driver_specific_run_requirements() {
    for driver in DRIVERS {
        let (mut policy, mut input) = fixture(driver);
        input["modelChoice"]["connectionId"] = json!("other");
        policy["workspace"]["rootRef"] = json!("remote:demo/work");
        input["prompt"] = json!(" ");
        let check = |policy: &Value, input: &Value, run, suffix: &str| {
            assert_eq!(refusal(driver, policy, input, run), format!("{driver}_{suffix}"));
        };
        check(&policy, &input, None, "model_binding_changed");
        input["modelChoice"]["connectionId"] = json!("fixture");
        let reason = match driver {
            "pi" | "muse" => "run_binding_required",
            _ => "workspace_binding_changed",
        };
        check(&policy, &input, None, reason);
        check(&policy, &input, Some(""), reason);
        check(&policy, &input, Some("run"), "workspace_binding_changed");
        policy["workspace"]["rootRef"] = json!("local:demo/other");
        check(&policy, &input, Some("run"), "workspace_binding_changed");
        policy["workspace"]["rootRef"] = json!("local:demo/work");
        check(&policy, &input, Some("run"), "prompt_required");
        input["prompt"] = json!("fixture");
        check(&policy, &input, Some("run"), "connection_unavailable");
    }
}

#[test]
fn parameter_units_and_effort_rules_are_not_interchangeable() {
    for driver in DRIVERS {
        let (policy, mut input) = fixture(driver);
        let check = |input: &Value, suffix: &str| {
            assert_eq!(refusal(driver, &policy, input, Some("run")), format!("{driver}_{suffix}"));
        };
        input["nativeParameter"] = json!({"name": "x".repeat(128), "value": "🧪".repeat(128)});
        check(&input, "option_unavailable");
        input["nativeParameter"]["value"] = json!("🧪".repeat(129));
        check(&input, "connection_unavailable");
        input["nativeParameter"] = Value::Null;
        input["reasoningEffort"] = json!(" high ");
        match driver {
            "pi" | "muse" => check(&input, "option_unavailable"),
            _ => check(&input, "connection_unavailable"),
        }
        input["reasoningEffort"] = json!("high");
        match driver {
            // An ACP agent names its own levels, so its stored connection is read before the level is judged.
            "acp" => check(&input, "connection_unavailable"),
            _ => check(&input, "option_unavailable"),
        }
        input["reasoningEffort"] = Value::Null;
        input["nativePermission"] = json!("unknown");
        if driver == "opencode" {
            check(&input, "option_unavailable");
        }
    }
}

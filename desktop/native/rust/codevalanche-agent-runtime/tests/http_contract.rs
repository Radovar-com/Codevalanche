pub use codevalanche_agent_runtime::{AgentError, AgentResult};
#[path = "../src/http/input.rs"]
mod input;
#[path = "../src/http/routes.rs"]
mod routes;
use serde_json::Value;
#[test]
fn actual_route_schemas_preserve_optional_nullable_unknown_and_opaque_values() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/http-node.json"
    ))
    .unwrap();
    for row in fixture["cases"].as_array().unwrap() {
        let result = input::parse(row["schema"].as_str().unwrap(), &row["input"]);
        if row["ok"] == true {
            assert_eq!(
                result.unwrap(),
                row["result"],
                "{} {:?}",
                row["schema"],
                row["input"]
            )
        } else {
            assert!(result.is_err(), "{} {:?}", row["schema"], row["input"])
        }
    }
}
#[test]
fn route_table_covers_all_retained_methods_actions_and_implicit_methods() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/http-node.json"
    ))
    .unwrap();
    // The frozen inventory predates subagents, workspace close and the live stream.
    assert_eq!(routes::ROUTES.len(), 40);
    assert_eq!(
        routes::ROUTES
            .iter()
            .map(|route| route.methods.len())
            .sum::<usize>(),
        55
    );
    let live = routes::route_for("/api/codevalanche-desktop/agent/live/stream").unwrap();
    assert_eq!(live.definition.action("GET"), Some("agent.run"));
    assert_eq!(live.definition.action("HEAD"), Some("agent.run"));
    assert_eq!(live.definition.action("POST"), None);
    assert_eq!(live.definition.allowed_methods(), ["GET", "HEAD", "OPTIONS"]);
    let subagents = routes::route_for("/api/codevalanche-desktop/agent/runs/run-fixture/subagents").unwrap();
    assert_eq!(subagents.definition.action("POST"), Some("agent.run"));
    assert_eq!(subagents.definition.action("GET"), None);
    let close = routes::route_for("/api/codevalanche-desktop/agent/workspace-close").unwrap();
    assert_eq!(close.definition.action("POST"), Some("workspace.edit"));
    assert_eq!(close.definition.action("GET"), None);
    assert_eq!(close.definition.allowed_methods(), ["OPTIONS", "POST"]);
    for row in fixture["routes"].as_array().unwrap() {
        let path = row["path"]
            .as_str()
            .unwrap()
            .replace("[runId]", "run-fixture")
            .replace("[workspaceId]", "workspace-fixture")
            .replace("[conversationId]", "conversation-fixture");
        let route = routes::route_for(&path).expect(&path);
        assert_eq!(route.definition.path, row["path"]);
        for method in row["methods"].as_array().unwrap() {
            assert_eq!(
                route.definition.action(method["method"].as_str().unwrap()),
                method["action"].as_str()
            );
        }
        assert_eq!(
            route.definition.action("HEAD"),
            route.definition.action("GET")
        );
        assert!(route.definition.allowed_methods().contains(&"OPTIONS"));
        if path.contains("run-fixture") {
            assert_eq!(route.params.get("runId"), Some(&"run-fixture"));
        }
        if path.contains("workspace-fixture") {
            assert_eq!(route.params.get("workspaceId"), Some(&"workspace-fixture"));
        }
    }
    assert!(routes::route_for("/api/codevalanche-desktop/agent/runs//input").is_none());
    assert!(
        routes::route_for("/api/codevalanche-desktop/agent/runs/run-fixture/input/extra").is_none()
    );
}

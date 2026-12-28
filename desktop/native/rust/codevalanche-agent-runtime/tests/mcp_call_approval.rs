//! A call to a connected server's tool runs only after the person allowed exactly that call:
//! the same tool, the same arguments, the same request on the screen.
use codevalanche_agent_runtime::{kernel, runtime::policy};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn call(arguments: Value, lease: &str) -> Value {
    // The arguments' own fingerprint: keys in order, no spaces.
    let ordered: std::collections::BTreeMap<&String, &Value> = arguments.as_object().unwrap().iter().collect();
    let digest = format!("{:x}", Sha256::digest(serde_json::to_string(&ordered).unwrap()));
    json!({"serverId": "docs", "toolName": "search_docs", "schemaRevision": "a".repeat(64),
        "discoveryLeaseId": lease, "arguments": arguments, "argumentsSha256": digest})
}
fn first() -> Value {
    call(json!({"limit": 5, "query": "Codevalanche"}), "lease_0123456789abcdef")
}
fn tool(input: Value) -> Value {
    json!({"toolCallId": "mcp_tool_1", "capabilityId": "mcp.call", "providerId": "mcp-client", "input": input})
}
fn event(seq: u64, kind: &str, payload: Value) -> Value {
    json!({"v": 1, "runId": "run_1", "seq": seq, "ts": "2026-07-17T01:00:00.000Z", "kind": kind, "payloadV": 1, "payload": payload})
}
fn requested(input: Value) -> Vec<Value> {
    let mut asked = tool(input);
    asked["cancelPolicy"] = json!("boundary_only");
    vec![
        // The run's own permissions already allow plugins: that is not enough for a call.
        event(1, "run.started", json!({"actor": {"id": "local-user", "kind": "local_user"}, "workspace": {"id": "workspace_1", "rootRef": "local:C:/repo"},
            "permissionSnapshot": [{"scope": "plugin.execute", "grant": "auto", "boundary": "run"}]})),
        event(2, "tool.requested", asked),
    ]
}
fn approval(seq: u64, kind: &str, input: &Value, call_id: &str) -> Value {
    let grant = match kind { "approval.requested" => "ask", "approval.batched" => "batch", _ => "auto" };
    event(seq, kind, json!({"approvalId": "approval_1", "scope": "plugin.execute", "grant": grant, "boundary": "run", "toolCallId": call_id,
        "capabilityId": "mcp.call", "providerId": "mcp-client", "riskKey": policy::tool_risk(&json!({}), &tool(input.clone()))}))
}
fn next(events: &[Value]) -> Value {
    let state: Value = serde_json::from_str(&kernel::replay_for_wire(events).unwrap().json_stringify()).unwrap();
    let mut actions = policy::next_actions(&state, events);
    assert_eq!(actions.len(), 1, "{actions:?}");
    actions.remove(0)
}

#[test]
fn a_call_is_named_by_its_server_tool_schema_and_arguments_not_by_its_lease() {
    let risk = |input: Value| policy::tool_risk(&json!({}), &tool(input));
    let named = risk(first()).unwrap();
    assert!(named.strip_prefix("mcp.call:v1:").is_some_and(|hash| hash.len() == 64), "{named}");
    assert_eq!(risk(call(json!({"query": "Codevalanche", "limit": 5}), "lease_aaaaaaaaaaaaaaaa")).unwrap(), named);
    for (key, value) in [("serverId", "mail"), ("toolName", "delete_docs"), ("schemaRevision", "b")] {
        let mut other = first();
        other[key] = json!(value);
        assert_ne!(risk(other).unwrap(), named, "{key}");
    }
    assert_ne!(risk(call(json!({"limit": 5, "query": "Different"}), "lease_0123456789abcdef")).unwrap(), named);
    // Arguments changed under the fingerprint that was shown name nothing at all.
    let mut swapped = first();
    swapped["arguments"]["query"] = json!("Different");
    assert_eq!(risk(swapped), None);
}

#[test]
fn a_call_waits_for_the_exact_approval_of_this_very_call() {
    assert_eq!(policy::requirement("mcp.search"), json!({"scope": "plugin.execute", "defaultGrant": "auto"}));
    assert_eq!(policy::requirement("mcp.call"), json!({"scope": "plugin.execute", "defaultGrant": "ask"}));
    let input = first();
    let asks = next(&requested(input.clone()));
    assert_eq!((asks["type"].as_str().unwrap(), asks["toolCallId"].as_str().unwrap()), ("request_approval", "mcp_tool_1"));
    assert_eq!(asks["riskKey"], json!(policy::tool_risk(&json!({}), &tool(input.clone())).unwrap()));

    let answered = |input: Value, card: &str, answer: &str, kind: &str| {
        let mut events = requested(input);
        events.push(approval(3, "approval.requested", &first(), card));
        events.push(approval(4, kind, &first(), answer));
        next(&events)["type"].clone()
    };
    let (this, other) = ("mcp_tool_1", "mcp_tool_other");
    assert_eq!(answered(input.clone(), this, this, "approval.granted"), "call_provider");
    assert_eq!(answered(input.clone(), this, this, "approval.batched"), "request_approval", "an answer for many is not one for this");
    assert_eq!(answered(input.clone(), other, this, "approval.granted"), "request_approval", "the card was for another call");
    assert_eq!(answered(input, this, other, "approval.granted"), "request_approval", "the answer was for another call");
    assert_eq!(answered(call(json!({"query": "changed"}), "lease_0123456789abcdef"), this, this, "approval.granted"), "request_approval", "other arguments");
}

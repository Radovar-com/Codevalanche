#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;

use codevalanche_agent_runtime::actors::gemini::{
    build_args, project_wire_line, read_usage, Collector,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
fn chunks(input: &Value) -> Vec<String> {
    if let Some(n) = input["toolCount"].as_u64() {
        return (0..n)
            .map(|i| {
                format!(
                    "{}\n",
                    json!({"type":"tool_use","tool_id":format!("tool-{i}"),"tool_name":"test"})
                )
            })
            .collect();
    }
    if input["messageRepeat"].is_object() {
        return(0..input["messageRepeat"]["frames"].as_u64().unwrap()).map(|_|format!("{}\n",json!({"type":"message","role":"assistant","content":input["messageRepeat"]["character"].as_str().unwrap().repeat(input["messageRepeat"]["count"].as_u64().unwrap() as usize),"delta":true}))).collect();
    }
    if let Some(n) = input["oversized"].as_u64() {
        return vec![
            "x".repeat(n as usize),
            "{\"type\":\"result\",\"status\":\"success\"}\n".into(),
        ];
    }
    input["chunks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().into())
        .collect()
}

#[test]
fn diagnostics_never_restore_owner_known_secrets_including_json_escapes() {
    for secret in ["f1xtureOpaqueValue42", "f1xture\"Quote\\Slash\nValue42"] {
        for frame in [
            json!({"type":"error","message":secret,"reason":secret}),
            json!({"type":"error","severity":"warning","message":secret}),
            json!({"type":"result","status":"error","error":{"type":secret,"message":secret}}),
            json!({"type":"tool_result","status":"error","tool_id":"tool","error":{"message":secret}}),
        ] {
            let output=project_wire_line(&format!("{frame}\n"), &[secret.into()]);
            let decoded:Value=serde_json::from_str(&output).unwrap();
            assert!(!decoded.to_string().contains(&serde_json::to_string(secret).unwrap()), "secret restored: {decoded}");
            assert!(output.contains("[REDACTED]"));
            assert!(!output.contains("f1xture"), "secret fragment restored: {output}");
            assert!(output.ends_with('\n') && output.matches('\n').count() == 1);
        }
    }
}

/// Gemini's own lines, read and passed on as the removed TypeScript did.
#[test]
fn gemini_is_read_as_recorded() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/gemini-node.json")).unwrap();
    let mut out = frozen::Frozen::default();
    let cases = |area: &str| fixture[area].as_array().unwrap().clone();
    for case in cases("cases") {
        let mut collector = Collector::new(case["input"]["diagnosticOnly"] == true);
        for chunk in chunks(&case["input"]) {
            collector.push(&chunk);
        }
        collector.end();
        let mut snapshot = collector.snapshot();
        let answer = snapshot.as_object_mut().unwrap().remove("assistantMessage").unwrap();
        let answer = answer.as_str().unwrap();
        snapshot["assistantMessageSha256"] = json!(hash(answer));
        snapshot["assistantMessageUtf16Length"] = json!(answer.encode_utf16().count());
        out.row(case["input"]["name"].as_str().unwrap(), &json!([case["snapshot"], case["deltasSha256"]]), &json!([snapshot, hash(&collector.take_deltas().concat())]));
    }
    for (at, case) in cases("args").iter().enumerate() {
        out.row(&format!("arguments {at}"), &case["output"], &json!(build_args(&case["input"]).unwrap()));
    }
    for (at, case) in cases("wires").iter().enumerate() {
        let passed: String = case["chunks"].as_array().unwrap().iter().map(|line| project_wire_line(line.as_str().unwrap(), &[])).collect();
        out.row(&format!("line {at}"), &case["output"], &json!(passed));
    }
    for (at, case) in cases("usages").iter().enumerate() {
        out.row(&format!("usage {at}"), &case["output"], &read_usage(&case["input"]));
    }
    out.same();
}

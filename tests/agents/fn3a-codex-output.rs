#[path = "fn3a-node-support.rs"]
mod node_support;
use codevalanche_codex_adapter::OutputProjector;
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
#[test]
fn native_output_matches_actual_typescript_evidence_and_assistant_envelopes() {
    let mut scenarios = Vec::new();
    for chunks in [
        vec!["ordinary prose src/lib/a.ts https://example.test/raw 401 false-id"],
        vec!["OPENAI_API_KEY=", "false-r08-", "value", "\nPORT=3000"],
        vec!["PASSWORD=\"false-value ordinary-tail", "\"\nPORT=3000"],
        vec!["PASSWORD=\"false-value ordinary-tail"],
        vec!["sk-", "r08fal", "se-value"],
        vec!["ghp_", "r08fal", "se-value"],
        vec!["sk-", "etch of src/lib/a.ts"],
        vec!["{\"id\":\"plain\",", "\"status\":200}"],
        vec!["{\"id\":\"plain\",", " invalid ordinary"],
    ] {
        scenarios.push(json!({"actions":chunks.iter().map(|delta|json!({"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":delta},"flush":true})).collect::<Vec<_>>()}));
    }
    scenarios.push(json!({"known":["401"],"actions":[{"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"{\"401\":\"ordinary\",\"status\":401,\"seq\":900719925474099312345,\"message\":\"cred "},"flush":true},{"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"401 rejected\",\"escaped\":\"\\u0034\\u0030\\u0031\"}"},"flush":true}]}));
    scenarios.push(json!({"known":["opaque-r08-key"],"actions":[
 {"method":"item/started","params":{"item":{"id":"opaque-r08-key","type":"commandExecution","commandActions":[{"command":"ordinary opaque-r08-key 401","id":"opaque-r08-key"}]}}},
 {"method":"turn/plan/updated","params":{"plan":[{"text":"ordinary opaque-r08-key 401","ordinal":401}]}},
 {"method":"item/commandExecution/outputDelta","params":{"threadId":"t","turnId":"u","itemId":"cmd","delta":"TOKEN=getToken(); SECRET=settings.SECRET; API_KEY=process.env.TOKEN;"}},
 {"method":"error","params":{"error":{"message":"SECRET=-----BEGIN PRIVATE KEY-----\nbody\n-----END PRIVATE KEY-----\nRepair suffix. opaque-r08-key","additionalDetails":"ordinary opaque-r08-key 401"},"futureText":"TOKEN=getToken()"}},
 {"method":"item/completed","params":{"item":{"type":"imageGeneration","id":"image","result":"base64-kept-by-caller"}}},
 {"method":"turn/completed","params":{"threadId":"t","turnId":"u","status":"completed"}}
 ]}));
    for store in [
        json!({"ok":true,"ref":{"id":"a".repeat(64),"sha256":"a".repeat(64),"sizeBytes":123,"mimeType":"image/png"}}),
        json!({"ok":false,"reason":"too_large"}),
        json!({"ok":false,"reason":"write_failed"}),
    ] {
        scenarios.push(json!({"store":store,"actions":[{"method":"item/completed","params":{"threadId":"t","turnId":"u","item":{"id":"picture","type":"image_generation","result":"opaque-base64","status":"completed"}}}]}));
    }
    scenarios.push(json!({"actions":[{"method":"future/event","params":{"z":"last","2":{"url":"https://example.test/two"},"1":{"url":"https://example.test/one"},"whole":1.0,"large":1e21,"small":1e-7,"negativeZero":-0.0}}]}));
    scenarios.push(json!({"actions":[
      {"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"PASSWORD=\"false-value ordinary-tail"},"flush":true},
      {"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"b","delta":"ordinary neighbour"},"flush":true},
      {"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"\"\nPORT=3000"},"flush":true},
      {"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"next-turn","itemId":"a","delta":"ordinary next turn"},"flush":true}
    ]}));
    let actual: Vec<_> = scenarios
        .iter()
        .map(|scenario| {
            let known = scenario["known"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
            let mut p = OutputProjector::new(known);
            if scenario["store"].is_object() {
                let store = scenario["store"].clone();
                p.set_image_store(Box::new(move |_| {
                    if store["ok"] == true {
                        codevalanche_codex_adapter::ImageStoreResult::Kept(store["ref"].clone())
                    } else {
                        codevalanche_codex_adapter::ImageStoreResult::Refused(
                            store["reason"].as_str().unwrap().into(),
                        )
                    }
                }));
            }
            for action in scenario["actions"].as_array().unwrap() {
                p.advance(action["at"].as_u64().unwrap_or(0));
                p.push(action["method"].as_str().unwrap(), action["params"].clone());
                if action["flush"] == true {
                    p.flush();
                }
            }
            p.finish();
            let safe = p.safe_answer();
            p.dispose();
            json!({"events":p.take_events(),"raw":p.raw_answer(),"safe":safe})
        })
        .collect();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let mut child = Command::new(node_support::node_path())
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-output-reference.mts"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(&scenarios).unwrap().as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let expected: Value = serde_json::from_slice(&out.stdout).unwrap();
    for (i, (a, e)) in actual.iter().zip(expected.as_array().unwrap()).enumerate() {
        assert_eq!(a, e, "scenario {i}");
    }
}

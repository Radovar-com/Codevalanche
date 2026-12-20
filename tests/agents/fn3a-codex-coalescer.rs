#[path = "fn3a-node-support.rs"]
mod node_support;
use codevalanche_codex_adapter::OutputCoalescer;
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
#[test]
fn text_batches_match_actual_typescript_for_timing_identity_and_boundaries() {
    let scenarios = json!([
    {"config":{"windowMs":100,"leadingEdge":true,"maxBytes":8},"actions":[
     {"at":0,"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"é"}},
     {"at":1,"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"b"}},
     {"at":2,"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"c"}},
     {"at":100,"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"b","delta":"second"}},
     {"at":101,"method":"item/commandExecution/outputDelta","params":{"threadId":"t","turnId":"u","itemId":"b","delta":"command"}},
     {"at":102,"method":"turn/completed","params":{"turnId":"u"}},
     {"at":201,"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"finish"}},
     {"at":202,"op":"flush"},{"at":203,"op":"dispose"}]},
    {"config":{"windowMs":25,"leadingEdge":false,"maxBytes":8},"actions":[
     {"at":0,"method":"item/commandExecution/outputDelta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"éé"}},
     {"at":25,"method":"item/commandExecution/outputDelta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"1234","futureMetadata":1}},
     {"at":26,"method":"item/commandExecution/outputDelta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"5678","futureMetadata":1}},
     {"at":27,"method":"item/commandExecution/outputDelta","params":{"threadId":"t","turnId":"u","itemId":"a","delta":"a","futureMetadata":2}},
     {"at":28,"method":"item/commandExecution/outputDelta","params":{"threadId":"t","turnId":"u","itemId":"b","delta":"b"}},
     {"at":29,"method":"item/commandExecution/outputDelta","params":{"itemId":"b","delta":"missing ids"}},
     {"at":30,"op":"dispose"}]}
    ]);
    let actual: Vec<_> = scenarios
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            let c = &s["config"];
            let mut batch = OutputCoalescer::new(
                c["windowMs"].as_u64().unwrap(),
                c["maxBytes"].as_u64().unwrap() as usize,
                c["leadingEdge"] == true,
            );
            let mut out = Vec::new();
            for action in s["actions"].as_array().unwrap() {
                batch.advance(action["at"].as_u64().unwrap());
                match action["op"].as_str() {
                    Some("flush") | Some("dispose") => batch.flush(),
                    _ => batch.push(action["method"].as_str().unwrap(), action["params"].clone()),
                }
                out.extend(batch.take_events());
            }
            batch.flush();
            out.extend(batch.take_events());
            out
        })
        .collect();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let mut child = Command::new(node_support::node_path())
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-coalescer-reference.mts"))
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
    assert_eq!(json!(actual), expected);
}

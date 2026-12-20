#[path = "fn3a-node-support.rs"]
mod node_support;
use codevalanche_codex_adapter::Protocol;
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
fn reference(cases: &Value) -> Value {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let node = node_support::node_path();
    let mut child = Command::new(node)
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-wire-reference.mts"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(cases).unwrap().as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}
// Base64 keeps arbitrary UTF-8 splits identical between runtimes.
fn base64(bytes: &[u8]) -> String {
    const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in bytes.chunks(3) {
        let n = ((c[0] as u32) << 16)
            | ((c.get(1).copied().unwrap_or(0) as u32) << 8)
            | c.get(2).copied().unwrap_or(0) as u32;
        out.push(A[((n >> 18) & 63) as usize] as char);
        out.push(A[((n >> 12) & 63) as usize] as char);
        out.push(if c.len() > 1 {
            A[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            A[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}
#[test]
fn protocol_frames_and_failures_match_actual_typescript_session() {
    let recordings:Vec<(bool,Vec<Value>,Vec<Vec<u8>>,bool)>=vec![
  (true,vec![json!({"method":"initialize","params":{}})],vec![b"{\"method\":\"thread/started\",\"params\":{\"threadId\":\"t\"}}\r\n".to_vec(),b"{\"id\":1,\"result\":{\"okay\":true}}\n".to_vec(),b"{\"id\":\"q\",\"method\":\"item/tool/requestUserInput\",\"params\":{}}\n".to_vec()],true),
  (false,vec![],vec![b"{\"id\":1,\"method\":\"approval\"}\n".to_vec()],true),
  (true,vec![],vec![b"[]\n".to_vec()],true),
  (true,vec![],vec![b"{\"method\":\"incomplete\"}".to_vec()],true),
  (true,vec![],vec![b"{\"id\":4,\"result\":{}}\n".to_vec()],true),
  (true,vec![json!({"method":"thread/resume","params":{"threadId":"t"}})],vec![b"{\"id\":1,\"error\":{\"code\":-32600,\"message\":\"thread t already has an active writer\"}}\n".to_vec()],true),
  (true,vec![json!({"method":"thread/fork","params":{"threadId":"t"}})],vec![b"{\"id\":1,\"error\":{\"code\":-32602,\"message\":\"no rollout found for thread id t\"}}\n".to_vec()],true),
  (true,vec![],vec![b"{\"method\":\"item/agentMessage/delta\",\"params\":{\"delta\":\"caf\xc3".to_vec(),b"\xa9\"}}\n".to_vec()],true),
 ];
    let cases:Vec<_>=recordings.iter().map(|(interactive,requests,chunks,end)|json!({"interactive":interactive,"requests":requests,"chunks":chunks.iter().map(|c|base64(c)).collect::<Vec<_>>(),"end":end})).collect();
    let actual: Vec<_> = recordings
        .iter()
        .map(|(interactive, requests, chunks, end)| {
            let mut p = Protocol::new(*interactive);
            let writes: Vec<_> = requests
                .iter()
                .map(|r| {
                    p.request(r["method"].as_str().unwrap(), r["params"].clone())
                        .unwrap()
                })
                .collect();
            for chunk in chunks {
                p.feed(chunk);
            }
            if *end {
                p.end();
            }
            p.dispose();
            json!({"writes":writes,"events":p.events(),"responses":p.responses()})
        })
        .collect();
    assert_eq!(json!(actual), reference(&json!(cases)));
}

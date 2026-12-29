use codevalanche_codex_adapter::Protocol;
use serde_json::{json, Value};
#[path = "../support/frozen.rs"]
mod frozen;

/// What the removed TypeScript session wrote and reported for the same frames, recorded before it left.
const RECORDED: &str = include_str!("../fixtures/codex-wire-frozen.json");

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
    let recorded: Vec<Value> = serde_json::from_str(RECORDED).unwrap();
    assert_eq!(recorded.len(), actual.len());
    let mut rows = frozen::Frozen::default();
    for (index, (recorded, native)) in recorded.iter().zip(&actual).enumerate() {
        rows.row(&format!("recording {index}"), recorded, native);
    }
    rows.same();
}

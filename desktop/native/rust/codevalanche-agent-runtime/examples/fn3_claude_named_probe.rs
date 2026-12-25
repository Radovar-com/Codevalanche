//! Synthetic stream for a result that explicitly names the delivered user messages.
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

const SESSION: &str = "11111111-1111-4111-8111-111111111111";
fn emit(value: Value) {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}
fn assistant(id: &str) -> Value {
    json!({"type":"assistant","parent_tool_use_id":null,"message":{"id":id,"model":"fixture-model","content":[{"type":"text","text":format!("{id} text")}]}})
}
fn replay(content: &Value) -> Value {
    json!({"type":"user","isReplay":true,"parent_tool_use_id":null,"message":{"role":"user","content":content}})
}
fn result(text: &str) -> Value {
    json!({"type":"result","subtype":"success","is_error":false,"result":text,"session_id":SESSION,"usage":{"input_tokens":1,"output_tokens":2}})
}

fn main() {
    let mode = std::env::var("FN3_STEER_MODE").unwrap();
    let mut initial_uuid = Value::Null;
    for line in io::stdin().lock().lines() {
        let frame: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if frame["type"] != "user" {
            continue;
        }
        if initial_uuid.is_null() {
            initial_uuid = frame["uuid"].clone();
            assert!(initial_uuid.is_string());
            emit(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model","permissionMode":"default"}));
            emit(replay(&frame["message"]["content"]));
            emit(assistant("before"));
            continue;
        }
        let follow_up = &frame["uuid"];
        assert!(initial_uuid.is_string() && follow_up.is_string());
        assert_ne!(&initial_uuid, follow_up);
        let split = mode == "split-results";
        if split {
            let mut first = result("before text");
            first["user_message_uuids"] = json!([initial_uuid]);
            emit(first);
            emit(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
        }
        let mut user = replay(&frame["message"]["content"]);
        user["uuid"] = follow_up.clone();
        user["session_id"] = json!(SESSION);
        emit(user);
        emit(assistant("after"));
        if !split {
            let mut unrelated = result("unrelated");
            unrelated["user_message_uuids"] = json!(["33333333-3333-4333-8333-333333333333"]);
            emit(unrelated);
        }
        let mut last = result("after text");
        last["user_message_uuids"] = if split { json!([follow_up]) } else { json!([initial_uuid, follow_up]) };
        // A nonterminal collector records this status. Keep stdin open so
        // an exit cannot complete the run in place of its last result.
        let marker = json!({"type":"system","subtype":"status","status":null,"session_id":SESSION});
        let mut out = io::stdout().lock();
        writeln!(out, "{last}\n{marker}").unwrap();
        out.flush().unwrap();
    }
}

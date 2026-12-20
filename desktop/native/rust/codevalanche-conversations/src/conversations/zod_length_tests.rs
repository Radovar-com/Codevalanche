//! Replays scripts/fn3/zod-length-oracle.mts for the conversation and message
//! schemas: zod 4 counts code points, where `JsString::len` counts UTF-16 units.
use serde_json::{json, Value};

#[test]
fn conversation_schemas_measure_strings_as_zod_does() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../../tests/fixtures/fn3-agent-runtime/zod-length-node.json")).unwrap();
    let mut seen = 0;
    for case in fixture["cases"].as_array().unwrap().iter().filter(|c| c["id"].as_str().unwrap().starts_with("conversations.")) {
        for v in case["values"].as_array().unwrap() {
            let value = fixture["units"][v["unit"].as_str().unwrap()].as_str().unwrap().repeat(v["count"].as_u64().unwrap() as usize);
            let taken = match case["id"].as_str().unwrap() {
                "conversations.message.title" => {
                    let mut message: crate::messages::Message = serde_json::from_value(json!({"id":"m1","conversationId":"c1","role":"user","title":value,"body":"b","createdAt":"2026-01-01T00:00:00.000Z"})).unwrap();
                    crate::messages::validate(&mut message).is_ok()
                }
                "conversations.summary.title" => {
                    let row: super::Summary = serde_json::from_value(json!({"id":"c1","workspaceId":"w1","title":value,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","pinned":false,"archived":false})).unwrap();
                    // Past the title rule: "conversation_summary_invalid" before any other check.
                    match super::normalize(row) {
                        Ok(_) => true,
                        Err(e) => {
                            assert_eq!(e.to_string().contains("conversation_summary_invalid"), true, "{e}");
                            false
                        }
                    }
                }
                other => panic!("unreplayed case {other}"),
            };
            seen += 1;
            assert_eq!(taken, v["ok"] == true, "{}: {v}", case["id"]);
        }
    }
    assert_eq!(seen, 16);
}

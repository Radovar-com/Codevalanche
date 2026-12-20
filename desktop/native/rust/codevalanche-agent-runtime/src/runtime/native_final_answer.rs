//! Terminal answer selection from the provider's structured evidence. Live
//! deltas and the complete provider transcript remain unchanged.
use serde_json::{json, Value};

pub(super) struct FinalAnswer {
    pub text: String,
    pub provenance: Value,
}

pub(super) fn project(events: &[Value], tool_call_id: &str) -> Option<FinalAnswer> {
    if tool_call_id.is_empty() || events.iter().any(|event| event["kind"] == "run.cancel_requested") {
        return None;
    }
    let mut selected = None;
    for event in events {
        let payload = &event["payload"];
        if event["kind"] != "evidence.added" || payload["kind"] != "stream_json"
            || payload["capabilityId"] != "external_agent.run" || payload["toolCallId"] != tool_call_id
        {
            continue;
        }
        let Some(seq) = event["seq"].as_u64().filter(|seq| *seq > 0) else { continue };
        let Some(content) = payload["content"].as_str() else { continue };
        let Ok(frame) = serde_json::from_str::<Value>(content) else { continue };
        let semantic = frame["schema"] == "codevalanche.harness_semantic_event.v1";
        let raw = if semantic { &frame["raw"] } else { &frame };
        let (source, body) = if semantic && frame["harnessId"] == "codex"
            && raw["type"] == "item/completed" && raw["item"]["type"] == "agentMessage"
            && raw["item"]["phase"] == "final_answer"
        {
            ("codex_final_answer", raw["item"]["text"].as_str().map(str::to_owned))
        } else if (!semantic || matches!(frame["harnessId"].as_str(), Some("claude" | "claude-code")))
            && raw["type"] == "result" && raw["parent_tool_use_id"].is_null()
        {
            if raw["is_error"] == true {
                selected = None;
                continue;
            }
            if raw["is_error"] != false || (raw["origin"]["kind"] == "task-notification" && raw["num_turns"] == 0) {
                continue;
            }
            let body = raw.get("structured_output").map(Value::to_string)
                .or_else(|| raw["result"].as_str().map(str::to_owned));
            ("claude_result", body)
        } else {
            continue;
        };
        let Some(body) = body.filter(|text| !text.trim().is_empty()) else { continue };
        selected = Some(FinalAnswer { text: body, provenance: json!({
            "schema":"codevalanche.native_final_answer.v1", "source":source,
            "toolCallId":tool_call_id, "evidenceSeq":seq,
        }) });
    }
    selected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence(seq: u64, tool: &str, frame: Value) -> Value {
        json!({"kind":"evidence.added","seq":seq,"payload":{"kind":"stream_json","capabilityId":"external_agent.run","toolCallId":tool,"content":frame.to_string()}})
    }

    fn codex(body: &str) -> Value {
        json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex",
            "raw":{"type":"item/completed","item":{"type":"agentMessage","phase":"final_answer","text":body}}})
    }

    #[test]
    fn a_later_other_tool_or_nested_codex_thread_cannot_replace_the_root_answer() {
        let events = [
            evidence(1, "root", codex("Exact root answer.\n\nI’ll read is legitimate quoted text.")),
            evidence(2, "other", codex("Another tool's answer.")),
            evidence(3, "root", json!({"format":"codevalanche.codex_subagent_thread_event.v1","method":"item/completed","params":codex("Nested thread answer.")})),
        ];
        let answer = project(&events, "root").unwrap();
        assert_eq!(answer.text, "Exact root answer.\n\nI’ll read is legitimate quoted text.");
        assert_eq!(answer.provenance["evidenceSeq"], 1);
    }

    #[test]
    fn a_root_claude_error_revokes_an_earlier_result_but_a_child_error_does_not() {
        let root = evidence(1, "root", json!({"type":"result","is_error":false,"result":"Parent result."}));
        let child = evidence(2, "root", json!({"type":"result","parent_tool_use_id":"child","is_error":true,"result":"Child failed."}));
        assert_eq!(project(&[root.clone(), child], "root").unwrap().text, "Parent result.");
        let error = evidence(3, "root", json!({"type":"result","is_error":true,"result":"Root failed."}));
        assert!(project(&[root, error], "root").is_none());
    }

    #[test]
    fn structured_output_is_preserved_and_cancellation_keeps_the_legacy_transcript() {
        let result = evidence(1, "root", json!({"type":"result","is_error":false,"structured_output":{"status":"verified","count":2}}));
        assert_eq!(serde_json::from_str::<Value>(&project(&[result.clone()], "root").unwrap().text).unwrap(), json!({"status":"verified","count":2}));
        assert!(project(&[json!({"kind":"run.cancel_requested"}), result], "root").is_none());
    }
}

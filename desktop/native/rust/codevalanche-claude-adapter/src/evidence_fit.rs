//! Keeps a recorded Claude frame inside the journal's event limit.
//!
//! The journal refuses an event over 1 MiB, and a refused event FAILS THE
//! WHOLE RUN (`durable_writer_event_too_large`). Owner incident 5 Dec 2026
//! (1.1.78.2, bug 7): a message with five Annotate element pictures (1.75 MB
//! of PNG) went to Claude Code as inline base64 image blocks. The CLI replays
//! the user message (`--replay-user-messages`), so its echo carried 2.3 MB of
//! base64; recording that echo was refused and the run "Failed after 13s"
//! with "The run ended without producing an answer", before Claude answered.
//! The same happens when Claude reads a large picture with its Read tool (the
//! tool result comes back as an inline image).
//!
//! The pictures already reached Claude and the attachment manifest records
//! each one, so the record keeps no picture bytes: an inline `base64` source
//! keeps its type and media type and says how much it left out. Anything still
//! over the budget keeps the head and tail of its longest texts (the Codex
//! adapter's `fit_frame` rule). A frame under the budget with no inline
//! picture stays byte for byte.

use serde_json::Value;

/// The shared fit (`codevalanche_agent_durable_writer::evidence_fit`), the
/// same rule the runtime store applies to every harness's evidence.
pub(crate) fn fit_evidence(frame: &mut Value) {
    codevalanche_agent_durable_writer::evidence_fit::fit_frame(frame)
}

#[cfg(test)]
mod tests {
    use crate::Collector;
    use serde_json::{json, Value};

    /// The journal's own limit (`codevalanche-agent-durable-writer` `MAX_EVENT`)
    /// over the event the runtime writes for one stream_json evidence: the
    /// frame as a JSON string inside `payload.content`.
    fn journal_event_bytes(content: &Value) -> usize {
        json!({"v":1,"runId":format!("run_{}", "a".repeat(64)),"seq":10,"ts":"2026-12-05T10:33:45.172Z","kind":"evidence.added","payloadV":1,
            "payload":{"kind":"stream_json","content":content.to_string(),"toolCallId":format!("external_run_{}", "a".repeat(64)),
            "capabilityId":"external_agent.run","providerId":"external-agent"}})
        .to_string()
        .len()
    }

    fn picture(bytes: usize, seed: u8) -> String {
        // Base64 characters, the size five Annotate PNGs encode to.
        (0..bytes).map(|i| (b'A' + ((i as u8).wrapping_add(seed) % 26)) as char).collect()
    }

    /// Bug 7 (5 Dec 2026, 1.1.78.2): five Annotate pictures, replayed by Claude
    /// Code in its user frame, made an evidence event the journal refused, and
    /// the run failed before Claude answered. Every recorded frame now fits,
    /// keeps the person's text, and the turn still ends with Claude's answer.
    #[test]
    fn a_replayed_message_with_five_annotation_pictures_fits_the_journal() {
        let sizes = [158_765usize, 423_591, 223_213, 252_960, 691_122];
        let mut content = vec![json!({"type":"text","text":"aici nu trebuie sa avem cu caps scris si sus scrie Choose a day"})];
        for (i, size) in sizes.iter().enumerate() {
            content.push(json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":picture(size * 4 / 3, i as u8)}}));
        }
        let session = "11111111-2222-4333-8444-555555555555";
        let init = json!({"type":"system","subtype":"init","session_id":session,"model":"claude-sonnet-5-5","tools":[],"parent_tool_use_id":null});
        let user = json!({"type":"user","session_id":session,"uuid":"u1","parent_tool_use_id":null,"message":{"role":"user","content":content}});
        let answer = json!({"type":"assistant","session_id":session,"uuid":"a1","parent_tool_use_id":null,"message":{"id":"msg_1","model":"claude-sonnet-5-5","content":[{"type":"text","text":"Am făcut modificările."}]}});
        let result = json!({"type":"result","subtype":"success","is_error":false,"session_id":session,"result":"Am făcut modificările.","parent_tool_use_id":null});
        let mut collector = Collector::new(json!({}));
        collector.ingest_stdout(&format!("{init}\n{user}\n{answer}\n{result}\n"));
        let evidence: Vec<&Value> = collector.events.iter().filter(|e| e["type"] == "evidence" && e["kind"] == "stream_json").collect();
        let user_frame = evidence.iter().find(|e| e["content"]["type"] == "user").expect("the user frame is still recorded");
        for frame in &evidence {
            assert!(journal_event_bytes(&frame["content"]) <= 1024 * 1024, "an evidence event over the journal limit fails the run");
        }
        let blocks = user_frame["content"]["message"]["content"].as_array().unwrap();
        assert_eq!(blocks[0]["text"], "aici nu trebuie sa avem cu caps scris si sus scrie Choose a day");
        assert_eq!(blocks.len(), 6, "every picture keeps its place");
        for block in &blocks[1..] {
            assert_eq!(block["source"]["media_type"], "image/png");
            assert!(block["source"]["data"].as_str().unwrap().starts_with("[picture left out of the record: "), "{block}");
        }
        assert!(evidence.iter().any(|e| e["content"]["type"] == "assistant"), "Claude's answer is recorded");
    }
}

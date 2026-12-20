//! The one fit that keeps a recorded harness frame inside the journal's limit.
//!
//! The journal refuses an event over 1 MiB (`MAX_EVENT`), and a refused event
//! FAILS THE WHOLE RUN (`durable_writer_event_too_large`). Owner incident 5 Dec
//! 2026 (1.1.78.2, bug 7): five Annotate pictures replayed by Claude Code made
//! a 2.3 MB evidence frame and the run failed after 13 s with no answer. Any
//! harness can do the same with a huge tool output or an inline picture, so
//! the runtime store fits every oversized `evidence.added` here, before the
//! writer, and the Claude adapter uses the same rule for its own frames.
//!
//! The record is evidence, not the conversation: the harness already got the
//! bytes and the screen already showed them. So an inline `base64` source keeps
//! its type and media type and says how much it left out, and anything still
//! over the budget keeps the head and tail of its longest texts. A frame under
//! the budget with no inline picture stays byte for byte.

use serde_json::{json, Value};

/// The most a recorded frame may weigh. Under half of the 1 MiB event limit,
/// so the frame still fits once it is written as a JSON string in the event.
pub const FRAME_BUDGET: usize = 512 * 1024;
/// An `evidence.added` payload this heavy or lighter is left exactly as it is.
pub const PAYLOAD_BUDGET: usize = 768 * 1024;
/// A text this long or shorter is never cut.
const KEEP_WHOLE: usize = 16 * 1024;
/// Inline bytes shorter than this stay (an icon-sized picture costs nothing).
const KEEP_INLINE: usize = 1024;

/// Fits one frame (a parsed harness line) to [`FRAME_BUDGET`].
pub fn fit_frame(frame: &mut Value) {
    fit_to(frame, FRAME_BUDGET)
}

/// Fits an `evidence.added` payload to [`PAYLOAD_BUDGET`]. `content` may be
/// the frame itself, the frame as a JSON string (how the runtime records
/// `stream_json`), or a plain text. The caller decides that it must be fitted
/// (the store: only when the journal would refuse the event).
pub fn fit_evidence_payload(payload: &mut Value) {
    let mut budget = FRAME_BUDGET;
    for _ in 0..8 {
        match payload.get_mut("content") {
            Some(Value::String(text)) => match serde_json::from_str::<Value>(text) {
                Ok(mut frame) if frame.is_object() || frame.is_array() => {
                    fit_to(&mut frame, budget);
                    *text = frame.to_string();
                }
                _ => {
                    let mut wrapped = json!([std::mem::take(text)]);
                    fit_to(&mut wrapped, budget);
                    *text = wrapped[0].as_str().unwrap_or_default().to_owned();
                }
            },
            Some(content) => fit_to(content, budget),
            None => fit_to(payload, budget),
        }
        if payload.to_string().len() <= PAYLOAD_BUDGET {
            break;
        }
        // Text that escapes heavily (quotes, newlines) grows when nested: cut more.
        budget /= 2;
    }
}

/// Whether a payload is over [`PAYLOAD_BUDGET`], counted without building
/// its text (most evidence is small and is checked on every append).
pub fn over_payload_budget(payload: &Value) -> bool {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            if self.0 > PAYLOAD_BUDGET {
                return Err(std::io::Error::other("over"));
            }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    serde_json::to_writer(Count(0), payload).is_err()
}

fn fit_to(frame: &mut Value, budget: usize) {
    omit_inline_bytes(frame, 0);
    for _ in 0..64 {
        let size = frame.to_string().len();
        if size <= budget {
            return;
        }
        let Some(longest) = longest_text(frame, 0) else { return };
        let Some(text) = longest.as_str() else { return };
        if text.len() <= KEEP_WHOLE {
            return;
        }
        let chars: Vec<char> = text.chars().collect();
        let over = size - budget;
        let keep_bytes = text.len().saturating_sub(over + 256).min(text.len() / 2).max(KEEP_WHOLE);
        let cut = if text.starts_with("data:") {
            format!("[picture left out of the record: {} characters]", chars.len())
        } else {
            let ratio = keep_bytes as f64 / text.len() as f64;
            let keep = ((chars.len() as f64) * ratio) as usize;
            let head = keep / 2;
            let tail = keep - head;
            let left_out = chars.len() - head - tail;
            format!(
                "{}\n[… {left_out} characters left out of the record …]\n{}",
                chars[..head].iter().collect::<String>(),
                chars[chars.len() - tail..].iter().collect::<String>()
            )
        };
        *longest = json!(cut);
    }
}

/// `{"type":"base64","media_type":…,"data":…}` (an image or document block's
/// source) keeps its shape without its bytes.
fn omit_inline_bytes(value: &mut Value, depth: usize) {
    if depth > 16 {
        return;
    }
    match value {
        Value::Array(items) => items.iter_mut().for_each(|item| omit_inline_bytes(item, depth + 1)),
        Value::Object(map) => {
            let inline = map.get("type").and_then(Value::as_str) == Some("base64")
                && map.get("data").and_then(Value::as_str).is_some_and(|d| d.len() >= KEEP_INLINE);
            if inline {
                let length = map["data"].as_str().map_or(0, str::len);
                let what = if map.get("media_type").and_then(Value::as_str).is_some_and(|m| m.starts_with("image/")) {
                    "picture"
                } else {
                    "file"
                };
                map.insert("data".into(), json!(format!("[{what} left out of the record: {length} characters]")));
                return;
            }
            map.values_mut().for_each(|item| omit_inline_bytes(item, depth + 1));
        }
        _ => {}
    }
}

fn longest_text(value: &mut Value, depth: usize) -> Option<&mut Value> {
    if depth > 16 {
        return None;
    }
    match value {
        Value::String(_) => Some(value),
        Value::Array(items) => items
            .iter_mut()
            .filter_map(|item| longest_text(item, depth + 1))
            .max_by_key(|text| text.as_str().map_or(0, str::len)),
        Value::Object(map) => map
            .values_mut()
            .filter_map(|item| longest_text(item, depth + 1))
            .max_by_key(|text| text.as_str().map_or(0, str::len)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_large_tool_result_keeps_its_head_and_tail_and_a_small_frame_is_unchanged() {
        let mut small = json!({"type":"user","message":{"content":[{"type":"tool_result","content":"x".repeat(200_000)},
            {"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0KGgo="}}]}});
        let before = small.clone();
        fit_frame(&mut small);
        assert_eq!(small, before);
        let mut large = json!({"type":"user","message":{"content":[{"type":"tool_result","content":format!("FIRST\n{}\nLAST", "y".repeat(3_000_000))}]}});
        fit_frame(&mut large);
        assert!(large.to_string().len() <= FRAME_BUDGET);
        let kept = large["message"]["content"][0]["content"].as_str().unwrap();
        assert!(kept.starts_with("FIRST\n") && kept.ends_with("\nLAST") && kept.contains("characters left out of the record"));
    }

    #[test]
    fn a_payload_whose_frame_is_a_quote_heavy_json_string_still_fits() {
        // Every quote doubles when the frame is nested as a string.
        let frame = json!({"type":"tool","output":"\"\n".repeat(1_500_000)});
        let mut payload = json!({"kind":"stream_json","content":frame.to_string()});
        fit_evidence_payload(&mut payload);
        assert!(payload.to_string().len() <= PAYLOAD_BUDGET);
        let kept: Value = serde_json::from_str(payload["content"].as_str().unwrap()).unwrap();
        assert_eq!(kept["type"], "tool");
    }
}

//! What one line of a finished, old run becomes
//! (`codevalancheAgentDurableEventLogCompactionLine.ts`). Kept whole: every
//! event that is not raw output, and the raw frames a later reader still
//! needs. Archived, leaving a stub: the rest of `tool.stdout`, `tool.stderr`
//! and `stream_json` evidence, and the old `line` duplicate.
use super::CResult;
use codevalanche_agent_durable_writer::{persisted_json_line, RecordVerifier};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(crate) struct LineContext {
    file_tool_use_ids: HashSet<String>,
    touched_ids: bool,
    pending_run: String,
}

impl LineContext {
    // Call once after each estimate. A different run only matters if it
    // actually reads or changes the shared set of file tool identifiers.
    pub(super) fn independent_estimate(&mut self, run: &str) -> bool {
        if !std::mem::take(&mut self.touched_ids) {
            return true;
        }
        if !self.pending_run.is_empty() && self.pending_run != run {
            return false;
        }
        if self.file_tool_use_ids.is_empty() {
            self.pending_run.clear();
        } else if self.pending_run.is_empty() {
            self.pending_run.push_str(run);
        }
        true
    }
}

pub(crate) enum LinePlan {
    Keep,
    Rewrite { next: Value, archive_line: Option<String>, masked: bool },
}

pub(crate) fn plan(event: &Value, verifier: &RecordVerifier, context: &mut LineContext) -> CResult<LinePlan> {
    let masked = verifier.mask_event(event)?;
    let was_masked = masked != *event;
    let unchanged = || {
        if was_masked {
            LinePlan::Rewrite { next: masked.clone(), archive_line: None, masked: true }
        } else {
            LinePlan::Keep
        }
    };
    // A removed string the id allocator counts would lower its counter on the
    // next walk; such a line stays whole.
    let stub = |payload: Map<String, Value>, removed: &[&Value]| {
        if removed.iter().any(|v| counted_id(v)) {
            return unchanged();
        }
        let mut next = masked.clone();
        next["payload"] = Value::Object(payload);
        LinePlan::Rewrite { next, archive_line: Some(persisted_json_line(&masked)), masked: was_masked }
    };
    let kind = event["kind"].as_str().unwrap_or("");
    if kind == "tool.stdout" || kind == "tool.stderr" {
        let Some(payload) = masked["payload"].as_object() else {
            return Ok(unchanged());
        };
        let Some(chunk) = payload.get("chunk").and_then(Value::as_str).filter(|c| !c.is_empty()) else {
            return Ok(unchanged());
        };
        let kept = if kind == "tool.stderr" { String::new() } else { kept_output_lines(chunk) };
        if kept == chunk {
            return Ok(unchanged());
        }
        let original = payload["chunk"].clone();
        let mut next = payload.clone();
        next.insert("chunk".into(), json!(kept));
        return Ok(stub(next, &[&original]));
    }
    if kind == "evidence.added" {
        let Some(payload) = masked["payload"].as_object() else {
            return Ok(unchanged());
        };
        let duplicate = payload.get("line");
        let mut without_line = payload.clone();
        without_line.shift_remove("line");
        let content = payload.get("content").and_then(Value::as_str).unwrap_or("");
        if payload.get("kind").and_then(Value::as_str) == Some("stream_json")
            && !content.is_empty()
            && !kept_stream_frame(content, context)
        {
            let original = payload["content"].clone();
            without_line.insert("content".into(), json!(""));
            let mut removed = vec![&original];
            if let Some(d) = duplicate {
                removed.push(d);
            }
            return Ok(stub(without_line, &removed));
        }
        if let Some(d) = duplicate {
            return Ok(stub(without_line, &[d]));
        }
    }
    Ok(unchanged())
}

pub(crate) fn counted_id(value: &Value) -> bool {
    let Some(s) = value.as_str().filter(|s| s.encode_utf16().count() <= 200) else {
        return false;
    };
    let mut probe = HashMap::new();
    crate::store::record_id(&mut probe, s);
    !probe.is_empty()
}

fn own_format(value: &Value) -> bool {
    value.as_str().is_some_and(|s| s.starts_with("codevalanche.") || s.starts_with("creator."))
}

/// The `codevalanche.*` / `creator.*` lines of a chunk, in order.
fn kept_output_lines(chunk: &str) -> String {
    if !chunk.contains("\"format\":\"codevalanche.") && !chunk.contains("\"format\":\"creator.") {
        return String::new();
    }
    let mut kept = Vec::new();
    for line in chunk.split('\n') {
        let trimmed = js_trim(line);
        if !trimmed.starts_with('{') {
            continue;
        }
        if serde_json::from_str::<Value>(trimmed).is_ok_and(|v| own_format(&v["format"])) {
            kept.push(line);
        }
    }
    if kept.is_empty() {
        return String::new();
    }
    format!("{}{}", kept.join("\n"), if chunk.ends_with('\n') { "\n" } else { "" })
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

const CLAUDE_FILE_TOOLS: [&str; 4] = ["write", "edit", "multiedit", "notebookedit"];
/// Live counters only (`task_progress` stays: subagent transcripts read it).
pub(crate) const NOISE_SYSTEM_SUBTYPES: [&str; 2] = ["thinking_tokens", "status"];

fn kept_stream_frame(content: &str, context: &mut LineContext) -> bool {
    let Ok(Value::Object(frame)) = serde_json::from_str::<Value>(content) else {
        return false;
    };
    let get = |k: &str| frame.get(k).unwrap_or(&Value::Null);
    if get("type") == "system" {
        // Owner, 8 Nov 2026 (1.1.36: journal 359 MB, app 4 GB): Claude Code's
        // running counters were 117,000 `thinking_tokens` frames (69 MB),
        // kept for ever. No reader looks at a finished run's counters; they
        // go to the archive like the rest of its raw output.
        return !NOISE_SYSTEM_SUBTYPES.contains(&get("subtype").as_str().unwrap_or(""));
    }
    // A cumulative shell preview is display output. History restores it on demand.
    if get("format") == "codevalanche.claude_command_tail.v1" {
        return false;
    }
    if get("type") == "result" || own_format(get("format")) {
        return true;
    }
    if get("schema").is_string() && own_format(get("schema")) {
        if get("eventType") == "thread/started" {
            return true;
        }
        return (get("eventType") == "item/completed" || get("eventType") == "item.completed")
            && (content.contains("\"fileChange\"") || content.contains("\"file_change\""));
    }
    let blocks: Vec<Value> = get("message")
        .as_object()
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if get("type") == "assistant" {
        let mut keep = false;
        for block in &blocks {
            let name = block["name"].as_str();
            if block["type"] != "tool_use" || !name.is_some_and(|n| CLAUDE_FILE_TOOLS.contains(&js_lower(n).as_str())) {
                continue;
            }
            if let Some(id) = block["id"].as_str() {
                context.touched_ids = true;
                context.file_tool_use_ids.insert(id.to_owned());
            }
            keep = true;
        }
        return keep;
    }
    if get("type") == "user" {
        let mut keep = false;
        for block in &blocks {
            if block["type"] == "tool_result" {
                if let Some(id) = block["tool_use_id"].as_str() {
                    context.touched_ids = true;
                    if context.file_tool_use_ids.remove(id) {
                        keep = true;
                    }
                }
            }
        }
        return keep;
    }
    false
}

/// `String.prototype.toLowerCase` for the names compared here.
fn js_lower(s: &str) -> String {
    s.to_lowercase()
}

#[cfg(test)]
mod system_frame_tests {
    use super::{kept_stream_frame, LineContext};

    #[test]
    fn single_walk_estimates_require_independent_run_boundaries() {
        let request = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"Edit"}]}}"#;
        let reply = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a"}]}}"#;
        let mut context = LineContext::default();
        assert!(!kept_stream_frame(r#"{"type":"system","subtype":"thinking_tokens"}"#, &mut context));
        assert!(context.independent_estimate("a"));
        assert!(kept_stream_frame(request, &mut context));
        assert!(context.independent_estimate("a"));
        assert!(!kept_stream_frame(r#"{"type":"system","subtype":"status"}"#, &mut context));
        assert!(context.independent_estimate("b"), "unrelated output is order independent");
        assert!(kept_stream_frame(reply, &mut context));
        assert!(context.independent_estimate("a"));
        assert!(kept_stream_frame(request, &mut context));
        assert!(context.independent_estimate("b"), "previous pair is closed");
        assert!(kept_stream_frame(reply, &mut context));
        assert!(!context.independent_estimate("a"), "cross-run result requires ordered replay");
    }

    fn kept(content: &str) -> bool {
        kept_stream_frame(content, &mut LineContext::default())
    }

    #[test]
    fn a_finished_runs_live_counters_are_archived_its_identity_and_progress_stay() {
        assert!(!kept(r#"{"format":"codevalanche.claude_command_tail.v1","toolUseId":"build","output":"compiling"}"#));
        assert!(!kept(r#"{"type":"system","subtype":"thinking_tokens","tokens":812,"session_id":"s"}"#));
        assert!(!kept(r#"{"type":"system","subtype":"status","status":"thinking","session_id":"s"}"#));
        assert!(kept(r#"{"type":"system","subtype":"init","session_id":"s","model":"m"}"#));
        assert!(kept(r#"{"type":"system","subtype":"compact_boundary","session_id":"s"}"#));
        assert!(kept(r#"{"type":"system","subtype":"task_progress","task_id":"t","summary":"x"}"#));
        assert!(kept(r#"{"type":"system","session_id":"s"}"#), "a system frame with no subtype stays");
        assert!(kept(r#"{"type":"result","subtype":"success"}"#));
    }
}

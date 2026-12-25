//! Partial assistant output only. Each actor owns its turn ID, its buffer,
//! the final answer and whether it sends a separate completion frame.
use codevalanche_agent_process::redaction::AnswerStream;
use serde_json::{json, Value};
use std::borrow::Cow;

/// What was said and is not shown yet.
#[derive(Default)]
pub(super) struct Pending {
    /// What may still become one of the run's own secrets.
    known: String,
    /// The rest, shown with no key in it however the key was cut.
    shown: AnswerStream,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Delta<'a> {
    format: &'static str,
    source: &'a str,
    item_id: Option<&'a str>,
    text: String,
    done: bool,
}

pub(super) fn event(
    source: &str,
    item_id: Option<&str>,
    pending: &mut Pending,
    secrets: &[String],
    value: &str,
    flush: bool,
) -> Option<Value> {
    // Borrow ordinary deltas. Only join a split prefix or rewrite an actual match.
    let mut text = if pending.known.is_empty() {
        Cow::Borrowed(value)
    } else {
        pending.known.push_str(value);
        Cow::Owned(std::mem::take(&mut pending.known))
    };
    for secret in secrets {
        if !secret.is_empty() && text.contains(secret) {
            text = Cow::Owned(text.replace(secret, "[REDACTED]"));
        }
    }

    // Keep the longest proper prefix that might continue in the next delta.
    let mut keep = 0;
    if !flush {
        for secret in secrets {
            let most = secret.len().saturating_sub(1).min(text.len());
            for size in (keep + 1..=most).rev() {
                if secret.is_char_boundary(size) && text.ends_with(&secret[..size]) {
                    keep = size;
                    break;
                }
            }
        }
    }
    let (visible, tail) = text.split_at(text.len() - keep);
    pending.known.push_str(tail);
    let mut visible = pending.shown.push(visible);
    if flush {
        visible.push_str(&pending.shown.flush());
    }
    if visible.is_empty() {
        return None;
    }

    // Serialize the line once, without building an intermediate JSON object.
    let delta = Delta {
        format: "codevalanche.assistant_delta.v1",
        source,
        item_id,
        text: visible,
        done: false,
    };
    let mut line =
        serde_json::to_string(&delta).expect("assistant delta contains only strings and a boolean");
    line.push('\n');
    let mut event = json!({"kind":"stdout"});
    event["text"] = Value::String(line);
    Some(event)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_markers_preserve_each_adapters_wire_format() {
        let marker = "A🚀ș-test";
        for (source, id) in [
            ("pi", Some("run-1")),
            ("opencode", Some("run-2")),
            ("muse", Some("run-3")),
            ("zcode", Some("turn-4")),
            ("zcode", None),
        ] {
            for (i, _) in marker.char_indices() {
                let mut pending = Pending::default();
                let secrets = [marker.to_owned()];
                let mut push = |part| event(source, id, &mut pending, &secrets, part, false);
                assert!(push(&marker[..i]).is_none());
                let emitted = push(&marker[i..]).unwrap();
                let line = json!({
                    "format":"codevalanche.assistant_delta.v1", "source":source,
                    "itemId":id, "text":"[REDACTED]", "done":false
                });
                assert_eq!(emitted, json!({"kind":"stdout","text":format!("{line}\n")}));
                assert!(pending.known.is_empty());
            }
        }
    }

    #[test]
    fn longest_prefix_is_held_until_a_match_or_flush() {
        let mut pending = Pending::default();
        let secrets = ["xy🚀z".to_owned(), "🚀a".to_owned(), String::new()];
        let mut push = |value, flush| {
            event("pi", Some("run"), &mut pending, &secrets, value, flush).map(|ev| {
                let line: Value = serde_json::from_str(ev["text"].as_str().unwrap()).unwrap();
                line["text"].as_str().unwrap().to_owned()
            })
        };
        assert_eq!(push("a\n\"xy🚀", false).as_deref(), Some("a\n\""));
        assert_eq!(
            push("z 🚀axy", false).as_deref(),
            Some("[REDACTED] [REDACTED]")
        );
        assert_eq!(push("!", false).as_deref(), Some("xy!"));
        assert_eq!(push("xy🚀", false), None);
        assert_eq!(push("", true).as_deref(), Some("xy🚀"));
        assert_eq!(push("", true), None);
        assert!(pending.known.is_empty());
    }

    #[test]
    fn a_vendor_key_cut_anywhere_is_never_shown() {
        for (prefix, length) in [("sk-", 48), ("xai-", 80), ("AIza", 35), ("sk-ant-api03-", 90), ("ghp_", 36)] {
            let body: String = "aB3xQ9mK2pL7vR4t".chars().cycle().take(length).collect();
            let text = format!("Use {prefix}{body} and then go on.");
            for cut in 1..text.len() {
                let mut pending = Pending::default();
                let mut shown = String::new();
                for (part, flush) in [(&text[..cut], false), (&text[cut..], false), ("", true)] {
                    if let Some(ev) = event("pi", None, &mut pending, &[], part, flush) {
                        let line: Value = serde_json::from_str(ev["text"].as_str().unwrap()).unwrap();
                        shown.push_str(line["text"].as_str().unwrap());
                    }
                }
                assert!(!shown.contains(&body[length - 10..]), "{prefix} cut at {cut}: {shown}");
                assert!(shown.starts_with("Use ") && shown.ends_with(" and then go on."), "{shown}");
            }
        }
    }

    #[test]
    fn zcode_matches_the_recorded_node_stream() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../tests/fixtures/fn3-agent-runtime/zcode-node.json");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let case = fixture["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == "key_split_across_deltas")
            .unwrap();
        let secrets = ["synthetic-zcode-key-0001".to_owned()];
        let mut pending = Pending::default();
        let mut lines = Vec::new();
        for step in case["script"]["steps"].as_array().unwrap() {
            let frame = &step["notify"]["params"];
            if let Some(text) = frame["payload"]["delta"].as_str() {
                if let Some(ev) = event(
                    "zcode",
                    frame["turnId"].as_str(),
                    &mut pending,
                    &secrets,
                    text,
                    false,
                ) {
                    lines
                        .push(serde_json::from_str::<Value>(ev["text"].as_str().unwrap()).unwrap());
                }
            }
        }
        assert!(pending.known.is_empty());
        assert_eq!(Value::Array(lines), case["stdout"]);
    }
}

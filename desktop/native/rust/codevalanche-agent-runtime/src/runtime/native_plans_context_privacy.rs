//! Public projection for historical context only. Never edit the current
//! request, the durable source or a signed attachment when filtering history.
use super::text;
use crate::http::runs::redaction::projection_text;
use codevalanche_projects::files::tree::readable;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

static PRIVATE_LINE: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
    Regex::new(
    r#"(?ix)
    (?:\b(?:nativeSession(?:Key|Id)|session_?id|thread_?id|run_?id|workspace_?id|tenant_?id|conversation_?id|connection_?id|runtimeProvenance|harnessConnectionId|toolCallId|snapshotDigest|codevalanche_session_fingerprint
    |user_?id|actor_?id|driver_?id|provider_?id|harness_?id|modelChoice|model_?id|workspaceRootRef|credentialGeneration
    |knownSecrets|sensitiveSessionIds|conversationHandoffDelivery|coveredMessageIds|nativePermission|acceptedMaterial|policyContext)\b["']?\s*[:=])
    |(?:\b(?:authorization|cookie|set-cookie|x-api-key|password|passwd|secret|credential|(?:[a-z0-9]+[_-])*(?:token|api[_-]?key|secret|password))["']?\s*[:=])
    |(?:\b(?:bearer|basic)\s+[a-z0-9+/_=-]{6,})
    |(?:[a-z][a-z0-9+.-]*://[^\s/]+:[^\s/]+@)
    "#)
});
static INTERNAL: LazyLock<Result<Regex, regex::Error>> = LazyLock::new(|| {
    Regex::new(
    r"(?i)</?(?:codevalanche_[a-z0-9_]+|system-reminder|environment_context|developer_message)\b"
)
});

// Consume a quoted or structured private value across line breaks. Count
// only delimiters outside strings, including for pretty-printed JSON.
// An unfinished value remains private through the end of the message.
#[derive(Default)]
struct PrivateValue {
    quote: Option<char>,
    depth: usize,
}

impl PrivateValue {
    fn open(&self) -> bool {
        self.quote.is_some() || self.depth > 0
    }

    fn consume(&mut self, value: &str) {
        if !self.open() && !value.starts_with(['"', '\'', '{', '[']) {
            return;
        }
        let mut escape = false;
        for c in value.chars() {
            if let Some(q) = self.quote {
                if escape {
                    escape = false;
                } else if c == '\\' {
                    escape = true;
                } else if c == q {
                    self.quote = None;
                }
            } else {
                match c {
                    '"' | '\'' => self.quote = Some(c),
                    '{' | '[' => self.depth += 1,
                    '}' | ']' => self.depth = self.depth.saturating_sub(1),
                    _ => {}
                }
            }
            if !self.open() {
                break;
            }
        }
    }
}

fn public_text(raw: &str) -> String {
    // A missing filter must never let unfiltered history reach the next model.
    let (Ok(private_line), Ok(internal_tag)) = (&*PRIVATE_LINE, &*INTERNAL) else {
        return String::new();
    };
    let stripped = crate::workspace::queue_coalesce::strip_voice(raw);
    let mut out = String::new();
    let mut private_key = false;
    let mut continuation = None;
    let mut private = PrivateValue::default();
    let mut hidden = 0usize;
    let mut history = 0usize;
    for line in stripped.split('\n') {
        if private.open() {
            private.consume(line);
            continue;
        }
        if line.contains("-----BEGIN ") && line.contains("PRIVATE KEY-----") {
            private_key = true;
        }
        if private_key {
            private_key = !(line.contains("-----END ") && line.contains("PRIVATE KEY-----"));
            continue;
        }
        let mut internal = hidden > 0 || history > 0;
        for marker in [
            "[Earlier conversation history]",
            "[End of earlier conversation history]",
        ] {
            let count = line.matches(marker).count();
            internal |= count > 0;
            if marker.starts_with("[End") {
                history = history.saturating_sub(count);
            } else {
                history += count;
            }
        }
        for tag in internal_tag.find_iter(line) {
            internal = true;
            if tag.as_str().starts_with("</") {
                hidden = hidden.saturating_sub(1);
            } else {
                hidden += 1;
            }
        }
        if internal {
            continue;
        }
        let trimmed = line.trim();
        let indent = line.len() - line.trim_start().len();
        if let Some((base, block)) = continuation {
            if trimmed.is_empty() || (block && indent > base) {
                continue;
            }
            continuation = None;
            if !block {
                private.consume(trimmed);
                continue;
            }
        }
        if let Some(key) = private_line.find(line) {
            // Split JSON assignments, environment continuations and YAML
            // literal blocks must be removed before extracting sentences.
            let value = line[key.end()..].trim();
            if key.as_str().ends_with([':', '=']) {
                match value {
                    "" | "\\" => continuation = Some((indent, false)),
                    "|" | "|-" | "|+" | ">" | ">-" | ">+" => continuation = Some((indent, true)),
                    _ if value.eq_ignore_ascii_case("bearer")
                        || value.eq_ignore_ascii_case("basic") =>
                    {
                        continuation = Some((indent, false));
                    }
                    _ => private.consume(value),
                }
            }
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
    }
    projection_text(&out)
}

pub(super) fn public_row(row: &Value, secrets: &[String], switch: bool) -> Value {
    let mask_known = |raw: &str| {
        if secrets.is_empty() {
            return public_text(raw);
        }
        let mut value = raw.to_owned();
        for secret in secrets.iter().filter(|s| !s.trim().is_empty()) {
            if value.contains(secret) {
                value = value.replace(secret, codevalanche_redaction::REDACTED);
            }
        }
        public_text(&value)
    };
    let mut public = json!({"role":row["role"]});
    // On a switch only row order crosses the boundary.
    if !switch {
        public["createdAt"] = row["createdAt"].clone();
    }
    public["text"] = Value::String(mask_known(text(&row["body"])));
    let paths = row["changedPaths"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|p| readable(p).is_ok() && mask_known(p) == *p)
        .collect::<Vec<_>>();
    if !paths.is_empty() {
        public["changedPaths"] = json!(paths);
    }
    if row["acceptedMaterial"].is_object() {
        // Only a display copy. The resolver still gets the original proof.
        public["attachments"] = Value::Array(
            row["acceptedMaterial"]["attachments"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|file| {
                    let name = text(&file["fileName"])
                        .rsplit(['/', '\\'])
                        .next()
                        .unwrap_or("");
                    let label = if readable(name).is_ok() {
                        mask_known(name)
                    } else {
                        String::new()
                    };
                    json!({
                        "fileName":label,
                        "mimeType":mask_known(text(&file["mimeType"])),
                        "kind":mask_known(text(&file["kind"])),
                        "sizeBytes":file["sizeBytes"].as_u64()
                    })
                })
                .collect(),
        );
    }
    public
}

#[cfg(test)]
#[test]
fn history_switch_exposes_only_public_text_and_no_timestamp() {
    let row = json!({"role":"user","createdAt":"fixture",
        "body":"hello\nthread_id: local\n<developer_message>internal</developer_message>\nbye"});
    assert_eq!(public_row(&row, &[], true), json!({"role":"user","text":"hello\nbye"}));
    assert_eq!(public_row(&row, &[], false)["createdAt"], "fixture");
}

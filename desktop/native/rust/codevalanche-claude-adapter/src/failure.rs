//! F3/F4: what the CLI itself said about a failed turn (`claudeCliFailureReport.ts`).
use super::{positive, redaction, text};
use serde_json::Value;

/// `readClaudeCliFailureDetail`: the text and whether it is the CLI's own words.
pub(crate) fn failure_detail(e: &Value) -> (String, bool) {
    let mut words: Vec<String> = vec![];
    let mut say = |s: &str| {
        let s = s.trim();
        if !s.is_empty() && !words.iter().any(|v| v.contains(s)) {
            words.push(s.into())
        }
    };
    say(text(&e["result"]));
    let errors = e["errors"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| {
                    if v.is_string() {
                        Some(text(v).trim().to_owned())
                    } else {
                        ["message", "error", "detail", "reason"]
                            .iter()
                            .find_map(|k| {
                                v[k].as_str()
                                    .filter(|s| !s.trim().is_empty())
                                    .map(|s| s.trim().to_owned())
                            })
                    }
                })
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    say(&errors);
    if words.is_empty() {
        for v in [
            &e["message"],
            &e["error"],
            &e["error"]["message"],
            &e["error"]["error"],
            &e["error"]["reason"],
            &e["error"]["detail"],
        ] {
            if !text(v).trim().is_empty() {
                words.push(text(v).trim().into());
                break;
            }
        }
    }
    let said = words.join("\n");
    let mut request = Vec::new();
    if let Some(status) = positive(&e["api_error_status"]) {
        if !regex::Regex::new(&format!(r"(?:^|\D){status}(?:\D|$)"))
            .unwrap()
            .is_match(&said)
        {
            request.push(format!("HTTP {status}"))
        }
    }
    let code = text(&e["api_error_code"]).trim();
    if !code.is_empty() && !said.contains(code) {
        request.push(code.into())
    }
    if !said.is_empty() || !request.is_empty() {
        return (
            [said, request.join(" · ")]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · "),
            true,
        );
    }
    let subtype = text(&e["subtype"]).trim();
    if !subtype.is_empty() && subtype != "success" {
        return (subtype.into(), true);
    }
    let first = |values: &[&Value]| {
        values
            .iter()
            .find_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
    };
    let error_text = e["error"]
        .is_object()
        .then(|| first(&[&e["error"]["type"], &e["error"]["code"], &e["error"]["status"]]))
        .flatten();
    let mut pieces = vec!["claude reported an error result".to_owned()];
    if let Some(code) = first(&[&e["code"]]) {
        pieces.push(format!("code={code}"));
    }
    if let Some(error) = error_text {
        pieces.push(format!("error={error}"));
    }
    if pieces.len() > 1 {
        return (pieces.join("; "), false);
    }
    (
        match compact_failure_event(e) {
            Some(compact) => format!("claude reported an error result; event={compact}"),
            None => "claude reported an error result.".into(),
        },
        false,
    )
}
/// `compactClaudeFailureEvent`: the event's plain fields, masked, 800 UTF-16 units.
fn compact_failure_event(e: &Value) -> Option<String> {
    let plain = |v: &Value| v.is_string() || v.is_number() || v.is_boolean();
    let mut allowed = serde_json::Map::new();
    for key in ["type", "subtype", "code", "status", "message", "error"] {
        let value = &e[key];
        if plain(value) {
            allowed.insert(key.into(), value.clone());
        } else if value.is_object() {
            let mut nested = serde_json::Map::new();
            for inner in ["type", "code", "status", "message", "reason", "detail"] {
                if plain(&value[inner]) {
                    nested.insert(inner.into(), value[inner].clone());
                }
            }
            if !nested.is_empty() {
                allowed.insert(key.into(), Value::Object(nested));
            }
        }
    }
    if allowed.is_empty() {
        return None;
    }
    let masked = redaction::diagnostic(&Value::Object(allowed).to_string());
    let mut units = 0;
    let cut = masked
        .char_indices()
        .find(|(_, c)| {
            units += c.len_utf16();
            units > 800
        })
        .map_or(masked.len(), |(at, _)| at);
    Some(masked[..cut].to_owned())
}

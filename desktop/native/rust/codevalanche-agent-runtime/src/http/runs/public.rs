//! API text policy over string values, preserving protocol keys and exact
//! legacy UTF-16 through the journal's existing string codec.
use crate::{
    projection_legacy_strings::{encode, quote_utf16, resolve_units, ShadowStrings, StringTable},
    AgentResult,
};
use serde_json::Value;
use std::sync::LazyLock;
static ASSIGN: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)\b((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)")
        .unwrap()
});
static TOKENS: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"\b(?:sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{35})")
        .unwrap()
});
pub fn public_value(value: &Value) -> Value {
    if value["kind"] == "run.started" && value["payload"].get("studioSendV1").is_some() {
        let mut public = value.clone();
        crate::kernel::remove_private_studio_send(&mut public);
        return public_value(&public);
    }
    match value {
        Value::String(s) => Value::String(api_text(s)),
        Value::Array(values) => Value::Array(values.iter().map(public_value).collect()),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| (key.clone(), public_value(value)))
                .collect(),
        ),
        _ => value.clone(),
    }
}
pub fn public_json(raw: &str) -> AgentResult<String> {
    let mut table = StringTable::default();
    let mut value = table.decode(raw)?;
    crate::kernel::remove_private_studio_send(&mut value);
    if value["state"]["runId"].is_string() && value["state"]["runId"] == value["runId"]
        && value["state"]["toolCalls"].is_array()
    {
        value["state"]["turnModel"] = super::super::turn_verdict::turn_model(&value["state"]["engine"])
            .unwrap_or(Value::Null);
        value["state"]["stopBoundary"] = super::super::turn_verdict::stop_boundary(&value["state"]);
        if let Some(state) = value["state"].as_object_mut() {
            state.remove("stoppedWhenClosed");
        }
    }
    let shadows = table.snapshot();
    let mut projected = shadows.as_ref().clone();
    let original = codevalanche_projects::fs::json_stringify(&value, false);
    let value = project_wire(&value, &shadows, &mut projected, &original);
    Ok(encode(&value, &projected))
}
fn project_wire(
    value: &Value,
    original: &ShadowStrings,
    projected: &mut ShadowStrings,
    source: &str,
) -> Value {
    match value {
        Value::String(s) => {
            let units = api_units(&resolve_units(s, original));
            if let Ok(s) = String::from_utf16(&units) {
                return Value::String(s);
            }
            // A key and a value may intern the same original string. Keep the
            // original entry intact so redacting a value never changes a key.
            let handle = loop {
                let handle = format!("__fn3_public_utf16_{:032x}__", rand::random::<u128>());
                if !projected.contains_key(&handle) && !source.contains(&handle) {
                    break handle;
                }
            };
            projected.insert(handle.clone(), units);
            Value::String(handle)
        }
        Value::Array(a) => Value::Array(
            a.iter()
                .map(|v| project_wire(v, original, projected, source))
                .collect(),
        ),
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, v)| (k.clone(), project_wire(v, original, projected, source)))
                .collect(),
        ),
        _ => value.clone(),
    }
}
fn api_units(units: &[u16]) -> Vec<u16> {
    if let Ok(s) = String::from_utf16(units) {
        return api_text(&s).encode_utf16().collect();
    }
    let lossy = String::from_utf16_lossy(units);
    let prefix = loop {
        let c = char::from_u32(0x100000 + rand::random::<u32>() % 0xfffd).unwrap();
        let prefix = format!("{c}\u{fdd0}");
        if !lossy.contains(&prefix) {
            break prefix;
        }
    };
    let mut scalar = String::new();
    for decoded in char::decode_utf16(units.iter().copied()) {
        match decoded {
            Ok(c) => scalar.push(c),
            Err(s) => {
                scalar.push_str(&prefix);
                scalar.push(
                    char::from_u32(0xf0000 + (s.unpaired_surrogate() - 0xd800) as u32).unwrap(),
                );
                scalar.push('\u{fdd1}');
            }
        }
    }
    let redacted = api_text(&scalar);
    let mut output = Vec::new();
    let mut position = 0;
    while position < redacted.len() {
        if redacted[position..].starts_with(&prefix) {
            let start = position + prefix.len();
            let marker = redacted[start..].chars().next();
            if let Some(marker) = marker.filter(|c| (0xf0000..=0xf07ff).contains(&(*c as u32))) {
                let end = start + marker.len_utf8();
                if redacted[end..].starts_with('\u{fdd1}') {
                    output.push(0xd800 + (marker as u32 - 0xf0000) as u16);
                    position = end + '\u{fdd1}'.len_utf8();
                    continue;
                }
            }
        }
        let c = redacted[position..].chars().next().unwrap();
        let mut buffer = [0u16; 2];
        output.extend_from_slice(c.encode_utf16(&mut buffer));
        position += c.len_utf8();
    }
    output
}
fn plain(raw: &str) -> String {
    let mut result = String::new();
    let mut copied = 0;
    for found in ASSIGN.captures_iter(raw) {
        let whole = found.get(0).unwrap();
        if whole.start() < copied {
            continue;
        }
        let start = whole.end();
        let tail = &raw[start..];
        if tail.is_empty() || tail.starts_with(['=', '>', '~']) {
            continue;
        }
        let quote = if tail.starts_with("\\\"") || tail.starts_with("\\'") {
            &tail[..2]
        } else if tail.starts_with(['\"', '\'']) {
            &tail[..1]
        } else {
            ""
        };
        let mut end = start;
        let mut closed = false;
        if !quote.is_empty() {
            let mut position = start + quote.len();
            while position < raw.len() {
                if raw[position..].starts_with(quote) {
                    end = position + quote.len();
                    closed = true;
                    break;
                }
                let ch = raw[position..].chars().next().unwrap();
                if ch == '\\' {
                    position += ch.len_utf8();
                    if position < raw.len() {
                        position += raw[position..].chars().next().unwrap().len_utf8();
                    }
                } else {
                    position += ch.len_utf8();
                }
            }
            if !closed {
                end = raw[start..]
                    .find(|c: char| c.is_whitespace())
                    .map(|n| start + n)
                    .unwrap_or(raw.len());
            }
        } else {
            for (offset, ch) in tail.char_indices() {
                if ch.is_whitespace() || ";'\"`,".contains(ch) {
                    break;
                }
                end = start + offset + ch.len_utf8();
            }
        }
        if end <= start {
            continue;
        }
        let value = &raw[start..end];
        let following = &raw[end..];
        let name = found
            .get(1)
            .unwrap()
            .as_str()
            .trim_end_matches(|c: char| c.is_whitespace() || c == '=');
        if value == "[REDACTED]"
            || !codevalanche_agent_process::redaction::is_assignment_literal(value)
            || codevalanche_agent_process::redaction::is_assignment_code_in_context(
                name,
                value,
                &following.chars().take(64).collect::<String>(),
            )
        {
            continue;
        }
        result.push_str(&raw[copied..start]);
        result.push_str(quote);
        result.push_str("[REDACTED]");
        if closed {
            result.push_str(quote);
        }
        copied = end;
    }
    result.push_str(&raw[copied..]);
    // Then every other vendor shape from the one shared list.
    codevalanche_redaction::mask(&TOKENS.replace_all(&result, "[REDACTED]"))
}
fn token_end(raw: &str, start: usize) -> usize {
    let bytes = raw.as_bytes();
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
        } else if bytes[i] == b'"' {
            return i + 1;
        } else {
            i += 1;
        }
    }
    bytes.len()
}
fn line(raw: &str) -> String {
    let mut table = StringTable::default();
    if !table
        .decode(raw)
        .is_ok_and(|v| v.is_object() || v.is_array())
    {
        return plain(raw);
    }
    let mut output = String::new();
    let mut copied = 0;
    let mut position = 0;
    while position < raw.len() {
        if raw.as_bytes()[position] != b'"' {
            position += 1;
            continue;
        }
        let end = token_end(raw, position);
        if !raw[end..].trim_start().starts_with(':') {
            // A lone UTF-16 code unit is legal in retained JSON. Decode it via
            // the same intern table used by the verified journal reader.
            let mut strings = StringTable::default();
            if let Ok(Value::String(decoded)) = strings.decode(&raw[position..end]) {
                let original = resolve_units(&decoded, &strings.snapshot());
                let projected = api_units(&original);
                if projected != original {
                    output.push_str(&raw[copied..position]);
                    output.push_str(&quote_utf16(&projected));
                    copied = end;
                }
            }
        }
        position = end;
    }
    output.push_str(&raw[copied..]);
    output
}
fn api_text(raw: &str) -> String {
    raw.split('\n').map(line).collect::<Vec<_>>().join("\n")
}

/// Vendor shapes from the shared list (`codevalanche-redaction`). Fake tokens
/// are assembled at run time so no scanner stops at this file.
#[cfg(test)]
mod vendor_tokens {
    use super::*;
    fn tokens() -> [String; 4] {
        [
            format!("{}{}", "github_pat_", "A1b2".repeat(10)),
            format!("{}{}", "AKIA", "ABCD1234EFGH5678"),
            format!("{}{}", "glpat-", "x1Y2".repeat(6)),
            format!("{}{}", "xoxb-", "1234567890ab"),
        ]
    }
    #[test]
    fn every_shared_shape_is_masked_in_public_run_text() {
        for token in tokens() {
            let out = public_value(&Value::String(format!("push {token} now")));
            assert_eq!(out, Value::String("push [REDACTED] now".into()));
        }
    }
}

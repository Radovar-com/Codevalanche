use codevalanche_browser_data::Utf16String;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;
fn js_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(js_text).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        _ => v.to_string(),
    }
}
fn white(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
fn normalize(s: &str) -> String {
    let mut out = String::new();
    let mut space = false;
    for c in s.chars() {
        if white(c)
            || matches!(c,'\u{0000}'..='\u{0008}'|'\u{000b}'|'\u{000c}'|'\u{000e}'..='\u{001f}'|'\u{007f}')
        {
            space = !out.is_empty();
        } else {
            if space {
                out.push(' ');
                space = false
            }
            out.push(c)
        }
    }
    out
}
fn truncate(s: &str, max: usize) -> (String, bool) {
    if s.len() <= max {
        return (s.into(), false);
    }
    let mut end = max.saturating_sub(15).min(s.len());
    while !s.is_char_boundary(end) {
        end -= 1
    }
    (format!("{}[... truncated]", &s[..end]), true)
}
fn patterns() -> Option<&'static [Regex]> {
    static P: OnceLock<Option<Vec<Regex>>> = OnceLock::new();
    P.get_or_init(|| {
        let assignment = codevalanche_redaction::browser_assignment();
        std::iter::once(assignment.as_str())
            .chain(codevalanche_redaction::BROWSER_VENDOR_PATTERNS.iter().copied())
            .map(Regex::new)
            .collect::<Result<Vec<_>, _>>()
            .ok()
    })
    .as_deref()
}
/// The assignment rule (index 0 keeps its name), the three Node-era token
/// rules, then every other vendor shape from the one shared list
/// (`codevalanche-redaction`): github_pat_, xox*, AKIA, glpat-, ...
fn redact_patterns(mut text: String) -> String {
    let Some(patterns) = patterns() else {
        return "[REDACTED]".into();
    };
    for (i, p) in patterns.iter().enumerate() {
        text = p.replace_all(&text, if i == 0 { "${1}[REDACTED]" } else { "[REDACTED]" }).into_owned();
    }
    codevalanche_redaction::mask(&text)
}
pub fn bounded_redacted_url(value: &Value) -> String {
    let text = js_text(value);
    let raw = text.trim_matches(white);
    if raw.is_empty() {
        return "about:blank".into();
    }
    let Ok(mut url) = url::Url::parse(raw) else {
        return "invalid:[redacted]".into();
    };
    if !matches!(
        url.scheme(),
        "http" | "https" | "ws" | "wss" | "about" | "data" | "blob"
    ) {
        return format!("{}:[redacted]", url.scheme());
    }
    if matches!(url.scheme(), "data" | "blob") {
        return format!("{}:[redacted]", url.scheme());
    }
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_fragment(None);
    let pairs = url
        .query_pairs()
        .map(|(k, _)| k.into_owned())
        .collect::<Vec<_>>();
    if !pairs.is_empty() {
        let mut keys = vec![];
        for k in &pairs {
            if !keys.contains(k) {
                keys.push(k.clone())
            }
        }
        let mut q = url::form_urlencoded::Serializer::new(String::new());
        for k in keys {
            for _ in pairs.iter().filter(|p| **p == k) {
                q.append_pair(&k, "[REDACTED]");
            }
        }
        url.set_query(Some(&q.finish()));
    }
    truncate(url.as_str(), 2048).0
}
pub fn bounded_redacted_text(value: &Value, max: usize) -> Value {
    let normalized = normalize(&js_text(value));
    if normalized.is_empty() {
        return json!({"text":"","truncated":false});
    }
    static URLS: OnceLock<Regex> = OnceLock::new();
    let urls = URLS
        .get_or_init(|| Regex::new(r#"(?i-u:\b)(?i:https?|wss?)://[^\s"'<>()\[\]{}]+"#).unwrap());
    let mut text = urls
        .replace_all(&normalized, |caps: &regex::Captures<'_>| {
            bounded_redacted_url(&json!(&caps[0]))
        })
        .into_owned();
    text = redact_patterns(text);
    let (text, truncated) = truncate(&text, max);
    json!({"text":text,"truncated":truncated})
}
pub(crate) fn redacted(value: &str, max: usize) -> String {
    bounded_redacted_text(&json!(value), max)["text"]
        .as_str()
        .unwrap_or("")
        .to_owned()
}
pub fn bounded_request_failure(input: &Value) -> String {
    let method = bounded_redacted_text(&input["method"], 32);
    let method = method["text"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("GET");
    let error = bounded_redacted_text(&input["errorText"], 256);
    let error = error["text"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("failed");
    redacted(
        &format!("{method} {} {error}", bounded_redacted_url(&input["url"])),
        1024,
    )
}
pub(crate) fn push_diagnostic(lines: &mut Vec<Utf16String>, value: String) {
    let value = Utf16String::from_unicode(&value).trimmed();
    let text = if value.len() > 500 {
        let head = value.clipped(458).trimmed();
        let mut units = head.as_units().to_vec();
        units.extend("\n[... truncated preview browser text ...]".encode_utf16());
        let json = units
            .iter()
            .map(|unit| format!("\\u{unit:04x}"))
            .collect::<String>();
        Utf16String::from_json(&format!("\"{json}\""))
            .expect("escaped UTF16 units form a JSON string")
    } else {
        value
    };
    lines.push(text);
    if lines.len() > 20 {
        lines.remove(0);
    }
}
fn provenance(url: &Value, filename: Option<&Value>, reason: String, stamp: &str) -> Value {
    let filename = filename
        .filter(|v| !v.is_null())
        .map(|v| {
            bounded_redacted_text(v, 256)["text"]
                .as_str()
                .unwrap_or("")
                .to_owned()
        })
        .filter(|s| !s.is_empty());
    json!({"url":bounded_redacted_url(url),"suggestedFilename":filename,"reason":reason,"decidedAt":stamp})
}
pub fn popup_decision(policy: &Value, url: &Value, origin: &str, stamp: &str) -> Value {
    let default = json!({"mode":"deny","decidedBy":"codevalanche_default"});
    let policy = if policy.is_null() { &default } else { policy };
    let prop = |k: &str| policy.get(k).map(js_text).unwrap_or("undefined".into());
    let (allowed, reason) = if policy["mode"] != "allow_same_origin" {
        (
            false,
            format!(
                "popup policy is {} (decided by {})",
                prop("mode"),
                prop("decidedBy")
            ),
        )
    } else {
        match url::Url::parse(&js_text(url)) {
            Err(_) => (
                false,
                "popup policy evaluation failed; denied fail-closed".into(),
            ),
            Ok(u) if u.origin().ascii_serialization() != origin => (
                false,
                "popup origin is outside the session's allowed preview origin".into(),
            ),
            Ok(_) => (
                true,
                format!("same-origin popup allowed by {}", prop("decidedBy")),
            ),
        }
    };
    json!({"kind":"popup","decision":if allowed{"allowed"}else{"denied"},"provenance":provenance(url,None,reason,stamp)})
}
pub fn has_download_authorization(auth: Option<&Value>) -> bool {
    auth.is_some_and(|a| {
        a["granted"] == true
            && a["grantedBy"]
                .as_str()
                .is_some_and(|s| !s.trim_matches(white).is_empty())
    })
}
pub fn download_decision(
    auth: Option<&Value>,
    url: &Value,
    filename: Option<&Value>,
    stamp: &str,
) -> Value {
    let (allowed, reason) = match auth {
        None => (
            false,
            "no explicit download authorization was present in the call".into(),
        ),
        Some(a) if a["granted"] != true => (
            false,
            "no explicit download authorization was present in the call".into(),
        ),
        Some(a) if !has_download_authorization(Some(a)) => (
            false,
            "download authorization is not attributable to a grantor".into(),
        ),
        Some(a) => (
            true,
            format!(
                "download authorized by {}",
                bounded_redacted_text(&a["grantedBy"], 128)["text"]
                    .as_str()
                    .unwrap_or("")
            ),
        ),
    };
    json!({"kind":"download","decision":if allowed{"allowed"}else{"denied"},"provenance":provenance(url,filename,reason,stamp)})
}
pub fn side_effect_disclosure(decisions: &[Value], dialogs: &[Value]) -> Value {
    if decisions.is_empty() && dialogs.is_empty() {
        return Value::Null;
    }
    let mut counts = [0u64; 4];
    let mut reasons = vec![];
    let mut add = |reason: String| {
        if !reason.is_empty() && !reasons.contains(&reason) && reasons.len() < 4 {
            reasons.push(reason)
        }
    };
    for d in decisions {
        let denied = d["decision"] == "denied";
        let index = match (d["kind"] == "popup", denied) {
            (true, true) => 0,
            (true, false) => 1,
            (false, true) => 2,
            (false, false) => 3,
        };
        counts[index] += 1;
        if denied {
            add(redacted(
                d["provenance"]["reason"].as_str().unwrap_or(""),
                200,
            ));
        }
    }
    for d in dialogs {
        let message = redacted(d["message"].as_str().unwrap_or(""), 120);
        add(redacted(
            &format!(
                "the page opened a {} dialog and Codevalanche {} it{}",
                redacted(d["kind"].as_str().unwrap_or(""), 32),
                redacted(d["action"].as_str().unwrap_or(""), 32),
                if message.is_empty() {
                    String::new()
                } else {
                    format!(": {message}")
                }
            ),
            200,
        ));
    }
    json!({"refused":counts[0]+counts[2]>0||!dialogs.is_empty(),"deniedPopupCount":counts[0],"allowedPopupCount":counts[1],"deniedDownloadCount":counts[2],"allowedDownloadCount":counts[3],"dialogCount":dialogs.len(),"reasons":reasons})
}
pub fn describe_side_effects(disclosure: &Value) -> Value {
    if disclosure.is_null() {
        return Value::Null;
    }
    let mut clauses = vec![];
    for (key, noun, verb) in [
        ("deniedPopupCount", "popup", "refused"),
        ("deniedDownloadCount", "download", "refused"),
        ("allowedPopupCount", "popup", "allowed"),
        ("allowedDownloadCount", "download", "allowed"),
        ("dialogCount", "dialog", "answered"),
    ] {
        let n = disclosure[key].as_u64().unwrap_or(0);
        if n > 0 {
            clauses.push(format!(
                "{n} {noun}{} {verb}",
                if n == 1 { "" } else { "s" }
            ));
        }
    }
    if clauses.is_empty() {
        return Value::Null;
    }
    let head = format!("Side effects: {}.", clauses.join(", "));
    let reasons = disclosure["reasons"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_default();
    if reasons.is_empty() {
        return json!(redacted(&head, 1024));
    }
    let total = disclosure["deniedPopupCount"].as_u64().unwrap_or(0)
        + disclosure["deniedDownloadCount"].as_u64().unwrap_or(0)
        + disclosure["dialogCount"].as_u64().unwrap_or(0);
    let label = if (reasons.len() as u64) < total {
        format!("First {} of {total}", reasons.len())
    } else {
        format!("Reason{}", if reasons.len() == 1 { "" } else { "s" })
    };
    json!(redacted(
        &format!("{head} {label}: {}.", reasons.join("; ")),
        1024
    ))
}
/// Exactly the command-output secret patterns, without whitespace, URL or
/// truncation transforms. Each UTF-16 code unit has an injective scalar
/// representation while regex runs, so lone surrogates are never replaced.
pub fn redact_command_output_raw(value: &Utf16String) -> Utf16String {
    let mut encoded = value
        .as_units()
        .iter()
        .map(|u| {
            char::from_u32(if (0xd800..=0xdfff).contains(u) {
                0xf0000 + u32::from(*u) - 0xd800
            } else {
                u32::from(*u)
            })
            .unwrap()
        })
        .collect::<String>();
    encoded = redact_patterns(encoded);
    let units = encoded
        .chars()
        .map(|c| {
            let u = c as u32;
            if (0xf0000..=0xf07ff).contains(&u) {
                (0xd800 + u - 0xf0000) as u16
            } else {
                u as u16
            }
        })
        .collect::<Vec<_>>();
    if let Ok(s) = String::from_utf16(&units) {
        return Utf16String::from_unicode(&s);
    }
    let escaped = units
        .iter()
        .map(|u| format!("\\u{u:04x}"))
        .collect::<String>();
    Utf16String::from_json(&format!("\"{escaped}\"")).expect("UTF16 units escape to valid JSON")
}
pub(crate) fn encode_utf16(value: &Utf16String) -> String {
    value
        .as_units()
        .iter()
        .map(|u| {
            char::from_u32(if (0xd800..=0xdfff).contains(u) {
                0xf0000 + u32::from(*u) - 0xd800
            } else {
                u32::from(*u)
            })
            .unwrap()
        })
        .collect()
}
pub(crate) fn decode_utf16(value: &str) -> Utf16String {
    let units = value
        .chars()
        .map(|c| {
            let u = c as u32;
            if (0xf0000..=0xf07ff).contains(&u) {
                (0xd800 + u - 0xf0000) as u16
            } else {
                u as u16
            }
        })
        .collect::<Vec<_>>();
    if let Ok(s) = String::from_utf16(&units) {
        return Utf16String::from_unicode(&s);
    }
    let escaped = units
        .iter()
        .map(|u| format!("\\u{u:04x}"))
        .collect::<String>();
    Utf16String::from_json(&format!("\"{escaped}\"")).expect("escaped UTF16")
}
/// Diagnostic normalization/redaction on UTF16, matching the source's return
/// of an unpaired code unit when no UTF8 truncation was necessary.
pub fn bounded_redacted_text_raw(value: &Utf16String, max: usize) -> Utf16String {
    let normalized = normalize(&encode_utf16(value));
    if normalized.is_empty() {
        return Utf16String::default();
    }
    static URLS: OnceLock<Regex> = OnceLock::new();
    let urls=URLS.get_or_init(||{let w=r"\x09-\x0d\x20\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";Regex::new(&format!(r#"(^|[^A-Za-z0-9_\u{{017f}}\u{{212a}}])((?i:https?|wss?)://[^{w}\x22\x27\x3c\x3e\x28\x29\x5b\x5d\x7b\x7d]+)"#)).unwrap()});
    let mut encoded = urls
        .replace_all(&normalized, |caps: &regex::Captures<'_>| {
            format!(
                "{}{}",
                &caps[1],
                encode_utf16(&Utf16String::from_unicode(&bounded_redacted_url(&json!(
                    decode_utf16(&caps[2]).to_url_input()
                ))))
            )
        })
        .into_owned();
    encoded = redact_patterns(encoded);
    let raw = decode_utf16(&encoded);
    let scalar = raw.to_url_input();
    if scalar.len() <= max {
        raw
    } else {
        Utf16String::from_unicode(&truncate(&scalar, max).0)
    }
}
pub(crate) fn push_diagnostic_raw(lines: &mut Vec<Utf16String>, value: Utf16String) {
    let value = value.trimmed();
    let text = if value.len() > 500 {
        let head = value.clipped(458).trimmed();
        let mut encoded = encode_utf16(&head);
        encoded.push_str("\n[... truncated preview browser text ...]");
        decode_utf16(&encoded)
    } else {
        value
    };
    lines.push(text);
    if lines.len() > 20 {
        lines.remove(0);
    }
}

fn raw_fields(
    raw: &serde_json::value::RawValue,
) -> Option<std::collections::HashMap<String, Box<serde_json::value::RawValue>>> {
    codevalanche_browser_data::parse_fields(raw.get())
}
fn raw_member(
    fields: &std::collections::HashMap<String, Box<serde_json::value::RawValue>>,
    key: &str,
) -> Utf16String {
    fields
        .get(key)
        .and_then(|v| Utf16String::from_json(v.get()))
        .unwrap_or_default()
}
fn concat_raw(parts: &[&Utf16String]) -> Utf16String {
    decode_utf16(&parts.iter().map(|s| encode_utf16(s)).collect::<String>())
}
/// Lossless source disclosure. Raw dialog messages and sampled reasons must
/// not pass through serde_json::Value or a scalar-string URL conversion.
pub fn side_effect_disclosure_raw(
    decisions: &[Value],
    dialogs: &[Box<serde_json::value::RawValue>],
) -> Box<serde_json::value::RawValue> {
    let raw = decisions
        .iter()
        .map(|v| {
            serde_json::value::RawValue::from_string(v.to_string()).expect("scalar policy JSON")
        })
        .collect::<Vec<_>>();
    side_effect_disclosure_json(&raw, dialogs)
}
/// Both policy provenance and dialog messages remain lossless JSON strings.
pub fn side_effect_disclosure_json(
    decisions: &[Box<serde_json::value::RawValue>],
    dialogs: &[Box<serde_json::value::RawValue>],
) -> Box<serde_json::value::RawValue> {
    use serde_json::value::RawValue;
    if decisions.is_empty() && dialogs.is_empty() {
        return RawValue::from_string("null".into()).expect("JSON null");
    }
    let mut counts = [0usize; 4];
    let mut reasons = Vec::<Utf16String>::new();
    let mut add = |reason: Utf16String| {
        if !reason.is_empty() && !reasons.contains(&reason) && reasons.len() < 4 {
            reasons.push(reason)
        }
    };
    for decision in decisions {
        let fields = raw_fields(decision).unwrap_or_default();
        let denied = raw_member(&fields, "decision") == Utf16String::from_unicode("denied");
        let index = match (
            raw_member(&fields, "kind") == Utf16String::from_unicode("popup"),
            denied,
        ) {
            (true, true) => 0,
            (true, false) => 1,
            (false, true) => 2,
            (false, false) => 3,
        };
        counts[index] += 1;
        if denied {
            let provenance = fields
                .get("provenance")
                .and_then(|r| raw_fields(r))
                .unwrap_or_default();
            add(bounded_redacted_text_raw(
                &raw_member(&provenance, "reason"),
                200,
            ));
        }
    }
    for dialog in dialogs {
        if let Some(fields) = raw_fields(dialog) {
            let kind = bounded_redacted_text_raw(&raw_member(&fields, "kind"), 32);
            let action = bounded_redacted_text_raw(&raw_member(&fields, "action"), 32);
            let message = bounded_redacted_text_raw(&raw_member(&fields, "message"), 120);
            let prefix = Utf16String::from_unicode("the page opened a ");
            let middle = Utf16String::from_unicode(" dialog and Codevalanche ");
            let suffix = Utf16String::from_unicode(" it");
            let mut reason = concat_raw(&[&prefix, &kind, &middle, &action, &suffix]);
            if !message.is_empty() {
                reason = concat_raw(&[&reason, &Utf16String::from_unicode(": "), &message]);
            }
            add(bounded_redacted_text_raw(&reason, 200));
        }
    }
    let reasons = serde_json::to_string(&reasons).expect("raw reason serialization");
    let text=format!("{{\"refused\":{},\"deniedPopupCount\":{},\"allowedPopupCount\":{},\"deniedDownloadCount\":{},\"allowedDownloadCount\":{},\"dialogCount\":{},\"reasons\":{reasons}}}",counts[0]+counts[2]>0||!dialogs.is_empty(),counts[0],counts[1],counts[2],counts[3],dialogs.len());
    RawValue::from_string(text).expect("raw disclosure JSON")
}
pub fn describe_side_effects_raw(disclosure: &serde_json::value::RawValue) -> Option<Utf16String> {
    let fields = raw_fields(disclosure)?;
    let number = |key: &str| {
        fields
            .get(key)
            .and_then(|v| serde_json::from_str::<u64>(v.get()).ok())
            .unwrap_or(0)
    };
    let mut clauses = vec![];
    for (key, noun, verb) in [
        ("deniedPopupCount", "popup", "refused"),
        ("deniedDownloadCount", "download", "refused"),
        ("allowedPopupCount", "popup", "allowed"),
        ("allowedDownloadCount", "download", "allowed"),
        ("dialogCount", "dialog", "answered"),
    ] {
        let count = number(key);
        if count > 0 {
            clauses.push(format!(
                "{count} {noun}{} {verb}",
                if count == 1 { "" } else { "s" }
            ));
        }
    }
    if clauses.is_empty() {
        return None;
    }
    let head = Utf16String::from_unicode(&format!("Side effects: {}.", clauses.join(", ")));
    let reasons = fields
        .get("reasons")
        .and_then(|v| serde_json::from_str::<Vec<Utf16String>>(v.get()).ok())
        .unwrap_or_default();
    if reasons.is_empty() {
        return Some(bounded_redacted_text_raw(&head, 1024));
    }
    let total = number("deniedPopupCount") + number("deniedDownloadCount") + number("dialogCount");
    let label = if (reasons.len() as u64) < total {
        format!("First {} of {total}", reasons.len())
    } else {
        format!("Reason{}", if reasons.len() == 1 { "" } else { "s" })
    };
    let mut joined = Utf16String::default();
    for (i, reason) in reasons.iter().enumerate() {
        if i > 0 {
            joined = concat_raw(&[&joined, &Utf16String::from_unicode("; ")]);
        }
        joined = concat_raw(&[&joined, reason]);
    }
    let result = concat_raw(&[
        &head,
        &Utf16String::from_unicode(&format!(" {label}: ")),
        &joined,
        &Utf16String::from_unicode("."),
    ]);
    Some(bounded_redacted_text_raw(&result, 1024))
}

/// Scalar compatibility projection only. Authoritative policy/disclosure and
/// download events use RawValue, never this replacement-string adapter.
pub(crate) fn scalar_policy_json(raw: &serde_json::value::RawValue) -> Value {
    if let Some(text) = Utf16String::from_json(raw.get()) {
        return Value::String(
            text.to_unicode()
                .unwrap_or_else(|| String::from_utf16_lossy(text.as_units())),
        );
    }
    if raw.get().starts_with('{') {
        return Value::Object(
            raw_fields(raw)
                .unwrap_or_default()
                .iter()
                .map(|(key, value)| (key.clone(), scalar_policy_json(value)))
                .collect(),
        );
    }
    if raw.get().starts_with('[') {
        let array = serde_json::from_str::<Vec<Box<serde_json::value::RawValue>>>(raw.get())
            .unwrap_or_default();
        return Value::Array(
            array
                .iter()
                .map(|value| scalar_policy_json(value))
                .collect(),
        );
    }
    serde_json::from_str(raw.get()).unwrap_or(Value::Null)
}
fn policy_raw_text(raw: Option<&serde_json::value::RawValue>) -> Utf16String {
    let Some(raw) = raw else {
        return Utf16String::from_unicode("undefined");
    };
    if let Some(text) = Utf16String::from_json(raw.get()) {
        return text;
    }
    if raw.get().starts_with('{') {
        return Utf16String::from_unicode("[object Object]");
    }
    if raw.get().starts_with('[') {
        let array = serde_json::from_str::<Vec<Box<serde_json::value::RawValue>>>(raw.get())
            .unwrap_or_default();
        let mut result = Utf16String::default();
        for (index, value) in array.iter().enumerate() {
            if index > 0 {
                result = concat_raw(&[&result, &Utf16String::from_unicode(",")]);
            }
            if value.get() != "null" {
                result = concat_raw(&[&result, &policy_raw_text(Some(value))]);
            }
        }
        return result;
    }
    Utf16String::from_unicode(&js_text(
        &serde_json::from_str(raw.get()).unwrap_or(Value::Null),
    ))
}
pub(crate) fn policy_mode_allows_same_origin(policy: &serde_json::value::RawValue) -> bool {
    raw_fields(policy)
        .and_then(|fields| {
            fields
                .get("mode")
                .and_then(|v| Utf16String::from_json(v.get()))
        })
        .is_some_and(|mode| mode == Utf16String::from_unicode("allow_same_origin"))
}
pub fn has_download_authorization_json(auth: Option<&serde_json::value::RawValue>) -> bool {
    auth.and_then(raw_fields).is_some_and(|fields| {
        fields
            .get("granted")
            .is_some_and(|value| value.get() == "true")
            && fields
                .get("grantedBy")
                .and_then(|value| Utf16String::from_json(value.get()))
                .is_some_and(|grantor| !grantor.trimmed().is_empty())
    })
}
pub(crate) fn download_grantor_json(
    auth: Option<&serde_json::value::RawValue>,
) -> Box<serde_json::value::RawValue> {
    auth.and_then(raw_fields)
        .and_then(|mut fields| fields.remove("grantedBy"))
        .unwrap_or_else(|| {
            serde_json::value::RawValue::from_string("null".into()).expect("JSON null")
        })
}
fn raw_policy_decision(
    kind: &str,
    allowed: bool,
    url: &Value,
    filename: Option<&Value>,
    reason: &Utf16String,
    stamp: &str,
) -> Box<serde_json::value::RawValue> {
    let provenance = provenance(url, filename, String::new(), stamp);
    let text=format!("{{\"kind\":{},\"decision\":{},\"provenance\":{{\"url\":{},\"suggestedFilename\":{},\"reason\":{},\"decidedAt\":{}}}}}",json!(kind),json!(if allowed{"allowed"}else{"denied"}),provenance["url"],provenance["suggestedFilename"],reason.json_text(),json!(stamp));
    serde_json::value::RawValue::from_string(text).expect("lossless policy JSON")
}
pub fn popup_decision_json(
    policy: &serde_json::value::RawValue,
    url: &Value,
    origin: &str,
    stamp: &str,
) -> Box<serde_json::value::RawValue> {
    let defaults = serde_json::value::RawValue::from_string(
        r#"{"mode":"deny","decidedBy":"codevalanche_default"}"#.into(),
    )
    .expect("default policy JSON");
    let policy = if policy.get() == "null" {
        defaults.as_ref()
    } else {
        policy
    };
    let fields = raw_fields(policy).unwrap_or_default();
    let decider = policy_raw_text(fields.get("decidedBy").map(AsRef::as_ref));
    let (allowed, reason) = if !policy_mode_allows_same_origin(policy) {
        (
            false,
            concat_raw(&[
                &Utf16String::from_unicode("popup policy is "),
                &policy_raw_text(fields.get("mode").map(AsRef::as_ref)),
                &Utf16String::from_unicode(" (decided by "),
                &decider,
                &Utf16String::from_unicode(")"),
            ]),
        )
    } else {
        match url::Url::parse(&js_text(url)) {
            Err(_) => (
                false,
                Utf16String::from_unicode("popup policy evaluation failed; denied fail-closed"),
            ),
            Ok(parsed) if parsed.origin().ascii_serialization() != origin => (
                false,
                Utf16String::from_unicode(
                    "popup origin is outside the session's allowed preview origin",
                ),
            ),
            Ok(_) => (
                true,
                concat_raw(&[
                    &Utf16String::from_unicode("same-origin popup allowed by "),
                    &decider,
                ]),
            ),
        }
    };
    raw_policy_decision("popup", allowed, url, None, &reason, stamp)
}
pub fn download_decision_json(
    auth: Option<&serde_json::value::RawValue>,
    url: &Value,
    filename: Option<&Value>,
    stamp: &str,
) -> Box<serde_json::value::RawValue> {
    let fields = auth.and_then(raw_fields).unwrap_or_default();
    let granted = fields
        .get("granted")
        .is_some_and(|value| value.get() == "true");
    let (allowed, reason) = if !granted {
        (
            false,
            Utf16String::from_unicode("no explicit download authorization was present in the call"),
        )
    } else if !has_download_authorization_json(auth) {
        (
            false,
            Utf16String::from_unicode("download authorization is not attributable to a grantor"),
        )
    } else {
        let grantor = bounded_redacted_text_raw(&raw_member(&fields, "grantedBy"), 128);
        (
            true,
            concat_raw(&[
                &Utf16String::from_unicode("download authorized by "),
                &grantor,
            ]),
        )
    };
    raw_policy_decision("download", allowed, url, filename, &reason, stamp)
}
pub(crate) fn raw_policy_allowed(decision: &serde_json::value::RawValue) -> bool {
    raw_fields(decision)
        .and_then(|fields| {
            fields
                .get("decision")
                .and_then(|value| Utf16String::from_json(value.get()))
        })
        .is_some_and(|decision| decision == Utf16String::from_unicode("allowed"))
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
    fn every_shared_shape_is_masked_in_page_text() {
        for token in tokens() {
            let out = bounded_redacted_text(&json!(format!("push {token} now")), 1000);
            assert_eq!(out["text"], json!("push [REDACTED] now"));
        }
    }
}

#[cfg(test)]
mod assignment_regression {
    use super::redact_patterns;

    #[test]
    fn raw_assignments_keep_js_whitespace_and_stop_at_commas() {
        for key in ["API_KEY", "DEMO_TOKEN", "secret", "LAB_PASSWORD"] {
            let input = format!("{key}\u{feff}=\u{a0}sample,rest");
            let expected = format!("{key}\u{feff}=\u{a0}[REDACTED],rest");
            assert_eq!(redact_patterns(input), expected);
            let nel = format!("{key}\u{85}=sample");
            assert_eq!(redact_patterns(nel.clone()), nel);
        }
    }
}

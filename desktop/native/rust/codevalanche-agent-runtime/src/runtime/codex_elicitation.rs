//! n10 V5: a Codex MCP elicitation that is not a tool's approval (an MCP
//! server's form, or a link it asks the user to open) reaches the owner, as the
//! Codex CLI shows it, instead of the -32001 refusal. Nothing is answered on the
//! owner's behalf, in any mode: the card's Accept, Decline or Cancel is the
//! answer Codex gets (`{action, content}`).
use serde_json::{json, Map, Value};

use super::native_controls::CODEX_MCP_ELICITATION;

pub(crate) const MAX_FIELDS: usize = 20;
pub(crate) const MAX_TEXT: usize = 4000;
pub(crate) const MAX_SERVER_UTF16: usize = 200;
pub(crate) const MAX_URL_BYTES: usize = 4096;
pub(crate) const MAX_NAME_BYTES: usize = 200;
pub(crate) const MAX_TITLE_UTF16: usize = 500;
pub(crate) const MAX_DESCRIPTION_UTF16: usize = 2000;
pub(crate) const MAX_ENUM_BYTES: usize = 500;
pub(crate) const MAX_ENUM_ITEMS: usize = 50;
pub(crate) const MAX_INPUT_SCALARS: u64 = MAX_TEXT as u64 * 4;

const EMAIL: &str = "email";
const URI: &str = "uri";
const DATE: &str = "date";
const DATE_TIME: &str = "date-time";
pub(crate) const FORMATS: [&str; 4] = [EMAIL, URI, DATE, DATE_TIME];
// Shared by the editor and the runtime. Only the syntax is a pattern:
// both readers also check that the calendar date exists.
pub(crate) const EMAIL_PATTERN: &str = r"^[^@\p{White_Space}\uFEFF]+@[^@\p{White_Space}\uFEFF]+\.[^.@\p{White_Space}\uFEFF]+$";
pub(crate) const DATE_PATTERN: &str = r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$";
pub(crate) const DATE_TIME_PATTERN: &str = r"^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt](?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]+)?)?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?$";

const ACCEPT: &str = "accept";
const DECLINE: &str = "decline";
const CANCEL: &str = "cancel";
pub(crate) const ACTIONS: [&str; 3] = [ACCEPT, DECLINE, CANCEL];
pub(crate) const CLOSED: &str = "elicitation_closed";
pub(crate) const CONTENT_INVALID: &str = "elicitation_content_invalid";

const UNSUPPORTED: &str = "unsupported";
const CONTENT: &str = "content";
const UNKNOWN: &str = "unknown";
const INVALID: &str = "invalid";
const REQUIRED: &str = "required";
const ACTION: &str = "action";
pub(crate) const RULES: [&str; 6] = [UNSUPPORTED, CONTENT, UNKNOWN, INVALID, REQUIRED, ACTION];

/// A form or URL elicitation the owner answers. A tool approval
/// (`_meta.codex_approval_kind = "mcp_tool_call"`) keeps its approval card.
pub fn relayed(method: &str, params: &Value) -> bool {
    method == CODEX_MCP_ELICITATION
        && params["_meta"]["codex_approval_kind"] != "mcp_tool_call"
        && bounded(&params["serverName"], MAX_SERVER_UTF16).is_some()
        && matches!(mode(params), Some("form" | "url"))
}

fn mode(params: &Value) -> Option<&str> {
    match params["mode"].as_str() {
        Some(mode) => Some(mode),
        // MCP's first elicitation shape had no mode: a form.
        None if params["requestedSchema"].is_object() => Some("form"),
        None => None,
    }
}

/// The card: the server's own words, and either the form's flat fields or the
/// link. A form the card cannot show field by field is `unsupported`: the
/// owner can still decline or cancel it.
pub fn card(params: &Value, request_id: &str) -> Value {
    let mode = mode(params).unwrap_or("form");
    let mut card = json!({
        "requestId": request_id,
        "harnessId": "codex",
        "serverName": bounded(&params["serverName"], MAX_SERVER_UTF16).unwrap_or_default(),
        "message": bounded(&params["message"], MAX_TEXT).unwrap_or_default(),
        "mode": mode,
    });
    if mode == "url" {
        match params["url"].as_str().filter(|url| web_link(url)) {
            Some(url) => card["url"] = json!(url),
            None => card["unsupported"] = json!(true),
        }
        return card;
    }
    match fields(&params["requestedSchema"]) {
        Some(fields) => card["fields"] = Value::Array(fields),
        None => {
            card["fields"] = Value::Null;
            card["unsupported"] = json!(true);
        }
    }
    card
}

fn web_link(url: &str) -> bool {
    url.len() <= MAX_URL_BYTES
        && (url.starts_with("https://") || url.starts_with("http://"))
        && !url.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn bounded(value: &Value, max: usize) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty() && s.encode_utf16().count() <= max)
}

/// MCP's restricted schema: an object of primitive properties.
fn fields(schema: &Value) -> Option<Vec<Value>> {
    if schema["type"] != "object" {
        return None;
    }
    let properties = schema["properties"].as_object()?;
    if properties.len() > MAX_FIELDS {
        return None;
    }
    let required: Vec<&str> = schema["required"].as_array().map(|r| r.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let mut out = Vec::new();
    for (name, property) in properties {
        if name.is_empty() || name.len() > MAX_NAME_BYTES {
            return None;
        }
        let mut field = json!({"name": name, "required": required.contains(&name.as_str())});
        for (key, max) in [("title", MAX_TITLE_UTF16), ("description", MAX_DESCRIPTION_UTF16)] {
            if let Some(text) = bounded(&property[key], max) {
                field[key] = json!(text);
            }
        }
        let options = enum_options(property);
        // A declared choice that cannot be represented is not a text input.
        if options.is_none() && ["enum", "oneOf", "anyOf"].iter().any(|key| property.get(*key).is_some()) {
            return None;
        }
        let kind = match (property["type"].as_str(), &options) {
            (Some("string") | None, Some(_)) => "enum",
            (Some("string"), None) => "string",
            (Some("number"), None) => "number",
            (Some("integer"), None) => "integer",
            (Some("boolean"), None) => "boolean",
            _ => return None,
        };
        field["type"] = json!(kind);
        if let Some(options) = options {
            field["options"] = Value::Array(options);
        }
        for key in ["minLength", "maxLength"] {
            if let Some(n) = property[key].as_u64() {
                field[key] = json!(n);
            }
        }
        for key in ["minimum", "maximum"] {
            if property[key].is_number() {
                field[key] = property[key].clone();
            }
        }
        if let Some(format) = property["format"].as_str().filter(|f| FORMATS.contains(f)) {
            field["format"] = json!(format);
        }
        if !property["default"].is_null() && valid_value(&field, &property["default"]) {
            field["default"] = property["default"].clone();
        }
        out.push(field);
    }
    Some(out)
}

/// `enum` (with `enumNames`), or `oneOf`/`anyOf` of `{const, title}`.
fn enum_options(property: &Value) -> Option<Vec<Value>> {
    let option = |value: &Value, label: Option<&str>| -> Option<Value> {
        let value = value.as_str().filter(|v| !v.is_empty() && v.len() <= MAX_ENUM_BYTES)?;
        let label = label
            .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= MAX_TITLE_UTF16)
            .unwrap_or(value);
        Some(json!({"value": value, "label": label}))
    };
    let out: Option<Vec<Value>> = if let Some(values) = property["enum"].as_array() {
        let names = property["enumNames"].as_array();
        values.iter().enumerate().map(|(i, v)| option(v, names.and_then(|n| n.get(i)).and_then(Value::as_str))).collect()
    } else if let Some(choices) = property["oneOf"].as_array().or_else(|| property["anyOf"].as_array()) {
        choices.iter().map(|c| option(&c["const"], c["title"].as_str())).collect()
    } else {
        return None;
    };
    out.filter(|o| !o.is_empty() && o.len() <= MAX_ENUM_ITEMS)
}

fn format_ok(format: Option<&str>, text: &str) -> bool {
    let matches = |pattern: &str| regex::Regex::new(pattern).is_ok_and(|re| re.is_match(text));
    match format {
        Some(EMAIL) => matches(EMAIL_PATTERN),
        Some(URI) => url::Url::parse(text).is_ok(),
        Some(DATE | DATE_TIME) => {
            let pattern = if format == Some(DATE) { DATE_PATTERN } else { DATE_TIME_PATTERN };
            matches(pattern) && text.get(..10).is_some_and(|date| {
                chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok()
            })
        }
        _ => true,
    }
}

fn valid_value(field: &Value, value: &Value) -> bool {
    match field["type"].as_str() {
        Some("boolean") => value.is_boolean(),
        Some("enum") => field["options"].as_array().is_some_and(|o| o.iter().any(|o| o["value"] == *value)),
        Some("string") => value.as_str().is_some_and(|s| {
            let n = s.chars().count() as u64;
            n <= MAX_INPUT_SCALARS
                && field["minLength"].as_u64().is_none_or(|m| n >= m)
                && field["maxLength"].as_u64().is_none_or(|m| n <= m)
                && format_ok(field["format"].as_str(), s)
        }),
        Some(kind @ ("number" | "integer")) => value.as_f64().is_some_and(|n| {
            (kind == "number" || value.is_i64() || value.is_u64())
                && field["minimum"].as_f64().is_none_or(|m| n >= m)
                && field["maximum"].as_f64().is_none_or(|m| n <= m)
        }),
        _ => false,
    }
}

/// The owner's answer, as Codex reads it. `Err((field, rule))` names the field
/// that is missing or does not fit, and why, so the card can say which one.
pub fn response(card: &Value, action: &str, content: &Value) -> Result<Value, (String, &'static str)> {
    match action {
        DECLINE | CANCEL => Ok(json!({"action": action, "content": null})),
        ACCEPT if card["unsupported"] == true => Err((String::new(), UNSUPPORTED)),
        ACCEPT if card["mode"] == "url" => Ok(json!({"action": ACCEPT, "content": null})),
        ACCEPT => {
            let given = match content {
                Value::Null => Map::new(),
                Value::Object(map) => map.clone(),
                _ => return Err((String::new(), CONTENT)),
            };
            let fields = card["fields"].as_array().cloned().unwrap_or_default();
            if let Some(unknown) = given.keys().find(|k| !fields.iter().any(|f| f["name"] == k.as_str())) {
                return Err((unknown.clone(), UNKNOWN));
            }
            let mut out = Map::new();
            for field in &fields {
                let name = field["name"].as_str().unwrap_or_default();
                let raw = given.get(name).filter(|v| !v.is_null());
                let cleaned;
                let submitted = match raw.and_then(Value::as_str) {
                    Some(text) if field["type"] == "string" => {
                        if text.chars().count() as u64 > MAX_INPUT_SCALARS {
                            return Err((name.to_owned(), INVALID));
                        }
                        let text = crate::projection::js_trim(text);
                        // Keep the existing distinction between a missing required key
                        // and an explicitly submitted but invalid value.
                        if text.is_empty() && field["required"] == true {
                            return Err((name.to_owned(), INVALID));
                        }
                        cleaned = Value::String(text.to_owned());
                        (!text.is_empty()).then_some(&cleaned)
                    }
                    _ => raw,
                };
                match submitted {
                    Some(value) if valid_value(field, value) => {
                        out.insert(name.to_owned(), value.clone());
                    }
                    Some(_) => return Err((name.to_owned(), INVALID)),
                    None if field["required"] == true => return Err((name.to_owned(), REQUIRED)),
                    None => {}
                }
            }
            Ok(json!({"action": ACCEPT, "content": out}))
        }
        _ => Err((String::new(), ACTION)),
    }
}

/// The card's answer reached a request that is gone (settled, or its run
/// ended): one refusal the card reads.
pub fn closed() -> crate::AgentError {
    crate::AgentError::new(409, CLOSED, CLOSED)
}

/// `run_terminal`, bare (`mutable_state`) or with its run and kind
/// (`run_terminal:{id}:{kind}`, the Agent API's open-state check).
pub fn run_ended(code: &str) -> bool {
    code == super::RUN_TERMINAL || code.starts_with(super::TERMINAL_ERROR_PREFIX)
}

/// What Codex gets when the run stops before the owner answered: MCP's cancel.
pub fn withdrawn() -> Value {
    json!({"action": CANCEL, "content": null})
}

/// The journaled request: the card under `elicitation`, plus one plain
/// question with the server's words, so a build that does not know the card
/// still shows that something waits (the question family's closed events).
pub fn request(params: &Value, native_id: &Value) -> Value {
    let native = native_id.as_str().map(str::to_owned).unwrap_or_else(|| native_id.to_string());
    let id: String = format!("codex_elicitation_{native}")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .take(codevalanche_agent_control::questions::MAX_ID_ASCII_BYTES)
        .collect();
    let card = card(params, &id);
    let prompt = [&card["message"], &card["serverName"]]
        .into_iter()
        .filter_map(Value::as_str)
        .find(|s| !s.is_empty())
        .unwrap_or("MCP")
        .to_owned();
    json!({
        "requestId": id,
        "questions": [{"id": "question_1", "prompt": prompt, "multiSelect": false, "allowOther": true, "options": []}],
        "elicitation": card,
    })
}

#[cfg(test)]
#[path = "codex_elicitation_tests.rs"]
mod tests;

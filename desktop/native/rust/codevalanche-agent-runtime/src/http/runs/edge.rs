//! Retained HTTP body, bounded schema issues and native control edge rules.
use crate::{
    http::input,
    projection::{js_trim, text},
    workspace::BodyState,
};
use serde_json::{json, Value};
fn edge_schema(schema: &Value, value: &Value) -> Value {
    if schema
        .get("not")
        .is_some_and(|v| v.as_object().is_some_and(|o| o.is_empty()))
    {
        return json!({"enum":[]});
    }
    let mut schema = schema.clone();
    if !value.is_null() {
        if let Some(options) = schema["anyOf"].as_array() {
            if options.len() == 2 && options.iter().any(|s| s["type"] == "null") {
                return edge_schema(options.iter().find(|s| s["type"] != "null").unwrap(), value);
            }
        }
        if let Some(types) = schema["type"].as_array() {
            let types: Vec<_> = types.iter().filter(|v| **v != "null").cloned().collect();
            if types.len() == 1 {
                schema["type"] = types[0].clone();
            }
        }
    }
    if let Some(properties) = schema["properties"].as_object_mut() {
        for (key, child) in properties {
            if let Some(value) = value.get(key) {
                *child = edge_schema(child, value);
            }
        }
    }
    if let Some(items) = schema.get_mut("items") {
        *items = edge_schema(items, &Value::Null);
    }
    schema
}
fn raw_schemas() -> &'static Value {
    static SCHEMAS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    SCHEMAS.get_or_init(|| {
        serde_json::from_str(include_str!("../input_schemas.json")).expect("captured input schemas")
    })
}
fn request_schema(name: &str) -> Option<&'static Value> {
    if name == super::cancel::BODY_SCHEMA {
        return Some(&super::cancel::REQUEST_SCHEMA);
    }
    raw_schemas().get(name)
}
fn parse_edge(name: &str, value: &Value) -> crate::AgentResult<Value> {
    match request_schema(name) {
        Some(schema) => {
            codevalanche_projects::studio::history::parse_schema(&edge_schema(schema, value), value)
                .map_err(Into::into)
        }
        None => input::parse(name, value),
    }
}
fn never_value<'a>(schema: &Value, value: &'a Value, path: &Value) -> Option<&'a Value> {
    let mut schema = schema;
    let mut value = value;
    for segment in path.as_array()? {
        if let Some(key) = segment.as_str() {
            schema = &schema["properties"][key];
            value = &value[key];
        } else if let Some(index) = segment.as_u64() {
            schema = &schema["items"];
            value = &value[index as usize];
        } else {
            return None;
        }
    }
    schema
        .get("not")
        .is_some_and(|v| v.as_object().is_some_and(|o| o.is_empty()))
        .then_some(value)
}
pub(crate) const INVALID_REQUEST_BODY: &str = "Invalid request body";
pub(super) const INVALID_JSON: &str = "invalid_json";

fn malformed() -> Value {
    json!({"ok":false,"status":400,"body":{"ok":false,"error":INVALID_REQUEST_BODY,"issues":[{"code":INVALID_JSON,"path":[],"message":"Request body is not valid JSON."}]}})
}
pub fn object(body: &BodyState, allow_empty: bool) -> Value {
    match body {
        BodyState::Absent if allow_empty => json!({"ok":true,"body":{}}),
        BodyState::Absent | BodyState::Malformed => malformed(),
        BodyState::Json(value) if value.is_object() => json!({"ok":true,"body":value}),
        _ => json!({"ok":false,"status":400,"body":{"ok":false,"error":INVALID_REQUEST_BODY}}),
    }
}
pub(super) const MAX_ISSUES: usize = 20;
pub(super) const MAX_ISSUE_PATH: usize = 10;
pub(super) const MAX_ISSUE_KEY_UTF16: usize = 100;
pub(super) const MAX_ISSUE_MESSAGE_UTF16: usize = 200;
fn bounded(value: &str, limit: usize) -> String {
    let units: Vec<_> = value.encode_utf16().collect();
    if units.len() <= limit {
        value.into()
    } else {
        format!("{}…", String::from_utf16_lossy(&units[..limit]))
    }
}
pub fn schema(
    name: &str,
    value: &Value,
    error: &str,
    run: Option<&str>,
    by_field: &[(&str, &str)],
) -> Value {
    match parse_edge(name, value) {
        Ok(body) => json!({"ok":true,"body":body}),
        Err(e) => {
            let issues = e
                .details
                .as_ref()
                .and_then(|d| d["issues"].as_array())
                .cloned()
                .unwrap_or_default();
            let field = issues.first().and_then(|i| i["path"][0].as_str());
            let error = field
                .and_then(|f| by_field.iter().find(|(key, _)| *key == f).map(|(_, v)| *v))
                .unwrap_or(error);
            let issues: Vec<_> = issues
                .iter()
                .take(MAX_ISSUES)
                .map(|i| {
                    let mut code = text(&i["code"]);
                    let options = i["values"].as_array();
                    let message: String =
                        if let Some(value) = request_schema(name).and_then(|schema| never_value(schema, value, &i["path"])) {
                            code = codevalanche_projects::studio::history::ISSUE_INVALID_TYPE;
                            let kind = match value {
                                Value::Null => "null",
                                Value::Bool(_) => "boolean",
                                Value::String(_) => "string",
                                Value::Number(_) => "number",
                                Value::Array(_) => "array",
                                Value::Object(_) => "object",
                            };
                            format!("Invalid input: expected never, received {kind}")
                        } else if code == "invalid_value" {
                            code = if options.is_some_and(|o| o.len() == 1) {
                                "invalid_literal"
                            } else {
                                "invalid_enum_value"
                            };
                            if code == "invalid_literal" {
                                "Invalid literal value.".into()
                            } else {
                                format!(
                                    "Invalid enum value. Expected {}.",
                                    options
                                        .into_iter()
                                        .flatten()
                                        .map(|v| format!("'{}'", crate::projection::js_string(v)))
                                        .collect::<Vec<_>>()
                                        .join(" | ")
                                )
                            }
                        } else {
                            text(&i["message"]).into()
                        };
                    let path: Vec<_> = i["path"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .take(MAX_ISSUE_PATH)
                        .map(|v| {
                            v.as_str()
                                .map(|s| json!(bounded(s, MAX_ISSUE_KEY_UTF16)))
                                .unwrap_or(v.clone())
                        })
                        .collect();
                    json!({"code":code,"path":path,"message":bounded(&message,MAX_ISSUE_MESSAGE_UTF16)})
                })
                .collect();
            let mut body = json!({"ok":false,"error":error});
            if let Some(run) = run {
                body["runId"] = json!(run);
            }
            body["issues"] = json!(issues);
            json!({"ok":false,"status":400,"body":body})
        }
    }
}
pub fn approval(body: &Value) -> Value {
    super::approve::decision(body)
}
pub fn effort_level(value: Option<&Value>) -> Option<Option<String>> {
    match value {
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if s.is_empty() => Some(None),
        Some(Value::String(s))
            if regex::Regex::new("^[a-z][a-z0-9_-]{0,31}$")
                .unwrap()
                .is_match(s) =>
        {
            Some(Some(s.clone()))
        }
        _ => None,
    }
}
pub fn same_model(run: &Value, picked: &Value) -> bool {
    run.is_object()
        && picked.is_object()
        && run["modelId"].is_string()
        && [
            "modelId",
            "connectionId",
            "harnessId",
            "harnessConnectionId",
        ]
        .iter()
        .all(|k| run[*k] == picked[*k])
}
pub fn effort_without_worker(input: &Value) -> Value {
    if effort_level(input.get("effort")).is_none() {
        return json!({"ok":false,"error":"effort_invalid"});
    }
    let reason = if !same_model(&input["runModelChoice"], &input["pickedModelChoice"]) {
        "model_changed"
    } else if input["runModelChoice"]["harnessId"] != "claude-code" {
        "harness_applies_next_turn"
    } else {
        "run_not_live"
    };
    json!({"ok":true,"applied":"next_turn","reason":reason})
}
pub fn permission_mode(permission: &Value, harness: &str) -> Option<String> {
    if !permission.is_object() || permission["contractId"] != harness {
        return None;
    }
    let id = permission["value"].as_str()?;
    if id.is_empty() || id.encode_utf16().count() > 256 || id != js_trim(id) {
        return None;
    }
    let valid = match harness {
        "codex" => permission["native"]["permissions"] == id,
        "claude-code" => permission["native"]["permissionMode"] == id,
        "zcode" => {
            permission["native"]["mode"] == id
                && [
                    "plan",
                    "build",
                    "edit",
                    "yolo",
                    "auto",
                    "codevalanche:harness-default",
                ]
                .contains(&id)
        }
        "gemini-cli" => {
            permission["native"]["approvalMode"] == id
                && (id == "codevalanche:harness-default"
                    || regex::Regex::new("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
                        .unwrap()
                        .is_match(id))
        }
        _ => false,
    };
    valid.then(|| id.into())
}
pub fn permission_without_worker(input: &Value) -> Value {
    let harness = text(&input["harnessId"]);
    let Some(mode) = permission_mode(&input["permission"], harness) else {
        return json!({"ok":false,"error":"permission_invalid"});
    };
    json!({"ok":true,"applied":"next_turn","reason":if harness!="claude-code"{"harness_applies_next_turn"}else if mode=="codevalanche:harness-default"{"harness_default"}else{"run_not_live"}})
}

//! #118: conversation update/delete, the live permission mode, the archive
//! list and the slash-command catalog (`desktop/bridge/policy-conversations.mjs`).
//! Every route relays to the endpoint the Studio desktop itself calls.

use super::contracts as c;
use super::js::{as_object, encode_component, encode_query, json_byte_len, Query};
use super::Params;
use serde_json::{json, Map, Value};

/// The desktop prompt-expansion route's own request bound.
const HARNESS_EXPAND_MAX_BYTES: usize = 65_536;

/// `^[A-Za-z0-9_.-]{1,128}$`
pub fn workspace_segment(value: &str) -> bool {
    super::js::charset(value, 1, 128, |ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'))
}
/// `^[A-Za-z0-9_-]{1,96}$`
pub fn conversation_segment(value: &str) -> bool {
    super::js::charset(value, 1, 96, |ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))
}

/// The envelope the desktop's native adapters expect for a selected permission.
pub fn companion_native_permission_envelope(permission: &Value) -> Value {
    let contract = permission.get("contractId").cloned().unwrap_or(Value::Null);
    let value = permission.get("value").cloned().unwrap_or(Value::Null);
    let native = match contract.as_str() {
        Some("zcode") => Some(json!({ "mode": value })),
        Some("gemini-cli") => Some(json!({ "approvalMode": value })),
        Some("codex") => Some(json!({ "permissions": value })),
        Some("claude-code") => Some(json!({ "permissionMode": value })),
        _ => None,
    };
    match native {
        Some(native) => json!({ "contractId": contract, "value": value, "native": native }),
        None => json!({ "contractId": contract, "value": value }),
    }
}

const CONVERSATION_UPDATE_FIELDS: [&str; 7] = ["title", "pinned", "archived", "modelId", "reasoningEffort", "permissionMode", "read"];

pub fn build_companion_conversation_update_body(raw: &Value, _params: &Params) -> Result<Value, String> {
    let Some(raw) = as_object(raw) else { return Err("conversation_update_invalid".into()) };
    let mut body = Map::new();
    for field in CONVERSATION_UPDATE_FIELDS {
        let Some(value) = raw.get(field) else { continue };
        if !c::conversation_update_field(field, value) {
            return Err("conversation_update_invalid".into());
        }
        body.insert(field.into(), value.clone());
    }
    if body.is_empty() {
        return Err("conversation_update_empty".into());
    }
    Ok(Value::Object(body))
}

/// The desktop's Delete takes no body: nothing the phone sends travels.
pub fn build_companion_conversation_delete_body(raw: &Value, _params: &Params) -> Result<Value, String> {
    // `raw !== undefined && !isObject(raw)`: an absent body arrives as `{}`.
    if !raw.is_object() {
        return Err("conversation_delete_invalid".into());
    }
    Ok(Value::Null)
}

pub fn build_companion_run_permission_mode_body(raw: &Value, _params: &Params) -> Result<Value, String> {
    let Some(permission) = as_object(raw).and_then(|raw| raw.get("permission")) else { return Err("native_permission_invalid".into()) };
    if !c::native_permission_identity(permission) {
        return Err("native_permission_invalid".into());
    }
    let selected = json!({ "contractId": permission["contractId"], "value": permission["value"] });
    Ok(json!({ "permission": companion_native_permission_envelope(&selected) }))
}

const HARNESS_BINDING_REQUIRED: [&str; 4] = ["workspaceRoot", "driverId", "harnessId", "connectionId"];
const HARNESS_BINDING_OPTIONAL: [&str; 3] = ["modelConnectionId", "nativeAccountRef", "harnessVersion"];

/// Read the binding; `None` when a present value is malformed or a required one absent.
/// `read` yields `None` for absent/null, `Some(None)` for a present non-string.
fn read_harness_binding<'a>(read: impl Fn(&str) -> Option<Option<&'a str>>) -> Option<Vec<(&'static str, &'a str)>> {
    let mut binding = Vec::new();
    for field in HARNESS_BINDING_REQUIRED.into_iter().chain(HARNESS_BINDING_OPTIONAL) {
        match read(field) {
            None => {
                if HARNESS_BINDING_REQUIRED.contains(&field) {
                    return None;
                }
            }
            Some(Some(value)) if c::harness_binding_field(field, value) => binding.push((field, value)),
            Some(_) => return None,
        }
    }
    Some(binding)
}

pub fn read_companion_harness_commands_query(search: &Query) -> Result<String, String> {
    let binding = read_harness_binding(|field| search.get(field).map(Some)).ok_or("harness_commands_query_invalid")?;
    Ok(encode_query(binding))
}

pub fn build_companion_harness_command_expand_body(raw: &Value, _params: &Params) -> Result<Value, String> {
    let Some(object) = as_object(raw) else { return Err("harness_command_expand_invalid".into()) };
    let binding = read_harness_binding(|field| match object.get(field) {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_str()),
    });
    let command = object.get("command").cloned().unwrap_or(Value::Null);
    let source = object.get("sourceId").cloned().unwrap_or(Value::Null);
    let arguments = object.get("arguments").cloned().unwrap_or(Value::Null);
    let Some(binding) = binding else { return Err("harness_command_expand_invalid".into()) };
    if !c::harness_command(&command) || !c::harness_command_source_id(&source) || !c::harness_command_arguments(&arguments) {
        return Err("harness_command_expand_invalid".into());
    }
    let mut body = Map::new();
    for (field, value) in binding {
        body.insert(field.into(), json!(value));
    }
    body.insert("command".into(), command);
    body.insert("sourceId".into(), source);
    body.insert("arguments".into(), arguments);
    let body = Value::Object(body);
    if json_byte_len(&body) > HARNESS_EXPAND_MAX_BYTES {
        return Err("harness_command_expand_too_large".into());
    }
    Ok(body)
}

pub fn read_companion_archived_conversations_query(search: &Query) -> Result<String, String> {
    let mut pairs: Vec<(&str, &str)> = Vec::new();
    if let Some(limit) = search.get("limit") {
        let digits = limit.len() <= 3 && limit.bytes().all(|b| b.is_ascii_digit()) && !limit.starts_with('0') && !limit.is_empty();
        if !digits || !limit.parse::<u32>().is_ok_and(|n| (1..=200).contains(&n)) {
            return Err("archive_query_invalid".into());
        }
        pairs.push(("limit", limit));
    }
    if let Some(cursor) = search.get("cursor") {
        if !c::archived_cursor(cursor) {
            return Err("archive_query_invalid".into());
        }
        pairs.push(("cursor", cursor));
    }
    Ok(encode_query(pairs))
}

pub fn conversation_path(params: &Params) -> String {
    format!(
        "/api/codevalanche/workspaces/{}/conversations/{}",
        encode_component(params.workspace_id.as_deref().unwrap_or("")),
        encode_component(params.conversation_id.as_deref().unwrap_or(""))
    )
}

pub fn match_conversation_control(segments: &[&str], verb: &str) -> Option<Params> {
    match segments {
        ["companion", "workspaces", workspace, "conversations", conversation, last]
            if *last == verb && workspace_segment(workspace) && conversation_segment(conversation) =>
        {
            Some(Params { workspace_id: Some((*workspace).to_owned()), conversation_id: Some((*conversation).to_owned()), ..Params::default() })
        }
        _ => None,
    }
}

const ARCHIVE_UPSTREAM: &str = "/api/codevalanche-desktop/archive/conversations";
const HARNESS_COMMANDS_UPSTREAM: &str = "/api/codevalanche-desktop/harness-commands";

fn conversation_upstream(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("/api/codevalanche/workspaces/")?;
    let (workspace, rest) = rest.split_once('/')?;
    let conversation = rest.strip_prefix("conversations/")?;
    (workspace_segment(workspace) && conversation_segment(conversation)).then_some(workspace)
}

fn permission_mode_upstream(path: &str) -> bool {
    path.strip_prefix("/api/codevalanche-desktop/agent/runs/")
        .and_then(|rest| rest.strip_suffix("/permission-mode"))
        .is_some_and(c::run_id)
}

/// PATCH or DELETE on exactly one conversation, POST to a run's permission
/// mode or to the command expansion; nothing else.
pub fn is_conversation_control_upstream_write_allowed(method: &str, upstream_path: &str) -> bool {
    let verb = method.to_ascii_uppercase();
    if let Some(workspace) = conversation_upstream(upstream_path) {
        return (verb == "PATCH" || verb == "DELETE") && workspace != "." && workspace != "..";
    }
    verb == "POST" && (upstream_path == HARNESS_COMMANDS_UPSTREAM || permission_mode_upstream(upstream_path))
}

/// The query's keys are exactly the present names of `order`, once each, in that order.
fn has_closed_query(search: &Query, order: &[&str]) -> bool {
    let keys: Vec<&str> = search.keys().collect();
    let expected: Vec<&str> = order.iter().copied().filter(|name| search.has(name)).collect();
    keys == expected
}

pub fn is_conversation_control_upstream_read_allowed(upstream_path: &str) -> bool {
    if upstream_path == ARCHIVE_UPSTREAM {
        return true;
    }
    if let Some(query) = upstream_path.strip_prefix(ARCHIVE_UPSTREAM).and_then(|rest| rest.strip_prefix('?')) {
        let search = Query::parse(query);
        return has_closed_query(&search, &["limit", "cursor"]) && read_companion_archived_conversations_query(&search).is_ok();
    }
    if let Some(query) = upstream_path.strip_prefix(HARNESS_COMMANDS_UPSTREAM).and_then(|rest| rest.strip_prefix('?')) {
        let search = Query::parse(query);
        let order: Vec<&str> = HARNESS_BINDING_REQUIRED.into_iter().chain(HARNESS_BINDING_OPTIONAL).collect();
        return has_closed_query(&search, &order) && read_companion_harness_commands_query(&search).is_ok();
    }
    false
}

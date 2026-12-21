//! Port of `resolveWebRemoteRunBinding` (webRemoteRunBinding.mjs). A browser
//! may start a run only in a conversation the PC already has, in its own
//! project, with the model, account and permission mode the PC saved for it.
//! The PC's choice and reasoning replace whatever the browser sent; only the
//! explicit safe modes pass (Codex `:read-only`, Claude Code and Gemini CLI
//! `default`); plan, automatic, custom and inherited modes stay on the PC.
use super::phone_dispatch::{BrowserScope, PhoneUpstream, UpstreamError};
use super::route::PhonePolicy;
use serde_json::{Map, Value};

/// A binding failure: Node rethrows aborts and revocation as they are and
/// turns everything else into `web_remote_route_refused`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BindingError {
    Refused,
    Aborted,
    NotApproved,
}

type Bound<T> = std::result::Result<T, BindingError>;

const MAX_BYTES: usize = 16 * 1024 * 1024;
const FIELDS: [&str; 5] = ["connectionId", "driverId", "modelId", "harnessId", "harnessConnectionId"];

fn same_choice(left: &Value, right: &Value) -> bool {
    FIELDS.iter().all(|key| left.get(*key) == right.get(*key))
}

fn safe_mode(harness: &str) -> Option<&'static str> {
    match harness {
        "codex" => Some(":read-only"),
        "claude-code" | "gemini-cli" => Some("default"),
        _ => None,
    }
}

fn harness_driver(harness: &str) -> Option<&'static str> {
    match harness {
        "codex" => Some("codex"),
        "claude-code" => Some("anthropic-cli"),
        "gemini-cli" => Some("gemini"),
        _ => None,
    }
}

fn refuse<T>() -> Bound<T> {
    Err(BindingError::Refused)
}

async fn read(upstream: &dyn PhoneUpstream, scope: &BrowserScope, path: &str) -> Bound<Map<String, Value>> {
    let response = match upstream.read(path, scope).await {
        Ok(response) => response,
        Err(UpstreamError::Aborted) => return Err(BindingError::Aborted),
        Err(UpstreamError::NotApproved) => return Err(BindingError::NotApproved),
        Err(UpstreamError::Failed) => return refuse(),
    };
    if response.status != 200 || response.text.len() > MAX_BYTES {
        return refuse();
    }
    let Ok(Value::Object(value)) = serde_json::from_str::<Value>(&response.text) else { return refuse() };
    if value.get("ok") == Some(&Value::Bool(false)) {
        return refuse();
    }
    Ok(value)
}

fn rows(value: Option<&Value>) -> Bound<&Vec<Value>> {
    match value {
        Some(Value::Array(items)) if items.iter().all(Value::is_object) => Ok(items),
        _ => refuse(),
    }
}

fn one(rows: Vec<&Value>) -> Bound<&Value> {
    match rows.as_slice() {
        [only] => Ok(only),
        _ => refuse(),
    }
}

fn connection(connections: &[Value], driver_id: &Value, connection_id: &Value) -> Bound<()> {
    let candidates: Vec<&Value> =
        connections.iter().filter(|row| row.get("driverId") == Some(driver_id) && row["status"]["kind"] == "runnable").collect();
    let selected = one(candidates)?;
    if selected.get("connectionId") != Some(connection_id) || selected["status"]["capabilities"]["externalAgent"] != Value::Bool(true) {
        return refuse();
    }
    if connections.iter().filter(|row| row.get("connectionId") == Some(connection_id)).count() != 1 {
        return refuse();
    }
    Ok(())
}

pub async fn resolve(policy: &dyn PhonePolicy, body: &Value, upstream: &dyn PhoneUpstream, scope: &BrowserScope) -> Bound<Value> {
    let Some(object) = body.as_object() else { return refuse() };
    if object.contains_key("nativePermission") {
        return refuse();
    }
    let Some(validated) = policy.run_start_body(body) else { return refuse() };
    let conversation_id = validated.get("conversationId").filter(|v| v.as_str().is_some_and(|s| !s.is_empty()));
    if conversation_id.is_none() || validated.get("resumeRunId").is_some_and(|v| !v.is_null() && v != "") {
        return refuse();
    }
    if object.get("conversationId") != validated.get("conversationId")
        || object.get("workspaceRoot") != validated.get("workspaceRoot")
        || object.get("modelId") != validated.get("modelId")
    {
        return refuse();
    }
    let workspace_root = object.get("workspaceRoot");
    let model_id = object.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let catalog = read(upstream, scope, "/api/codevalanche-desktop/agent/companion").await?;
    if catalog.get("ok") != Some(&Value::Bool(true)) {
        return refuse();
    }
    let conversation = one(rows(catalog.get("conversations"))?.iter().filter(|row| row.get("id") == object.get("conversationId")).collect())?;
    let workspace_id = conversation.get("workspaceId").cloned().unwrap_or(Value::Null);
    if !policy.workspace_id_valid(&workspace_id)
        || object.get("workspaceId").is_some_and(|id| id != &workspace_id)
        || ["goal", "attachmentBatchId", "attachmentIds", "admissionKey"].iter().any(|key| object.contains_key(*key))
    {
        return refuse();
    }
    let workspaces = rows(catalog.get("workspaces"))?;
    let workspace = one(workspaces.iter().filter(|row| row.get("id") == Some(&workspace_id)).collect())?;
    if workspace.get("rootDir") != workspace_root
        || workspaces.iter().filter(|row| row.get("rootDir") == workspace_root).count() != 1
        || conversation.get("modelId") != object.get("modelId")
    {
        return refuse();
    }
    let saved_effort = conversation.get("reasoningEffort").filter(|v| !v.is_null());
    if let Some(effort) = saved_effort {
        let Some(text) = effort.as_str() else { return refuse() };
        if text.is_empty() || text != text.trim() {
            return refuse();
        }
    }
    if object.contains_key("reasoningEffort") && object.get("reasoningEffort") != conversation.get("reasoningEffort") {
        return refuse();
    }
    let models = read(upstream, scope, "/api/codevalanche-desktop/models").await?;
    let model = one(rows(models.get("models"))?.iter().filter(|row| row.get("id") == object.get("modelId")).collect())?;
    if model.get("isStaticPlaceholder") == Some(&Value::Bool(true))
        || model.get("localLaunch").is_some_and(|v| v == "not_admitted")
        || model.get("selectable") == Some(&Value::Bool(false))
        || model.get("providerStatus").is_some_and(|v| v != "ready")
    {
        return refuse();
    }
    let saved_choice = model.get("modelChoice").cloned().unwrap_or(Value::Null);
    let Some(Some(choice)) = policy.model_choice(&saved_choice) else { return refuse() };
    let Some(harness) = choice.get("harnessId").and_then(Value::as_str).filter(|h| !h.is_empty()) else { return refuse() };
    if !same_choice(&choice, &saved_choice) {
        return refuse();
    }
    let Some(split) = model_id.find(':').filter(|&at| at >= 1) else { return refuse() };
    let prefix = &model_id[..split];
    let driver = choice.get("driverId").and_then(Value::as_str).unwrap_or_default();
    if choice.get("modelId").and_then(Value::as_str) != Some(&model_id[split + 1..]) || !(prefix == driver || (prefix == "claude" && driver == "anthropic-cli")) {
        return refuse();
    }
    let permission_mode = conversation.get("permissionMode");
    if !safe_mode(harness).is_some_and(|mode| permission_mode.and_then(Value::as_str) == Some(mode)) {
        return refuse();
    }
    if let Some(browser) = object.get("modelChoice") {
        let Some(Some(browser_choice)) = policy.model_choice(browser) else { return refuse() };
        if !same_choice(&browser_choice, &choice) || !same_choice(&browser_choice, browser) {
            return refuse();
        }
    }
    let available: Vec<&Value> = rows(model.get("harnessAvailability"))?.iter().filter(|row| row["executable"] == Value::Bool(true)).collect();
    if one(available)?.get("harnessId").and_then(Value::as_str) != Some(harness) {
        return refuse();
    }
    let connections = rows(models.get("connections"))?;
    connection(connections, &choice["driverId"], &choice["connectionId"])?;
    if let Some(harness_connection) = choice.get("harnessConnectionId") {
        connection(connections, &Value::from(harness_driver(harness).unwrap_or_default()), harness_connection)?;
    }
    if let Some(catalogs) = models.get("providerCatalogs") {
        let matching: Vec<&Value> = rows(Some(catalogs))?.iter().filter(|row| row.get("providerId").and_then(Value::as_str) == Some(driver)).collect();
        if matching.len() > 1 || matching.iter().any(|row| row["state"] != "fresh") {
            return refuse();
        }
    }
    if driver == "codex" && models.get("codexModelDiscovery").is_some_and(|d| d["state"] != "live") {
        return refuse();
    }
    // The PC's saved choice and effort replace whatever the browser sent.
    let mut allowed = validated.as_object().cloned().unwrap_or_default();
    allowed.insert("workspaceId".into(), workspace_id);
    allowed.remove("modelChoice");
    allowed.remove("reasoningEffort");
    allowed.insert("modelChoice".into(), choice.clone());
    allowed.insert("nativePermission".into(), serde_json::json!({ "contractId": harness, "value": permission_mode }));
    if let Some(effort) = saved_effort {
        allowed.insert("reasoningEffort".into(), effort.clone());
    }
    let Some(rebuilt) = policy.run_start_body(&Value::Object(allowed)) else { return refuse() };
    if rebuilt.get("reasoningEffort") != saved_effort {
        return refuse();
    }
    Ok(rebuilt)
}

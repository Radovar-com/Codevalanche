//! The queued run's in-process transport: the exact start, input and run
//! requests the retained protocol client makes for a queued row
//! (`startCodevalancheAgentProtocolRun`, `requestCodevalancheAgentExternalRun`,
//! `runCodevalancheAgentNextActions`) over the routes Studio itself uses
//! (`createCodevalancheDesktopQueueRouteTransport`), with the engine metadata
//! the start attaches (`buildCodevalancheAgentRunEngineMetadata`).
//!
//! The routes are reached through [`QueueRouteDispatch`], which the composition
//! answers with its own ingress under the wakeup's authenticated session; this
//! module names no authority of its own.
use crate::projection::{js_trim, truthy};
use serde_json::{json, Map, Value};
use std::sync::Arc;

/// `resolveCodevalancheProviderDriverAlias`, answered by the harness registry owner.
pub fn driver_alias(value: &str) -> Option<String> {
    codevalanche_ai_connections::harness::driver_alias(value).map(str::to_owned)
}

/// `classifyCodevalancheModelSelection`.
#[derive(Debug, PartialEq, Eq)]
pub enum Selection {
    Qualified { driver_id: String, model_id: String },
    Auto,
    Unqualified,
    UnknownPrefix,
    EmptyModel { driver_id: String },
}
pub fn classify_selection(value: &str) -> Selection {
    let trimmed = js_trim(value);
    if matches!(trimmed.to_lowercase().as_str(), "auto" | "codevalanche-auto") {
        return Selection::Auto;
    }
    let Some((prefix, model)) = trimmed.split_once(':') else { return Selection::Unqualified };
    let Some(driver_id) = driver_alias(prefix) else { return Selection::UnknownPrefix };
    if model.is_empty() {
        return Selection::EmptyModel { driver_id };
    }
    Selection::Qualified { driver_id, model_id: model.to_owned() }
}
/// JS `/[\s\p{Cc}]/u`.
fn space_or_control(c: char) -> bool {
    c.is_whitespace() || c.is_control() || c == '\u{feff}'
}
/// `assertClaudeCliSelectedModelId`: `false` where Node throws
/// `ClaudeCliModelIdValidationError`.
pub fn claude_cli_model_id_valid(value: Option<&str>) -> bool {
    let Some(value) = value else { return true };
    let claude = match classify_selection(value) {
        Selection::Qualified { driver_id, .. } | Selection::EmptyModel { driver_id } => driver_id == "anthropic-cli",
        _ => false,
    };
    if !claude {
        return true;
    }
    let model = match classify_selection(value) {
        Selection::Qualified { model_id, .. } => model_id,
        _ => value.to_owned(),
    };
    !(model.starts_with('-') || value.chars().any(space_or_control))
}

/// `buildCodevalancheAgentRunEngineMetadata`; `Err` where Node throws.
pub fn engine_metadata(selected_model_id: Option<&str>, reasoning_effort: &Value, source: &str, model_choice: &Value) -> Result<Option<Value>, ()> {
    if !claude_cli_model_id_valid(selected_model_id) {
        return Err(());
    }
    let selected = selected_model_id.map(js_trim).filter(|s| !s.is_empty());
    // "Automatic" names the account's agent and no model.
    let automatic = if selected.is_none() && model_choice["kind"] == "agent_default" { model_choice["driverId"].as_str() } else { None };
    let selection = selected.map(classify_selection);
    let provider = match (&selection, automatic) {
        (None, None) => return Ok(None),
        (None, Some(driver_id)) => driver_id.to_owned(),
        (Some(Selection::Auto), _) => "auto".to_owned(),
        (Some(Selection::Qualified { driver_id, .. }), _) => driver_id.clone(),
        _ => "unknown".to_owned(),
    };
    let kind = if selection == Some(Selection::Auto) {
        "auto"
    } else if ["creator-local", "lmstudio", "openai-compatible-local"].contains(&provider.as_str()) {
        "local"
    } else if ["anthropic", "anthropic-cli", "codex", "gemini", "openai"].contains(&provider.as_str()) {
        "remote"
    } else {
        "unknown"
    };
    let (cost, privacy) = match kind {
        "auto" => ("routed", "routed"),
        "local" => ("local_runtime", "local_private"),
        "remote" => ("provider_billing", "remote_api"),
        _ => ("unknown", "unknown"),
    };
    let mut out = Map::new();
    if let Some(selected) = selected {
        out.insert("selectedModelId".into(), json!(selected));
    }
    out.insert("source".into(), json!(if source.is_empty() { "unknown" } else { source }));
    if truthy(reasoning_effort) {
        out.insert("reasoningEffort".into(), reasoning_effort.clone());
    }
    out.insert("providerId".into(), json!(provider));
    out.insert("engineKind".into(), json!(kind));
    out.insert("costPosture".into(), json!(cost));
    out.insert("privacyPosture".into(), json!(privacy));
    if truthy(model_choice) {
        out.insert("modelChoice".into(), model_choice.clone());
    }
    Ok(Some(Value::Object(out)))
}

/// A field as JS reads it: absent is `undefined`, JSON null is `null`.
fn field<'a>(input: &'a Value, key: &str) -> Option<&'a Value> {
    input.get(key)
}
/// `a ?? b` over present/null.
fn or<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    a.filter(|v| !v.is_null()).or(b)
}
fn put(out: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(value) = value {
        out.insert(key.into(), value.clone());
    }
}
fn str_of(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str)
}

/// The `POST /agent/runs` body for a queued row's run input (as
/// `executeCodevalancheDesktopQueuedPrompt` builds it); `None` where the
/// client throws before sending.
pub fn start_body(input: &Value, request_id: &str) -> Option<Value> {
    let selected = str_of(field(input, "selectedModelId"));
    if !claude_cli_model_id_valid(selected) {
        return None;
    }
    let engine = engine_metadata(selected, input.get("reasoningEffort").unwrap_or(&Value::Null), "manual", input.get("modelChoice").unwrap_or(&Value::Null)).ok()?;
    let mut body = Map::new();
    body.insert("id".into(), json!(request_id));
    if let Some(key) = str_of(field(input, "admissionKey")).map(js_trim).filter(|s| !s.is_empty()) {
        body.insert("admissionKey".into(), json!(key));
    }
    put(&mut body, "incidentId", input.get("incidentId"));
    let accepted = match field(input, "displayPrompt") {
        Some(v) if !v.is_null() => v.clone(),
        _ => input["prompt"].clone(),
    };
    body.insert("acceptedPrompt".into(), accepted);
    if let Some(goal) = field(input, "goal").filter(|g| truthy(g)) {
        body.insert("goal".into(), goal.clone());
    }
    let mut workspace = Map::new();
    // The project is the key; no placeholder (ui-1141).
    let id = str_of(field(input, "workspaceId")).map(js_trim).filter(|s| !s.is_empty());
    workspace.insert("id".into(), json!(id));
    workspace.insert("rootRef".into(), json!(format!("local:{}", input["workspaceRoot"].as_str().unwrap_or(""))));
    let conversation = field(input, "conversationId").filter(|c| truthy(c)).cloned().unwrap_or(Value::Null);
    workspace.insert("conversationId".into(), conversation);
    if let Some(claim) = field(input, "queueClaim").filter(|c| truthy(c)) {
        workspace.insert("queueClaim".into(), claim.clone());
        let mut request = Map::new();
        if input["queuePayloadVersion"] == 2 {
            request.insert("queuePayloadVersion".into(), json!(2));
            request.insert("nativePermission".into(), or(field(input, "nativePermission"), None).cloned().unwrap_or(Value::Null));
        }
        request.insert("prompt".into(), input["prompt"].clone());
        request.insert("displayPrompt".into(), or(field(input, "displayPrompt"), field(input, "prompt")).cloned().unwrap_or(Value::Null));
        put(&mut request, "submittedAt", field(input, "promptCreatedAt"));
        put(&mut request, "modelId", field(input, "selectedModelId"));
        put(&mut request, "modelChoice", field(input, "modelChoice"));
        put(&mut request, "reasoningEffort", field(input, "reasoningEffort"));
        put(&mut request, "nativeParameter", or(field(input, "nativeParameter"), None));
        put(&mut request, "executionContext", field(input, "executionContext"));
        request.insert("mode".into(), or(field(input, "mode"), None).cloned().unwrap_or(json!("chat")));
        put(&mut request, "attachmentBatchId", or(field(input, "attachmentBatchId"), None));
        request.insert("attachmentIds".into(), or(field(input, "attachmentIds"), None).cloned().unwrap_or(json!([])));
        put(&mut request, "workspaceRevision", or(field(input, "promptWorkspaceRevision"), None));
        workspace.insert("queueRequest".into(), Value::Object(request));
    }
    body.insert("workspace".into(), Value::Object(workspace));
    if let Some(engine) = engine {
        body.insert("engine".into(), engine);
    }
    Some(Value::Object(body))
}

/// The `POST /agent/runs/{runId}/input` body (`requestCodevalancheAgentExternalRun`).
pub fn input_body(input: &Value, run_id: &str, request_id: &str) -> Option<Value> {
    let selected = str_of(field(input, "selectedModelId"));
    if !claude_cli_model_id_valid(selected) {
        return None;
    }
    let mut tool = Map::new();
    tool.insert("workspaceRoot".into(), input["workspaceRoot"].clone());
    if selected.is_some() || input["modelChoice"]["kind"] != "agent_default" {
        tool.insert("selectedModelId".into(), json!(selected.map(js_trim).unwrap_or("")));
    }
    for key in ["modelChoice", "reasoningEffort", "mode"] {
        if let Some(v) = field(input, key).filter(|v| truthy(v)) {
            tool.insert(key.into(), v.clone());
        }
    }
    let permission = field(input, "nativePermission");
    if input["queuePayloadVersion"] == 2 {
        tool.insert("nativePermission".into(), or(permission, None).cloned().unwrap_or(Value::Null));
    } else if let Some(p) = permission.filter(|p| truthy(p)) {
        tool.insert("nativePermission".into(), p.clone());
    }
    for key in ["nativeParameter", "executionContext"] {
        if let Some(v) = field(input, key).filter(|v| truthy(v)) {
            tool.insert(key.into(), v.clone());
        }
    }
    tool.insert("prompt".into(), input["prompt"].clone());
    if let Some(display) = field(input, "displayPrompt").filter(|v| v.is_string()) {
        tool.insert("displayPrompt".into(), display.clone());
    }
    if let Some(created) = field(input, "promptCreatedAt").filter(|v| v.as_str().is_some_and(|s| !js_trim(s).is_empty())) {
        tool.insert("submittedAt".into(), created.clone());
    }
    if let Some(batch) = str_of(field(input, "attachmentBatchId")).map(js_trim).filter(|s| !s.is_empty()) {
        tool.insert("attachmentBatchId".into(), json!(batch));
    }
    let ids: Vec<Value> = field(input, "attachmentIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|id| id.as_str().map(js_trim).filter(|s| !s.is_empty()).map(|s| json!(s)))
        .collect();
    if !ids.is_empty() {
        tool.insert("attachmentIds".into(), json!(ids));
    }
    Some(json!({
        "id": request_id,
        "capabilityId": "external_agent.run",
        "providerId": "external-agent",
        "toolCallId": format!("external_{run_id}"),
        "toolInput": Value::Object(tool),
    }))
}

/// The routes the transport may reach, answered in process by the
/// composition under the wakeup's session; `None` is a transport failure.
pub trait QueueRouteDispatch: Send + Sync {
    fn post(&self, ctx: &codevalanche_projects::ProjectsContext, path: &str, body: &Value) -> Option<Value>;
}

pub const RUNS_PATH: &str = "/api/codevalanche-desktop/agent/runs";
/// `/^\/api\/codevalanche-desktop\/agent\/runs\/([A-Za-z0-9_-]+)\/(input|run)$/`.
fn run_path(run_id: &str, tail: &str) -> Option<String> {
    (!run_id.is_empty() && run_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')).then(|| format!("{RUNS_PATH}/{run_id}/{tail}"))
}

pub struct RouteTransport {
    pub routes: Arc<dyn QueueRouteDispatch>,
    /// `createCodevalancheAgentProtocolRequestId(prefix)`.
    pub request_id: Arc<dyn Fn(&str) -> String + Send + Sync>,
}
impl RouteTransport {
    pub fn new(routes: Arc<dyn QueueRouteDispatch>) -> Self {
        Self { routes, request_id: Arc::new(|prefix| format!("{prefix}_{}", super::ledger::uuid())) }
    }
    /// The start route's whole answer; `None` where the client throws.
    pub fn start_answer(&self, ctx: &codevalanche_projects::ProjectsContext, input: &Value) -> Option<Value> {
        let body = start_body(input, &(self.request_id)("req_start"))?;
        self.routes.post(ctx, RUNS_PATH, &body)
    }
    /// The run id the admission answered.
    pub fn start(&self, ctx: &codevalanche_projects::ProjectsContext, input: &Value) -> Option<String> {
        let answer = self.start_answer(ctx, input)?;
        if !truthy(&answer["ok"]) || !truthy(&answer["runId"]) {
            return None;
        }
        answer["runId"].as_str().map(str::to_owned)
    }
    /// The input route's whole answer; `None` where the client throws.
    pub fn input_answer(&self, ctx: &codevalanche_projects::ProjectsContext, run_id: &str, input: &Value) -> Option<Value> {
        let body = input_body(input, run_id, &(self.request_id)("req_tool"))?;
        let path = run_path(run_id, "input")?;
        self.routes.post(ctx, &path, &body)
    }
    pub fn input(&self, ctx: &codevalanche_projects::ProjectsContext, run_id: &str, input: &Value) -> bool {
        self.input_answer(ctx, run_id, input).is_some_and(|answer| truthy(&answer["ok"]))
    }
    /// The run is asked for and not awaited (`void runCodevalancheAgentNextActions`):
    /// `settled` turns true when `/run` comes back, however it does.
    pub fn run_detached(&self, ctx: &codevalanche_projects::ProjectsContext, run_id: &str, settled: Arc<std::sync::atomic::AtomicBool>) {
        let Some(path) = run_path(run_id, "run") else {
            settled.store(true, std::sync::atomic::Ordering::SeqCst);
            return;
        };
        let routes = self.routes.clone();
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            let _ = routes.post(&ctx, &path, &json!({}));
            settled.store(true, std::sync::atomic::Ordering::SeqCst);
        });
    }
    /// The run is asked for, then `requested` is told, then this waits for
    /// the turn (`/run` returns when it does).
    pub fn run(&self, ctx: &codevalanche_projects::ProjectsContext, run_id: &str, requested: &dyn Fn()) -> bool {
        let Some(path) = run_path(run_id, "run") else { return false };
        let routes = self.routes.clone();
        let ctx = ctx.clone();
        let advancing = std::thread::spawn(move || routes.post(&ctx, &path, &json!({})));
        requested();
        advancing.join().ok().flatten().is_some_and(|answer| truthy(&answer["ok"]))
    }
}

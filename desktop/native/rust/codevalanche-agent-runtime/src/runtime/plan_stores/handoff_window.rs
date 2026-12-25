//! The window parts of FN-3's handoff history (`_conversationHandoff.ts`): the
//! window each accepted run of this conversation observed for its native
//! session (`readAcceptedHistory`'s per-run block), and the destination
//! model's window the plan budgets against (`resolveHandoffWindow`, over
//! `resolveCodevalancheModelWindow` and the learned-model-window store).
//!
//! Pure over the replayed run state; the only read is the learned store, whose
//! path the caller passes. A local engine's or LM Studio's loaded window is the
//! caller's (`native_tokens`), never read here.
use crate::runtime::native_plans_context::session_key;
use crate::workspace::queue_transport::{classify_selection, Selection};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// JS `Number.isSafeInteger(value) && value >= 0`.
fn safe_count(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return (n as f64 <= MAX_SAFE_INTEGER).then_some(n);
    }
    let f = value.as_f64()?;
    (f.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER).contains(&f)).then_some(f as u64)
}
/// `positive` in `codevalancheModelWindowResolver.ts`.
fn positive(value: &Value) -> Option<u64> {
    safe_count(value).filter(|n| *n > 0)
}

/// The qualified id (`driver:model`, driver alias-resolved), when the id names one model.
fn qualified(value: &str) -> Option<(String, String)> {
    match classify_selection(value) {
        Selection::Qualified { driver_id, model_id } => Some((driver_id, model_id)),
        _ => None,
    }
}

/// `isSameCodevalancheModelSelection`: `claude:<m>` and `anthropic-cli:<m>` are one model.
pub fn is_same_model_selection(left: &str, right: &str) -> bool {
    matches!((qualified(left), qualified(right)), (Some(a), Some(b)) if a == b)
}

// ---------------------------------------------------------------------------
// A) One run's observed window
// ---------------------------------------------------------------------------

/// One normalized `codevalanche.agent.context_occupancy.v1` report, only the
/// fields the handoff reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OccupancyReport {
    pub connection_id: String,
    pub active_context_tokens: u64,
    pub effective_window_tokens: Option<u64>,
}

/// `normalizeCodevalancheAgentContextOccupancyReport`, identity checks only
/// (the redacted model id and threshold fields are not read by the handoff).
fn normalize_occupancy(value: &Value, selected_model_id: &str) -> Option<OccupancyReport> {
    let report = value.as_object()?;
    let selected = crate::projection::js_trim(selected_model_id);
    let (driver, _) = qualified(selected)?;
    let format = report.get("format").and_then(Value::as_str);
    let model = report.get("selectedModelId").and_then(Value::as_str)?;
    let connection = report.get("connectionId").and_then(Value::as_str)?;
    let window = report.get("effectiveWindowTokens");
    let window = match window {
        Some(Value::Null) => None,
        Some(w) => Some(positive(w)?),
        None => return None,
    };
    let opaque = connection.len() == 32 && connection.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    let model_len = model.encode_utf16().count();
    if !matches!(format, Some("codevalanche.agent.context_occupancy.v1" | "creator.agent.context_occupancy.v1"))
        || report.get("source").and_then(Value::as_str) != Some("provider_reported")
        || report.get("precision").and_then(Value::as_str) != Some("exact")
        || report.get("driverId").and_then(Value::as_str) != Some(driver.as_str())
        || model_len == 0
        || model_len > 256
        || model != selected
        || !opaque
    {
        return None;
    }
    let active = safe_count(report.get("activeContextTokens")?)?;
    Some(OccupancyReport { connection_id: connection.to_owned(), active_context_tokens: active, effective_window_tokens: window })
}

/// `findLatestCodevalancheAgentContextOccupancyReport`: the latest resolved
/// tool call (any capability) whose output carries a valid report for the model.
pub fn find_latest_occupancy_report(tool_calls: &Value, selected_model_id: &str) -> Option<OccupancyReport> {
    tool_calls.as_array()?.iter().rev().find_map(|call| {
        if call["status"] != "resolved" {
            return None;
        }
        normalize_occupancy(call["output"].as_object()?.get("contextOccupancy")?, selected_model_id)
    })
}

/// The drivers whose window the harness knows natively (`NATIVE_CLOUD_ROUTES`).
fn native_cloud_drivers(harness_id: &str) -> Option<&'static [&'static str]> {
    match harness_id {
        "claude-code" => Some(&["anthropic", "anthropic-cli"]),
        "codex" => Some(&["codex", "openai"]),
        _ => None,
    }
}

/// `isCodevalancheNativeCloudModelWindowRoute`.
pub fn is_native_cloud_model_window_route(harness_id: &str, driver_id: &str) -> bool {
    let Some(drivers) = native_cloud_drivers(harness_id) else { return false };
    qualified(&format!("{driver_id}:model")).is_some_and(|(driver, _)| drivers.contains(&driver.as_str()))
}

/// `resolveCodevalancheApiKeyHarnessGateway(driverId)?.harnessId` (`CODEVALANCHE_API_KEY_HARNESS_GATEWAYS`).
pub fn api_key_gateway_harness(driver_id: &str) -> Option<&'static str> {
    match driver_id {
        "deepseek" | "zai" | "moonshot" => Some("claude-code"),
        "grok" | "meta" => Some("codex"),
        _ => None,
    }
}

/// `modelWindowIsNative`: whether this destination's observations are the model's own window.
pub fn observes_model(destination: &Value) -> bool {
    is_native_cloud_model_window_route(destination["harnessId"].as_str().unwrap_or(""), destination["driverId"].as_str().unwrap_or(""))
}

/// `windowLabel`: on a vendor gateway every reported window is the harness's own default.
pub fn window_label(destination: &Value) -> Option<&'static str> {
    let driver = destination["driverId"].as_str()?;
    (api_key_gateway_harness(driver).is_some() && api_key_gateway_harness(driver) == destination["harnessId"].as_str())
        .then_some("harness_default")
}

/// The Codex telemetry fallback: the latest exact `thread_token_usage_last`
/// reading of the run's own thread (hashed to `session_key`) for the model.
fn codex_telemetry_window(tool_calls: &Value, previous_model: &str, connection_id: Option<&Value>, session: &str) -> Option<(u64, Option<u64>)> {
    tool_calls.as_array()?.iter().rev().find_map(|call| {
        let codex = call["output"].as_object()?.get("codex")?.as_object()?;
        let window = codex.get("contextWindow")?.as_object()?;
        let thread = window.get("threadId")?.as_str()?;
        let capacity = match window.get("modelContextWindowTokens")? {
            Value::Null => None,
            capacity => Some(positive(capacity)?),
        };
        let ok = codex.get("format").and_then(Value::as_str) == Some("codevalanche.codex_cli.run_telemetry.v1")
            && window.get("status").and_then(Value::as_str) == Some("exact")
            && window.get("source").and_then(Value::as_str) == Some("thread_token_usage_last")
            && window.get("selectedModelId").and_then(Value::as_str) == Some(previous_model)
            && window.get("connectionId") == connection_id
            && codex.get("threadId").and_then(Value::as_str) == Some(thread)
            && session_key(thread) == session;
        if !ok {
            return None;
        }
        Some((safe_count(window.get("activeContextTokens")?)?, capacity))
    })
}

/// `readAcceptedHistory`'s per-run window block, for a run that passed its
/// outer gate (`actorMatches && nativeAccepted && nativeSessionKey`). `state` is
/// the replayed run (`kernel::replay`), `choice` its `engine.modelChoice`,
/// `destination` `{harnessId, connectionId, driverId}`, `selected_model_id` the
/// destination's `${driverId}:${modelId}`, `session_key` the run's native
/// session key and `at` `state.finishedAt || <last event ts>`.
///
/// The caller has checked that the choice is the destination's; `label` is
/// [`window_label`]`(destination)`. Returns the `nativeWindows[]` entry and the
/// window to [`observe`] for the model (`Some` only on a native cloud route,
/// for the same model, when the run reported one). `None` when the run
/// reported no usable window.
pub fn run_window(state: &Value, choice: &Value, destination: &Value, selected_model_id: &str, session_key: &str, at: &str, label: Option<&'static str>) -> Option<(Value, Option<u64>)> {
    let previous_model = match state["engine"]["selectedModelId"].as_str() {
        Some(model) => model.to_owned(),
        None => format!("{}:{}", js_string(choice.get("driverId")), js_string(choice.get("modelId"))),
    };
    let same_model = is_same_model_selection(&previous_model, selected_model_id);
    let tool_calls = &state["toolCalls"];
    let connection = destination.get("connectionId");
    let (active, window) = match find_latest_occupancy_report(tool_calls, &previous_model) {
        Some(report) if connection.and_then(Value::as_str) == Some(report.connection_id.as_str()) => (report.active_context_tokens, report.effective_window_tokens),
        _ if choice["harnessId"] == "codex" => codex_telemetry_window(tool_calls, &previous_model, connection, session_key)?,
        _ => return None,
    };
    let window = if same_model { window } else { None };
    let mut entry = json!({"nativeSessionId": session_key, "observedAt": at, "activeContextTokens": active, "windowTokens": window});
    if let Some(label) = label {
        entry["windowSource"] = json!(label);
    }
    let observed = window.filter(|w| *w > 0 && observes_model(destination));
    Some((entry, observed))
}

/// `observe`: the latest (`at >=`) observed window across runs wins.
pub fn observe(slot: &mut Option<(String, u64)>, at: &str, window_tokens: Option<u64>) {
    if let Some(tokens) = window_tokens.filter(|t| *t > 0) {
        if slot.as_ref().is_none_or(|(seen, _)| at >= seen.as_str()) {
            *slot = Some((at.to_owned(), tokens));
        }
    }
}

/// JS template-literal spelling of a choice field (`undefined` when absent).
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

// ---------------------------------------------------------------------------
// B) The destination model's window
// ---------------------------------------------------------------------------

/// Where the window came from (`CodevalancheModelWindowSource`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowSource {
    Native,
    Learned,
    HarnessDefault,
    Catalog,
    Estimate,
}

/// `resolveHandoffWindow`'s answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffWindow {
    pub window_tokens: Option<u64>,
    pub estimated: bool,
    pub harness_default: bool,
}

impl HandoffWindow {
    /// The plan fields `bindCodevalancheConversationHandoffPlan` receives:
    /// `windowTokens`, `estimatedWindow` and, on a harness default,
    /// `windowSource: "harness_default"`.
    pub fn plan_fields(&self) -> Map<String, Value> {
        let mut fields = Map::new();
        fields.insert("windowTokens".into(), json!(self.window_tokens));
        fields.insert("estimatedWindow".into(), json!(self.estimated));
        if self.harness_default {
            fields.insert("windowSource".into(), json!("harness_default"));
        }
        fields
    }
}

/// Codex 0.179.0's bundled catalog (`codexCliLocalEngineFallbackMetadata.generated.json`
/// `nativeCatalog`): slug, `context_window`, `effective_context_window_percent`.
const CODEX_NATIVE_CATALOG: &[(&str, u64, Option<u64>)] = &[
    ("gpt-6.3-astra", 272_000, None),
    ("gpt-6.2-sol", 500_000, None),
    ("gpt-6.2-astra", 272_000, None),
    ("gpt-6-astra", 272_000, None),
    ("gpt-6.1-sol", 500_000, None),
    ("gpt-6.1-terra", 500_000, None),
    ("gpt-6-sol", 272_000, None),
    ("gpt-6-luna", 272_000, None),
    ("gpt-5.6-sol", 272_000, None),
    ("gpt-5.6-terra", 272_000, None),
    ("gpt-5.6-luna", 272_000, None),
    ("gpt-daybreak-blue-latest", 272_000, None),
    ("gpt-daybreak-red-latest", 372_000, None),
    ("gpt-5.5", 272_000, None),
    ("codex-auto-review", 272_000, None),
];
const CODEX_DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT: u64 = 95;
/// `CODEVALANCHE_CODEX_DEFAULT_WINDOW_TOKENS`: the fallback model, 272 000 x 95%.
pub const CODEX_DEFAULT_WINDOW_TOKENS: u64 = 272_000 * 95 / 100;
/// `CODEVALANCHE_CLAUDE_CODE_DEFAULT_WINDOW_TOKENS`.
pub const CLAUDE_CODE_DEFAULT_WINDOW_TOKENS: u64 = 200_000;

/// `CODEVALANCHE_MODEL_CAPABILITY_MANIFEST`: model id and window only.
const CAPABILITY_MANIFEST_WINDOWS: &[(&str, u64)] = &[
    ("gemini:gemini-2.5-flash-lite", 1_000_000),
    ("gemini:gemini-2.5-flash", 1_000_000),
    ("gemini:gemini-3.5-flash", 1_000_000),
    ("gemini:gemini-3.1-pro", 1_000_000),
    ("openai:gpt-4o-mini", 128_000),
    ("openai:gpt-5-mini", 400_000),
    ("openai:gpt-5.4", 400_000),
    ("openai:gpt-5.5", 400_000),
    ("claude:claude-fable-5-2", 200_000),
    ("claude:claude-fable-5-1", 200_000),
    ("claude:claude-opus-5-6", 1_000_000),
    ("claude:claude-opus-5-5", 1_000_000),
    ("claude:claude-sonnet-5-6", 1_000_000),
    ("claude:claude-sonnet-5-5", 1_000_000),
    ("claude:claude-haiku-5-5", 1_000_000),
    ("claude:claude-opus-5", 200_000),
    ("claude:claude-opus-4-8", 200_000),
    ("claude:claude-opus-4-7", 200_000),
    ("claude:claude-fable-5", 200_000),
    ("claude:claude-sonnet-5", 1_000_000),
    ("claude:claude-haiku-4-5-20251001", 200_000),
    ("anthropic:claude-3-5-haiku-latest", 200_000),
    ("zai:glm-5.2", 1_000_000),
    ("zai:glm-5-turbo", 200_000),
    ("zai-plan:glm-5.2", 1_000_000),
    ("zai-plan:glm-5-turbo", 200_000),
];

/// `readCodevalancheCodexCatalogModelWindow`.
pub fn codex_catalog_model_window(selected_model_id: &str) -> Option<u64> {
    let (driver, model) = qualified(selected_model_id)?;
    if driver != "codex" && driver != "openai" {
        return None;
    }
    let (_, window, percent) = CODEX_NATIVE_CATALOG.iter().find(|(slug, ..)| *slug == model)?;
    let percent = percent.filter(|p| *p > 0).unwrap_or(CODEX_DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT).min(100);
    Some(window * percent / 100)
}

/// `readCodevalancheClaudeCodeSuffixWindow`: Claude Code's `[1m]` variant.
pub fn claude_code_suffix_window(selected_model_id: &str) -> Option<u64> {
    crate::projection::js_trim(selected_model_id).to_lowercase().ends_with("[1m]").then_some(1_000_000)
}

/// `readCodevalancheGeminiCliTokenLimit` (Gemini CLI 0.63.0 `tokenLimit`).
pub fn gemini_cli_token_limit(selected_model_id: &str) -> Option<u64> {
    let (driver, model) = qualified(selected_model_id)?;
    (driver == "gemini").then(|| match model.as_str() {
        "gemma-4-31b-it" | "gemma-4-26b-a4b-it" => 256_000,
        _ => 1_048_576,
    })
}

/// `readCodevalancheHarnessDefaultModelWindow`: never for a local route.
pub fn harness_default_model_window(selected_model_id: &str, harness_id: &str) -> Option<u64> {
    let (driver, _) = qualified(selected_model_id)?;
    if matches!(driver.as_str(), "creator-local" | "codevalanche-local" | "lmstudio" | "openai-compatible-local") {
        return None;
    }
    match harness_id {
        "claude-code" => Some(CLAUDE_CODE_DEFAULT_WINDOW_TOKENS),
        "codex" => Some(CODEX_DEFAULT_WINDOW_TOKENS),
        _ => None,
    }
}

/// `findCatalogRow` over the remote catalog's rows (`{modelId, contextWindowTokens}`)
/// then the built-in manifest: exact matches first, then the same model on the other Anthropic route.
fn catalog_window(remote: &[Value], selected_model_id: &str) -> Option<u64> {
    let rows: Vec<(&str, &Value)> = remote.iter().filter_map(|r| Some((r["modelId"].as_str()?, &r["contextWindowTokens"]))).collect();
    let manifest: Vec<(&str, Value)> = CAPABILITY_MANIFEST_WINDOWS.iter().map(|(id, w)| (*id, json!(w))).collect();
    let catalogs: [Vec<(&str, &Value)>; 2] = [rows, manifest.iter().map(|(id, w)| (*id, w)).collect()];
    for catalog in &catalogs {
        if let Some((_, window)) = catalog.iter().find(|(id, _)| is_same_model_selection(id, selected_model_id)) {
            return positive(window);
        }
    }
    let (driver, model) = qualified(selected_model_id)?;
    let anthropic = |d: &str| d == "anthropic" || d == "anthropic-cli";
    if !anthropic(&driver) {
        return None;
    }
    for catalog in &catalogs {
        if let Some((_, window)) = catalog.iter().find(|(id, _)| qualified(id).is_some_and(|(d, m)| anthropic(&d) && m == model)) {
            return positive(window);
        }
    }
    None
}

/// `resolveCodevalancheModelWindow` (`codevalancheModelWindowResolver.ts`):
/// native, learned, the harness's own naming, catalog, harness default, estimate.
pub fn resolve_model_window(selected_model_id: &str, harness_id: &str, native: Option<u64>, learned: Option<u64>, remote_catalog: &[Value]) -> (Option<u64>, WindowSource) {
    let selected = crate::projection::js_trim(selected_model_id);
    let pinned = match harness_id {
        "codex" => codex_catalog_model_window(selected),
        "claude-code" => claude_code_suffix_window(selected),
        "gemini-cli" => gemini_cli_token_limit(selected),
        _ => None,
    };
    let positive = |v: Option<u64>| v.filter(|n| *n > 0 && *n as f64 <= MAX_SAFE_INTEGER);
    if let Some(n) = positive(native) {
        return (Some(n), WindowSource::Native);
    }
    if let Some(n) = positive(learned) {
        return (Some(n), WindowSource::Learned);
    }
    if let Some(n) = positive(pinned) {
        return (Some(n), WindowSource::Native);
    }
    if let Some(n) = catalog_window(remote_catalog, selected) {
        return (Some(n), WindowSource::Catalog);
    }
    if let Some(n) = harness_default_model_window(selected, harness_id) {
        return (Some(n), WindowSource::HarnessDefault);
    }
    (None, WindowSource::Estimate)
}

/// `learned-model-windows.json` in the desktop user-data dir.
pub const LEARNED_MODEL_WINDOW_STORE: &str = "learned-model-windows.json";
const LEARNED_MAX_STORE_BYTES: u64 = 64 * 1024;
const LEARNED_MAX_TOKENS: u64 = 100_000_000;

/// `readCodevalancheLearnedModelWindowKey`: `(harnessId, canonical qualified id)`.
fn learned_key(harness_id: &str, selected_model_id: &str) -> Option<String> {
    let drivers = native_cloud_drivers(harness_id)?;
    let (driver, model) = qualified(selected_model_id)?;
    let id = format!("{driver}:{model}");
    (drivers.contains(&driver.as_str()) && id.encode_utf16().count() <= 256).then_some(id)
}

/// `readCodevalancheLearnedModelWindow(...).windowTokens`: the window this
/// harness last reported for this model on a native cloud route, from the store
/// at `store_path` (the user-data dir joined with [`LEARNED_MODEL_WINDOW_STORE`]).
/// Never fails: anything it cannot vouch for reads as `None`.
pub fn read_learned_model_window(store_path: &Path, harness_id: &str, selected_model_id: &str) -> Option<u64> {
    let key = learned_key(harness_id, selected_model_id)?;
    if std::fs::metadata(store_path).ok()?.len() > LEARNED_MAX_STORE_BYTES {
        return None;
    }
    let document: Value = serde_json::from_str(&std::fs::read_to_string(store_path).ok()?).ok()?;
    if document["format"] != "codevalanche.desktop.learned_model_windows.v1" {
        return None;
    }
    let tokens = |v: &Value| positive(v).filter(|n| *n <= LEARNED_MAX_TOKENS);
    document["entries"].as_array()?.iter().find_map(|row| {
        let harness = row["harnessId"].as_str()?;
        let model = row["modelId"].as_str()?;
        let window = tokens(&row["windowTokens"])?;
        let max_output_ok = match row.get("maxOutputTokens") {
            Some(Value::Null) => true,
            Some(v) => tokens(v).is_some(),
            None => false,
        };
        let observed_ok = row["observedAt"].as_str().is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok());
        let entry_key = learned_key(harness, model)?;
        (entry_key == model && max_output_ok && observed_ok && harness == harness_id && entry_key == key).then_some(window)
    })
}

/// What `resolveHandoffWindow` reads besides the plan: the learned store, the
/// installed remote catalog, and a local engine's or LM Studio's loaded window.
#[derive(Default)]
pub struct WindowSources {
    /// `learned-model-windows.json` in the desktop user-data dir; `None` without one.
    pub learned_store: Option<PathBuf>,
    /// The installed remote model catalog's window rows
    /// (`listCodevalancheRemoteModelWindowRows`: `{modelId, contextWindowTokens}`);
    /// empty for the built-in manifest only.
    pub remote_catalog: Vec<Value>,
    /// `(driverId, selectedModelId)` to the loaded window of a Codevalanche-served
    /// local model (`resolveCodevalancheLocalEngineContextWindow(..).effectiveTokens`)
    /// or LM Studio's last `loaded_context_length`; called only for
    /// `creator-local`, `codevalanche-local` and `lmstudio`. `None`: no reading.
    pub local_window: Option<Box<dyn Fn(&str, &str) -> Option<u64> + Send + Sync>>,
}

impl WindowSources {
    /// The learned store under `user_data_dir` (`CODEVALANCHE_DESKTOP_USER_DATA_DIR`,
    /// absolute only), no remote catalog, no local reading.
    pub fn from_user_data_dir(user_data_dir: Option<&Path>) -> Self {
        WindowSources { learned_store: user_data_dir.filter(|d| d.is_absolute()).map(|d| d.join(LEARNED_MODEL_WINDOW_STORE)), ..Default::default() }
    }
}

/// `resolveHandoffWindow`. `observed` is the window this conversation observed
/// for the model (the latest [`observe`]d one).
pub fn resolve(sources: &WindowSources, selected_model_id: &str, destination: &Value, observed: Option<u64>) -> HandoffWindow {
    let harness = destination["harnessId"].as_str().unwrap_or("");
    let driver = destination["driverId"].as_str().unwrap_or("");
    let native = match (&sources.local_window, driver) {
        (Some(read), "creator-local" | "codevalanche-local" | "lmstudio") => read(driver, selected_model_id),
        _ => None,
    };
    let learned = match observed.filter(|n| *n > 0) {
        Some(n) => Some(n),
        None => sources.learned_store.as_deref().and_then(|path| read_learned_model_window(path, harness, selected_model_id)),
    };
    let (window_tokens, source) = resolve_model_window(selected_model_id, harness, native, learned, &sources.remote_catalog);
    HandoffWindow {
        window_tokens,
        estimated: matches!(source, WindowSource::Catalog | WindowSource::Estimate),
        harness_default: source == WindowSource::HarnessDefault,
    }
}

#[cfg(test)]
#[path = "handoff_window_tests.rs"]
mod tests;

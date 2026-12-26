//! Local model routes. Native engine ownership is injected by the admitted shell.
use crate::{storage, Context, HttpRequest, Request, Response};
use codevalanche_engine_control::{catalog::CatalogEntry, orphans, registry};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
#[path = "../../../codevalanche-ai-connections/src/local_ai/availability.rs"]
mod availability;
#[path = "../../../codevalanche-ai-connections/src/local_ai/browse.rs"]
mod browse;
pub mod browse_installs;
#[path = "../../../codevalanche-ai-connections/src/local_ai/desktop_settings.rs"]
mod desktop_settings;
pub(crate) mod engine_architectures;
mod gguf_prefix;
mod browse_parts;
pub mod download;
#[path = "../../../codevalanche-ai-connections/src/local_ai/engine.rs"]
pub mod engine;
mod model_index;
pub mod onboarding;
#[path = "../../../codevalanche-ai-connections/src/local_ai/public_payload.rs"]
mod public_payload;
#[path = "../../../codevalanche-ai-connections/src/local_ai/runtime_packs.rs"]
pub mod runtime_packs;
mod runtime_projection;
// The engine wire contract reads FORMAT directly from this canonical source.
#[path = "../../../codevalanche-ai-connections/src/local_ai/settings.rs"]
pub mod settings;
#[path = "../../../codevalanche-ai-connections/src/local_ai/status.rs"]
mod status;
#[path = "../../../codevalanche-ai-connections/src/local_ai/store_usage.rs"]
mod store_usage;
#[path = "../../../codevalanche-ai-connections/src/local_ai/vision_backfill.rs"]
mod vision_backfill;
fn load_catalog() -> Result<Vec<CatalogEntry>, String> {
    codevalanche_engine_control::catalog::catalog_from_text(None)
}
const ROOT: &str = "/api/codevalanche-desktop/local-ai";
pub const ACTIONS: [&str; 20] = [
    "install_engine",
    "pull",
    "update",
    "remove",
    "reclaim_orphaned_model",
    "import_model",
    "set_default",
    "pause",
    "resume",
    "retry",
    "cancel",
    "refresh_availability",
    "install_browse_model",
    "set_runtime_settings",
    "reveal_model",
    "start_model",
    "stop_model",
    "recover_runtime",
    "restart_engine",
    "refresh_inference_runtime",
];
fn normalize_action(input: &Value) -> Value {
    let action = input["action"]
        .as_str()
        .filter(|a| ACTIONS.contains(a))
        .unwrap_or("unsupported");
    let mut out = json!({"action":action});
    for key in [
        "modelId",
        "directoryName",
        "sourcePath",
        "label",
        "confirmationToken",
    ] {
        if let Some(v) = input[key].as_str() {
            out[key] = json!(v)
        }
    }
    if action == "start_model" && input["replan"] == true {
        out["replan"] = json!(true)
    }
    if let Some(root) = input["storeRoot"]
        .as_str()
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty())
    {
        out["storeRoot"] = json!(root)
    }
    for key in ["artifact", "runtimeSettings"] {
        if input[key].is_object() {
            out[key] = input[key].clone()
        }
    }
    if let Some(role) = input["role"]
        .as_str()
        .filter(|s| ["coder", "architect", "quick", "product"].contains(s))
    {
        out["role"] = json!(role)
    }
    out
}
#[derive(Debug)]
pub struct LocalError {
    pub status: u16,
    pub code: String,
    pub message: String,
}
impl LocalError {
    pub fn new(status: u16, code: &str, message: &str) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
        }
    }
}
impl From<registry::RegistryRefusal> for LocalError {
    fn from(e: registry::RegistryRefusal) -> Self {
        Self::new(e.http_status, e.code, &e.message)
    }
}
/// Every effect behind this port is an in-process native owner, never a Node callback.
/// Runtime state and lifetime must be held by the same owner as agent execution.
pub trait LocalRuntime: Send + Sync {
    fn snapshot(&self, ctx: &Context) -> Result<Value, LocalError>;
    fn execute(
        &self,
        ctx: &Context,
        action: &str,
        model: Option<&CatalogEntry>,
        request: &Value,
    ) -> Result<Value, LocalError>;
    fn jobs(&self, _: &Context) -> Vec<Value> {
        vec![]
    }
    fn download_in_progress(&self, ctx: &Context, reference: &str) -> bool {
        self.jobs(ctx).iter().any(|j| {
            (j["modelId"] == reference || j["modelTag"] == reference)
                && ["queued", "running"].contains(&j["status"].as_str().unwrap_or(""))
        })
    }
    fn directory_in_use(&self, _ctx: &Context, _store_root: &Path, _directory_name: &str) -> bool {
        false
    }
}
/// Consent is checked before reaching any filesystem, process or network mutation.
pub fn consent(v: &Value) -> Result<(), LocalError> {
    let action = v["action"].as_str().unwrap_or("");
    let expected = match action {
        "install_engine" => Some((
            "CONFIRM_INSTALL_CODEVALANCHE_LOCAL_AI_ENGINE",
            "missing_codevalanche_engine_install_confirmation",
            service::ENGINE_SETUP_CONFIRMATION,
        )),
        "pull" | "update" | "resume" | "retry" | "install_browse_model" => Some((
            "CONFIRM_DOWNLOAD_CODEVALANCHE_LOCAL_AI_MODEL",
            "missing_local_ai_model_download_confirmation",
            service::DOWNLOAD_CONFIRMATION,
        )),
        "remove" if v["modelId"] == "codevalanche-engine" => Some((
            "CONFIRM_UNINSTALL_CODEVALANCHE_LOCAL_AI_ENGINE",
            "missing_codevalanche_engine_uninstall_confirmation",
            service::ENGINE_UNINSTALL_CONFIRMATION,
        )),
        "remove" | "reclaim_orphaned_model" => Some((
            "CONFIRM_REMOVE_CODEVALANCHE_LOCAL_AI_MODEL",
            "missing_local_ai_model_remove_confirmation",
            service::REMOVAL_CONFIRMATION,
        )),
        _ => None,
    };
    if let Some((token, code, message)) = expected {
        if v["confirmationToken"] != token {
            return Err(LocalError::new(400, code, message));
        }
    }
    Ok(())
}
pub struct LocalAiService {
    runtime: Arc<dyn LocalRuntime>,
    settings_lock: Mutex<()>,
    availability: availability::Availability,
    pub packs: runtime_packs::RuntimePackService,
}
impl Default for LocalAiService {
    fn default() -> Self {
        Self::new()
    }
}
#[path = "../../../codevalanche-ai-connections/src/local_ai/mod.rs"]
mod service;
/// The port of the app's own engine (`CODEVALANCHE_MANAGED_ENGINE_PORT`, else 11540).
pub fn managed_engine_port(ctx: &Context) -> u16 {
    ctx.env("CODEVALANCHE_MANAGED_ENGINE_PORT").and_then(|s| s.parse::<u16>().ok()).unwrap_or(11540)
}
/// Codevalanche Local lists the models of the app's own engine (and starts it)
/// when no address is saved, or when the saved address IS that engine. Settings
/// saves the engine's own address when a person connects Codevalanche Local
/// (10 Dec 2026: on a fresh install that address then read the engine as a
/// foreign server: nothing started it and no downloaded model was offered).
pub fn discovers_managed_engine(ctx: &Context, saved_address: Option<&str>) -> bool {
    let Some(text) = saved_address.map(crate::trim_ecma).filter(|s| !s.is_empty()) else {
        return true;
    };
    let Ok(url) = url::Url::parse(text) else {
        return false;
    };
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    let loopback = host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
    url.scheme() == "http"
        && loopback
        && url.port() == Some(managed_engine_port(ctx))
        && matches!(url.path(), "" | "/")
        && url.query().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}
pub fn model_store(ctx: &Context) -> Result<PathBuf, LocalError> {
    let override_path = ctx
        .env("CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE")
        .or_else(|| ctx.env("CREATOR_MANAGED_ENGINE_MODEL_STORE"));
    let path = override_path
        .map(PathBuf::from)
        .unwrap_or_else(|| ctx.user_data.join("codevalanche-models"));
    if !path.is_absolute() {
        return Err(LocalError::new(
            409,
            "settings_unavailable",
            service::STORE_UNAVAILABLE,
        ));
    }
    storage::read_bytes(&path.join(".fn2-path-probe"), 1).map_err(|_| {
        LocalError::new(
            409,
            "settings_unavailable",
            service::STORE_REDIRECTED,
        )
    })?;
    for directory in [".locks", "installations", "blobs", ".staging"] {
        guard_store_tree(&path.join(directory), 0)?;
    }
    Ok(path)
}
/// `listCodevalancheManagedLocalEngineModels().map(model => model.tag)`: the
/// installed rows the status and browse projections read (registry records,
/// then store receipts whose artifact is present at its recorded size).
pub fn installed_tags(ctx: &Context) -> Vec<String> {
    status::targets(ctx)
        .iter()
        .filter_map(|row| row["tag"].as_str().map(str::to_owned))
        .collect()
}
pub use status::InstalledModel;
/// The same installed rows for the composer's model list and the models
/// answer's cache key: one owner of "what is installed", so the list can never
/// again offer fewer models than Settings shows as installed.
pub fn installed_models(ctx: &Context) -> Vec<InstalledModel> {
    status::installed_models(ctx)
}
/// `formatCodevalancheLocalModelDisplayName`: `/[-_.\s]gguf(?=$|[-_.\s])/giu`
/// removed, runs of whitespace folded to one space, trimmed, never emptied.
pub fn local_model_display_name(name: &str) -> String {
    let sep = |c: char| c == '-' || c == '_' || c == '.' || c.is_whitespace();
    let chars: Vec<char> = name.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let token = i + 5 <= chars.len()
            && sep(chars[i])
            && chars[i + 1..i + 5].iter().collect::<String>().eq_ignore_ascii_case("gguf")
            && chars.get(i + 5).is_none_or(|c| sep(*c));
        if token {
            i += 5;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    let mut folded = String::new();
    let mut run = String::new();
    for c in out.chars() {
        if c.is_whitespace() {
            run.push(c);
            continue;
        }
        folded.push_str(if run.chars().count() >= 2 { " " } else { &run });
        run.clear();
        folded.push(c);
    }
    folded.push_str(if run.chars().count() >= 2 { " " } else { &run });
    let stripped = folded.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if stripped.is_empty() { name.to_owned() } else { stripped.to_owned() }
}
/// `classifyCodevalancheModelSelection` for the one driver the local model
/// lookups serve: the model id of a `creator-local` selection (the prefix
/// trimmed and lower-cased, `codevalanche-local` its alias), `None` for an
/// empty model, any other driver or an unknown prefix. `Ok(Err(raw))` is an
/// unqualified reference, `None` the Auto sentinels.
fn creator_local_selection(reference: &str) -> Option<Result<&str, &str>> {
    let trimmed = crate::trim_ecma(reference);
    if matches!(trimmed.to_lowercase().as_str(), "auto" | "codevalanche-auto") {
        return None;
    }
    let Some((prefix, model)) = trimmed.split_once(':') else { return Some(Err(trimmed)) };
    (matches!(prefix.trim().to_lowercase().as_str(), "creator-local" | "codevalanche-local") && !model.is_empty()).then_some(Ok(model))
}
/// `findCodevalancheDesktopLocalAiCatalogModel(reference)` over a catalog's
/// (model id, tag) rows: the model id or tag as given, else the qualified id.
fn find_catalog_row<'a, T>(rows: &'a [T], reference: &str, key: impl Fn(&T) -> (&str, &str)) -> Option<&'a T> {
    let trimmed = crate::trim_ecma(reference);
    if trimmed.is_empty() {
        return None;
    }
    rows.iter().find(|row| key(row).0 == trimmed || key(row).1 == trimmed).or_else(|| {
        let Some(Ok(model)) = creator_local_selection(trimmed) else { return None };
        let qualified = format!("creator-local:{model}");
        rows.iter().find(|row| key(row).0 == qualified)
    })
}
/// `findCodevalancheLocalAiInstalledRecordByTag(reference)`: the registry by
/// tag; a qualified id addresses it only through `creator-local`.
fn find_registry_record(ctx: &Context, reference: &str) -> Option<registry::InstallationRecord> {
    let tag = match creator_local_selection(reference)? {
        Ok(model) => model,
        Err(raw) => raw,
    };
    if tag.is_empty() {
        return None;
    }
    let store = model_store(ctx).ok()?;
    registry::registry_list(&store).into_iter().find(|record| record.tag == tag)
}
/// `resolveCodevalancheLocalRuntimeModel(selectedModelId)` for a run: the
/// served tag and the label the person reads, from the compiled catalog
/// (model id, tag, or the qualified `creator-local:` id), then this profile's
/// installation registry by tag, then the Browse (discovery) installs.
pub fn runtime_model(ctx: &Context, selected: &str) -> Option<(String, String)> {
    if crate::trim_ecma(selected).is_empty() {
        return None;
    }
    if let Ok(catalog) = load_catalog() {
        if let Some(model) = find_catalog_row(&catalog, selected, |m| (m.model_id.as_str(), m.tag.as_str())) {
            return Some((model.tag.clone(), model.label.clone()));
        }
    }
    if let Some(record) = find_registry_record(ctx, selected) {
        return Some((record.tag.clone(), local_model_display_name(&record.label)));
    }
    // Third and last (LM Studio parity, 20260829): a catalog or registry claim
    // on a tag always wins. The reference is matched as it was given.
    browse_installs::find(&ctx.user_data, selected).map(|install| (install.tag.clone(), install.label()))
}
/// `resolveCodevalancheLocalEngineContextWindow(selected)?.maxTokens`: the
/// DECLARED window of a Codevalanche-served model (the catalog's, else the
/// installed import's GGUF header window, else the Browse install's), or
/// `None` for anything that is not a `creator-local` selection or whose
/// window nobody published.
pub fn engine_max_window(ctx: &Context, selected: &str) -> Option<u64> {
    let positive = |value: Option<u64>| value.filter(|n| (1..=9_007_199_254_740_991).contains(n));
    let Some(Ok(model_tag)) = creator_local_selection(selected) else { return None };
    let display = status::display_catalog();
    let models: Vec<Value> = display["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|section| section["models"].as_array().into_iter().flatten().cloned())
        .collect();
    fn key(m: &Value) -> (&str, &str) {
        (m["modelId"].as_str().unwrap_or(""), m["tag"].as_str().unwrap_or(""))
    }
    let declared = |reference: &str| find_catalog_row(&models, reference, key).and_then(|m| positive(m["declaredContextWindowTokens"].as_u64()));
    if let Some(window) = declared(selected).or_else(|| declared(model_tag)) {
        return Some(window);
    }
    // `resolveCodevalancheLocalRuntimeModel(modelTag)`: the registry by tag
    // (a tag with a colon only addresses it through a `creator-local:`
    // prefix, so a bare `a:b` does not), then the Browse installs.
    if let Some(record) = find_registry_record(ctx, model_tag) {
        return positive(record.context_window_tokens);
    }
    positive(browse_installs::find(&ctx.user_data, model_tag).and_then(|install| install.context_length))
}
/// `resolveCodevalancheManagedLocalEngineLoadContextSize(tag, null)` for a tag
/// the compiled catalog does not hold: the installed registry record's window,
/// then the Browse install's, else the 8,192 default; `None` when neither
/// knows the tag (Node throws "Unknown Codevalanche local model.").
pub fn installed_context_ceiling(store_root: &Path, user_data_root: &Path, tag: &str) -> Option<u64> {
    if let Some(record) = registry::registry_list(store_root).into_iter().find(|record| record.tag == tag) {
        return Some(record.context_window_tokens.unwrap_or(8192));
    }
    browse_installs::find(user_data_root, tag).map(|install| install.context_length.unwrap_or(8192))
}
/// A model as the run's Start sees it (`resolveCodevalancheLocalRuntimeModel`
/// projected to what the lifecycle checks read).
#[derive(Debug, Clone, PartialEq)]
pub struct LifecycleModel {
    pub tag: String,
    pub model_id: String,
    pub label: String,
    /// `model.gguf?.sizeBytes ?? null`.
    pub size_bytes: Option<u64>,
    /// `buildCodevalancheDesktopLocalAiCompatibility(tag, null).blockedReason`
    /// when its verdict is `blocked` (catalog models only).
    pub blocked_reason: Option<String>,
    /// COR-W: the model's download has not finished, as `(code, sentence)`.
    /// A Start refuses with it instead of asking the engine to load a file
    /// that is not there yet ("The local model's engine could not start").
    pub download_incomplete: Option<(String, String)>,
}
/// COR-W: the refusal code for a model whose download has not finished.
pub const DOWNLOAD_INCOMPLETE: &str = "local_model_download_incomplete";
/// COR-W: the sentence for it, byte for byte the Studio's
/// `studio.runStatus.failureLocalModelDownloadingNamed`.
pub fn download_incomplete_sentence(label: &str, percent: u64) -> String {
    format!("{label} is still downloading ({percent}%). Wait for the download to finish under Local Models, or choose another model.")
}
/// COR-W: `Some((code, sentence))` when the model `id` (its store folder) is
/// not installed complete but its download has begun: the bytes staged so far
/// against `total_bytes`. `registered` says a Browse install was recorded,
/// which means a download was started even if nothing is staged yet.
fn download_incomplete(ctx: &Context, id: &str, tag: &str, label: &str, total_bytes: u64, registered: bool) -> Option<(String, String)> {
    if status::receipt_models(ctx).iter().any(|m| m.tag == tag) {
        return None;
    }
    let store = model_store(ctx).ok()?;
    // `transfer::staging_partial_path`'s folder: `<store>/.staging/<id>/`.
    let staged: u64 = std::fs::read_dir(store.join(".staging").join(id))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()) && !e.file_name().to_string_lossy().contains(".rejected-"))
        .filter_map(|e| e.metadata().ok().map(|m| m.len()))
        .sum();
    if staged == 0 && !registered {
        return None;
    }
    let percent = if total_bytes == 0 { 0 } else { (u128::from(staged) * 100 / u128::from(total_bytes)).min(99) as u64 };
    Some((DOWNLOAD_INCOMPLETE.to_owned(), download_incomplete_sentence(label, percent)))
}
/// `resolveCodevalancheLocalRuntimeModel(reference)`: the catalog (model id,
/// tag or a `creator-local:` qualified id), then the installed registry by
/// tag, then the Browse installs.
pub fn lifecycle_model(ctx: &Context, reference: &str) -> Option<LifecycleModel> {
    if crate::trim_ecma(reference).is_empty() {
        return None;
    }
    if let Ok(catalog) = load_catalog() {
        if let Some(model) = find_catalog_row(&catalog, reference, |m| (m.model_id.as_str(), m.tag.as_str())) {
            let compatibility = status::compatibility(&model.tag, &Value::Null, &Value::Null, &json!({}));
            return Some(LifecycleModel {
                tag: model.tag.clone(),
                model_id: model.model_id.clone(),
                label: model.label.clone(),
                size_bytes: Some(model.total_size_bytes()),
                blocked_reason: (compatibility["verdict"] == "blocked")
                    .then(|| compatibility["blockedReason"].as_str().map(str::to_owned))
                    .flatten(),
                download_incomplete: download_incomplete(ctx, &model.id, &model.tag, &model.label, model.total_size_bytes(), false),
            });
        }
    }
    if let Some(record) = find_registry_record(ctx, reference) {
        return Some(LifecycleModel {
            tag: record.tag.clone(),
            model_id: record.model_id.clone(),
            label: local_model_display_name(&record.label),
            size_bytes: Some(record.size_bytes),
            blocked_reason: None,
            download_incomplete: None,
        });
    }
    if let Some(install) = browse_installs::find(&ctx.user_data, reference) {
        let label = install.label();
        return Some(LifecycleModel {
            download_incomplete: download_incomplete(ctx, &install.id, &install.tag, &label, install.size_bytes, true),
            label,
            size_bytes: Some(install.size_bytes),
            blocked_reason: None,
            tag: install.tag,
            model_id: install.model_id,
        });
    }
    // 1.1.70 Astra #4: a store receipt the list shows as installed starts too,
    // even when the Browse index lost its entry.
    status::receipt_models(ctx)
        .into_iter()
        .find(|m| m.model_id == reference || m.tag == reference)
        .map(|m| {
            let total_size = m.total_size_bytes();
            LifecycleModel {
                label: local_model_display_name(&m.label),
                size_bytes: Some(total_size),
                blocked_reason: None,
                download_incomplete: None,
                tag: m.tag,
                model_id: m.model_id,
            }
        })
}
pub fn model_window(ctx: &Context, tag: &str) -> Option<Value> {
    engine::EngineRuntime::shared().model_window(ctx, tag)
}
pub fn ensure_engine_started(ctx: &Context) -> Result<Value, LocalError> {
    engine::EngineRuntime::shared().snapshot(ctx)
}
/// The normalized Settings document, if a file supplies authority.
pub fn settings_file(ctx: &Context) -> Option<Value> {
    desktop_settings::load_file(ctx)
}
/// Node's `validateCodevalancheDesktopProviderBaseUrlOverride` accepted `text` for `provider`.
pub fn endpoint_accepted(provider: &str, text: &str) -> bool {
    desktop_settings::endpoint_valid(provider, text)
}
fn desktop_settings(ctx: &Context) -> Result<Value, LocalError> {
    desktop_settings::load(ctx).map(|snapshot| snapshot.value())
}
fn continue_enabled(ctx: &Context) -> bool {
    let Ok(Some(v)) = storage::read_json(&ctx.user_data.join("remote-kill-switch.json")) else {
        return true;
    };
    let integer_or_null = |v: Option<&Value>| {
        v.is_some_and(|v| {
            v.is_null()
                || v.as_f64().is_some_and(|n| {
                    n.is_finite() && n.fract() == 0. && n.abs() <= 9_007_199_254_740_991.
                })
        })
    };
    if v["schema"] != codevalanche_engine_control::REMOTE_KILL_SWITCH_SCHEMA
        || !v["computerUseDisabled"].is_boolean()
        || !integer_or_null(v.get("issuedAtMs"))
        || v.get("features").is_some_and(|v| !v.is_object())
    {
        return true;
    }
    let entry = &v["features"]["continueLocal"];
    !(entry["disabled"] == true && integer_or_null(entry.get("issuedAtMs")))
}
fn local_error(error: LocalError, action: Option<(&str, &Value)>) -> Response {
    let key = if error.code.contains("confirmation")
        || error.code.ends_with("invalid")
        || error.code == "unknown_local_model"
    {
        "invalid"
    } else if error.code.ends_with("unreadable") || error.code.ends_with("corrupt") {
        "corrupt"
    } else if error.code.contains("busy") {
        "busy"
    } else if [409, 412, 503, 502].contains(&error.status) {
        "unavailable"
    } else {
        "failed"
    };
    let mut v = json!({"ok":false,"error":error.code,"errorInfo":{"code":error.code,"area":"local-models","messageKey":format!("errors.localModels.{key}"),"retryable":(["unavailable","busy"].contains(&key))}});
    if let Some((action, raw)) = action {
        v["action"] = json!({"ok":false,"action":action,"message":error.code,"modelId":raw.get("modelId").cloned().unwrap_or(Value::Null),"role":raw.get("role").cloned().unwrap_or(Value::Null)});
    }
    Response::json(error.status, v)
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-local.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-browse.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-pack-download.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-store-usage.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-jobs.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-desktop-settings.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-vendor-packs.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-discovery-jobs.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-remove-jobs.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/cor-w-incomplete-local-model.rs"
    ));
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/managed-engine-address.rs"
    ));
}

fn guard_store_tree(path: &Path, depth: usize) -> Result<(), LocalError> {
    let failure = || {
        LocalError::new(
            409,
            "settings_unavailable",
            service::STORE_LINKED_PATH,
        )
    };
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(failure()),
    };
    if metadata.file_type().is_symlink() {
        return Err(failure());
    }
    if codevalanche_platform::paths::is_reparse(&metadata) {
        return Err(failure());
    }
    if metadata.is_file() {
        storage::open_plain_file(path)
            .map_err(|_| failure())?
            .ok_or_else(failure)?;
    } else if metadata.is_dir() && depth < 4 {
        for entry in std::fs::read_dir(path).map_err(|_| failure())? {
            let entry = entry.map_err(|_| failure())?;
            guard_store_tree(&entry.path(), depth + 1)?;
        }
    } else if !metadata.is_dir() {
        return Err(failure());
    }
    Ok(())
}

//! Local model routes. Native engine ownership is injected by the admitted shell.
use crate::{storage, Context, HttpRequest, Request, Response};
use codevalanche_engine_control::{catalog::CatalogEntry, orphans, registry};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
mod availability;
mod browse;
pub mod browse_installs;
mod desktop_settings;
pub(crate) mod engine_architectures;
mod gguf_prefix;
mod browse_parts;
pub mod download;
pub mod engine;
mod model_index;
pub mod onboarding;
mod public_payload;
pub mod runtime_packs;
mod runtime_projection;
pub mod settings;
mod status;
mod store_usage;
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
            "Codevalanche Local AI Engine setup requires explicit confirmation.",
        )),
        "pull" | "update" | "resume" | "retry" | "install_browse_model" => Some((
            "CONFIRM_DOWNLOAD_CODEVALANCHE_LOCAL_AI_MODEL",
            "missing_local_ai_model_download_confirmation",
            "Local model download requires explicit confirmation.",
        )),
        "remove" if v["modelId"] == "codevalanche-engine" => Some((
            "CONFIRM_UNINSTALL_CODEVALANCHE_LOCAL_AI_ENGINE",
            "missing_codevalanche_engine_uninstall_confirmation",
            "Codevalanche Local AI Engine uninstall requires explicit confirmation.",
        )),
        "remove" | "reclaim_orphaned_model" => Some((
            "CONFIRM_REMOVE_CODEVALANCHE_LOCAL_AI_MODEL",
            "missing_local_ai_model_remove_confirmation",
            "Local model removal requires explicit confirmation.",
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
impl LocalAiService {
    pub fn new() -> Self {
        Self {
            runtime: engine::EngineRuntime::shared(),
            settings_lock: Mutex::new(()),
            availability: Default::default(),
            packs: runtime_packs::RuntimePackService::new(),
        }
    }
    pub fn with_runtime(
        runtime: Arc<dyn LocalRuntime>,
        packs: runtime_packs::RuntimePackService,
    ) -> Self {
        Self {
            runtime,
            settings_lock: Mutex::new(()),
            availability: Default::default(),
            packs,
        }
    }
    pub fn handle(&self, ctx: &Context, req: &Request) -> Option<Response> {
        self.handle_for_client(ctx, req, None)
    }
    pub(crate) fn handle_for_client(
        &self,
        ctx: &Context,
        req: &Request,
        client_gone: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> Option<Response> {
        let route = crate::routes::lookup(&req.path)?;
        if route.owner != "local_ai" {
            return None;
        }
        if !route.methods.contains(&req.method.as_str()) {
            return Some(Response::error(405, "method_not_allowed"));
        }
        let path = route.path;
        if path == "/api/codevalanche-desktop/runtime-packs" {
            return Some(self.packs.handle(ctx, req));
        }
        if path == format!("{ROOT}/continue") {
            return Some(Response::json(
                200,
                json!({"enabled":continue_enabled(ctx)}),
            ));
        }
        if path == format!("{ROOT}/browse") {
            let cancel = client_gone.map(crate::Cancellation::from_client_gone).unwrap_or_default();
            return Some(public_payload::response(browse::handle(ctx, req, cancel)));
        }
        let response = if req.method == "GET" {
            vision_backfill::kick(ctx);
            match self.status(ctx) {
                Ok(mut v) => {
                    let (entries, pending) = self.availability.read(ctx, false);
                    v["availabilityPending"] = json!(pending);
                    if let Some(entries) = entries {
                        v["availability"] = entries;
                    }
                    Response::json(200, v)
                }
                Err(e) => local_error(e, None),
            }
        } else {
            let normalized = normalize_action(&req.body);
            let action = normalized["action"].as_str().unwrap_or("unsupported");
            match self.post(ctx, &normalized) {
                Ok(value) => Response::json(
                    200,
                    self.common_action(ctx, value, action == "set_runtime_settings"),
                ),
                Err(e) => {
                    let response = local_error(e, Some((action, &normalized)));
                    let value =
                        crate::json_compat::from_slice(&response.body).unwrap_or(Value::Null);
                    Response::json(
                        response.status,
                        self.common_action(ctx, value, action == "set_runtime_settings"),
                    )
                }
            }
        };
        Some(public_payload::response(response))
    }
    fn common_action(&self, ctx: &Context, value: Value, include_settings: bool) -> Value {
        let mut common = json!({"error":null});
        if let Ok(status) = self.status(ctx) {
            for key in [
                "status",
                "jobs",
                "hardware",
                "runtime",
                "compatibility",
                "inferenceRuntime",
            ] {
                common[key] = status[key].clone();
            }
            if include_settings {
                for key in ["runtimeSettings", "modelRuntimeSettings"] {
                    common[key] = status[key].clone();
                }
            }
        }
        if let Some(map) = value.as_object() {
            for (key, value) in map {
                common[key] = value.clone();
            }
        }
        common
    }
    fn status(&self, ctx: &Context) -> Result<Value, LocalError> {
        let settings = desktop_settings(ctx).unwrap_or_else(|_| json!({"localAiRoleDefaults":{}}));
        status::build(
            ctx,
            self.runtime.snapshot(ctx)?,
            self.runtime.jobs(ctx),
            &settings,
        )
    }
    fn post(&self, ctx: &Context, body: &Value) -> Result<Value, LocalError> {
        let action = body["action"]
            .as_str()
            .filter(|s| ACTIONS.contains(s))
            .ok_or_else(|| {
                LocalError::new(400, "local_models_invalid", "Unsupported Local AI action.")
            })?;
        if action == "refresh_availability" {
            let (entries, pending) = self.availability.read(ctx, true);
            let mut response = self.status(ctx)?;
            response["availabilityPending"] = json!(pending);
            if let Some(entries) = entries {
                response["availability"] = entries;
            }
            response["action"] = json!({"ok":true,"action":action,"message":"Refreshed model availability.","modelId":null,"role":null});
            return Ok(response);
        }

        let settings = desktop_settings::load(ctx)?;
        let original = settings.value();
        consent(body)?;
        let store = model_store(ctx)?;
        let catalog = load_catalog().map_err(|_| {
            LocalError::new(
                500,
                "local_models_corrupt",
                "The model catalog is unreadable.",
            )
        })?;
        let model_id = body["modelId"].as_str().unwrap_or("");
        if action == "remove"
            && model_id != "codevalanche-engine"
            && self.runtime.download_in_progress(ctx, model_id)
        {
            return Err(LocalError::new(409,"model_download_in_progress","A download is running for this model. Pause or cancel it before removing its files."));
        }
        let model = catalog
            .iter()
            .find(|m| m.model_id == model_id || m.tag == model_id);
        let value = match action {
            "set_runtime_settings" => {
                let _settings_guard = self.settings_lock.lock().map_err(|_| {
                    LocalError::new(
                        409,
                        "settings_unavailable",
                        "Desktop settings are unavailable.",
                    )
                })?;
                let target_records = status::targets(ctx);
                let bindings = target_records
                    .iter()
                    .map(|r| json!({"modelId":r["modelId"],"artifactSha256":r["sha256"]}))
                    .collect::<Vec<_>>();
                let mut receipt = self.runtime.snapshot(ctx).ok();
                if let Some(r) = receipt.as_mut() {
                    let tag = r["tag"].as_str().unwrap_or("");
                    if let Some(record) = registry::registry_list(&store)
                        .iter()
                        .find(|record| record.tag == tag)
                    {
                        r["modelId"] = json!(record.model_id);
                    } else if let Some(model) = catalog.iter().find(|model| model.tag == tag) {
                        r["modelId"] = json!(model.model_id);
                    } else if let Some(target) = target_records
                        .iter()
                        .find(|t| t["tag"].as_str() == Some(tag))
                    {
                        r["modelId"] = target["modelId"].clone();
                    }
                }
                let runtime = settings::write_with_runtime(
                    ctx,
                    body.get("runtimeSettings").unwrap_or(&json!({})),
                    &bindings,
                    receipt.as_ref(),
                )?;
                return Ok(
                    json!({"ok":true,"action":{"ok":true,"action":action,"message":"Local model runtime settings saved. Model load settings apply on the next load when supported; the idle-unload timer updates automatically.","modelId":null,"role":null},"runtimeSettings":runtime,"defaults":original["localAiRoleDefaults"]}),
                );
            }
            "import_model" => {
                let source = body["sourcePath"]
                    .as_str()
                    .filter(|s| !crate::trim_ecma(s).is_empty())
                    .ok_or_else(|| {
                        LocalError::new(
                            400,
                            "local_models_invalid",
                            "Name the GGUF file to import.",
                        )
                    })?;
                let source = Path::new(crate::trim_ecma(source));
                if !source.is_absolute() {
                    return Err(LocalError::new(
                        400,
                        "local_models_invalid",
                        "The GGUF file path must be absolute.",
                    ));
                }
                let record =
                    registry::registry_import_file(&store, source, body["label"].as_str(), None)?;
                json!({"ok":true,"action":action,"message":format!("{} is installed and ready to select ({}).",record.label,record.tag),"modelId":record.model_id,"role":null})
            }
            "remove" if model_id != "codevalanche-engine" => {
                if let Some(record) = registry::registry_list(&store)
                    .into_iter()
                    .find(|r| r.model_id == model_id || r.tag == model_id)
                {
                    let record = registry::registry_remove(&store, &record.installation_id)?;
                    json!({"ok":true,"action":action,"message":format!("{} was removed from the local model store.",record.label),"modelId":record.model_id,"role":null})
                } else {
                    self.runtime.execute(ctx, action, model, body)?
                }
            }
            "reclaim_orphaned_model" => {
                let reclaim_store =
                    store_usage::reclaim_root(ctx, &store, body["storeRoot"].as_str())?;
                let name = body["directoryName"]
                    .as_str()
                    .filter(|s| !crate::trim_ecma(s).is_empty())
                    .ok_or_else(|| {
                        LocalError::new(
                            400,
                            "local_models_invalid",
                            "Name the unclaimed model folder to reclaim.",
                        )
                    })?;
                if self.runtime.directory_in_use(ctx, &reclaim_store, name) {
                    return Err(LocalError::new(
                        409,
                        "orphan_model_busy",
                        "Unload or cancel active work for this model before reclaiming its folder.",
                    ));
                }
                let reclaimed = if reclaim_store != store
                    && reclaim_store
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|dir| dir == name)
                {
                    store_usage::reclaim_legacy_store(ctx, &store, &reclaim_store)?
                } else {
                    let claimed = status::claimed_model_ids(
                        ctx,
                        &catalog.iter().map(|m| m.id.clone()).collect::<Vec<_>>(),
                    );
                    orphans::orphans_reclaim(&reclaim_store, &claimed, name)?
                };
                json!({"ok":true,"action":action,"message":format!("Removed the unclaimed model folder {name}."),"modelId":null,"role":null,"reclaimedBytes":reclaimed})
            }
            "set_default" => {
                let _settings_guard = self.settings_lock.lock().map_err(|_| {
                    LocalError::new(
                        409,
                        "settings_unavailable",
                        "Desktop settings are unavailable.",
                    )
                })?;
                let model = model.ok_or_else(|| {
                    LocalError::new(
                        400,
                        "unknown_local_model",
                        "Choose a downloadable catalog model.",
                    )
                })?;
                desktop_settings::set_default(ctx, &settings, &model.model_id)?;
                json!({"ok":true,"action":action,"message":format!("{} is now the default model for new conversations.",model.label),"modelId":model.model_id,"role":body.get("role").cloned().unwrap_or(Value::Null)})
            }
            "reveal_model" => {
                let path = engine::reveal_target(ctx, model_id)?;
                codevalanche_platform::external::reveal_model(
                    &path, ctx.env("SystemRoot").or_else(|| ctx.env("SYSTEMROOT")),
                ).map_err(|_| LocalError::new(
                    400, "local_models_unavailable", "The model folder could not be opened.",
                ))?;
                json!({"ok":true,"action":action,"message":"Opened the model's folder.","modelId":model_id,"role":null})
            }
            _ => self.runtime.execute(ctx, action, model, body)?,
        };
        let mut response =
            json!({"ok":true,"action":value,"defaults":original["localAiRoleDefaults"]});
        if let Some(job) = response["action"].get("job").cloned() {
            response["job"] = job;
            response["action"].as_object_mut().unwrap().remove("job");
        }
        if ["pull", "update"].contains(&action) {
            response["action"]["role"] = body
                .get("role")
                .cloned()
                .unwrap_or_else(|| status::catalog_role(model_id));
        }
        Ok(response)
    }
}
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
            "The model store path is unavailable.",
        ));
    }
    storage::read_bytes(&path.join(".fn2-path-probe"), 1).map_err(|_| {
        LocalError::new(
            409,
            "settings_unavailable",
            "The model store path is redirected.",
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
pub(crate) fn settings_file(ctx: &Context) -> Option<Value> {
    desktop_settings::load_file(ctx)
}
/// Node's `validateCodevalancheDesktopProviderBaseUrlOverride` accepted `text` for `provider`.
pub(crate) fn endpoint_accepted(provider: &str, text: &str) -> bool {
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
    if v["schema"] != "codevalanche.remote-kill-switch@1"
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
            "The model store contains a redirected or linked path.",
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

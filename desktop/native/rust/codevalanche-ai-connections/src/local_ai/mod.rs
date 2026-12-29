//! Local model HTTP service and action admission.
use super::*;
use serde::Serialize;

#[path = "browse_views.rs"]
mod browse_views;
#[path = "status_display.rs"]
mod status_display;
#[path = "action_view.rs"]
mod action_view;

const CONTINUE_OK: u16 = 200;

#[derive(Serialize)]
pub struct ContinueLocalGate {
    pub enabled: bool,
}

pub(super) const ENGINE_SETUP_CONFIRMATION: &str = "Codevalanche Local AI Engine setup requires explicit confirmation.";
pub(super) const DOWNLOAD_CONFIRMATION: &str = "Local model download requires explicit confirmation.";
pub(super) const ENGINE_UNINSTALL_CONFIRMATION: &str = "Codevalanche Local AI Engine uninstall requires explicit confirmation.";
pub(super) const REMOVAL_CONFIRMATION: &str = "Local model removal requires explicit confirmation.";
pub(super) const STORE_UNAVAILABLE: &str = "The model store path is unavailable.";
pub(super) const STORE_REDIRECTED: &str = "The model store path is redirected.";
pub(super) const STORE_LINKED_PATH: &str = "The model store contains a redirected or linked path.";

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
    pub fn handle_for_client(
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
                CONTINUE_OK,
                json!(ContinueLocalGate { enabled: continue_enabled(ctx) }),
            ));
        }
        if path == format!("{ROOT}/browse") {
            let cancel = client_gone.map(crate::Cancellation::from_client_gone).unwrap_or_default();
            return Some(browse_views::reply(browse::handle(ctx, req, cancel, || self.loaded_model_vram(ctx))));
        }
        let response = if req.method == "GET" {
            vision_backfill::kick(ctx);
            let answer = match self.status(ctx) {
                Ok(mut v) => {
                    let (entries, pending) = self.availability.read(ctx, false);
                    v["availabilityPending"] = json!(pending);
                    if let Some(entries) = entries {
                        v["availability"] = entries;
                    }
                    Response::json(200, v)
                }
                Err(e) => local_error(e, None),
            };
            return Some(status_display::reply(answer));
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
    pub(super) fn common_action(&self, ctx: &Context, value: Value, include_settings: bool) -> Value {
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
    /// Video memory our own loaded model was seen holding; 0 when none is.
    pub(super) fn loaded_model_vram(&self, ctx: &Context) -> u64 {
        self.runtime
            .snapshot(ctx)
            .ok()
            .and_then(|runtime| runtime["telemetry"]["vramDedicatedBytes"].as_u64())
            .unwrap_or(0)
    }
    pub(super) fn status(&self, ctx: &Context) -> Result<Value, LocalError> {
        let settings = desktop_settings(ctx).unwrap_or_else(|_| json!({"localAiRoleDefaults":{}}));
        status::build(
            ctx,
            self.runtime.snapshot(ctx)?,
            self.runtime.jobs(ctx),
            &settings,
        )
    }
    pub(super) fn post(&self, ctx: &Context, body: &Value) -> Result<Value, LocalError> {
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
            response["action"] = action_view::notice(action, "Refreshed model availability.", None, Value::Null, None);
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
                    json!(action_view::LocalRoleReceipt {
                        ok: true,
                        action: action_view::notice(action, "Local model runtime settings saved. Model load settings apply on the next load when supported; the idle-unload timer updates automatically.", None, Value::Null, None),
                        runtime_settings: Some(runtime),
                        defaults: &original["localAiRoleDefaults"],
                    }),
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
                action_view::notice(action, &format!("{} is installed and ready to select ({}).",record.label,record.tag), Some(&record.model_id), Value::Null, None)
            }
            "remove" if model_id != "codevalanche-engine" => {
                if let Some(record) = registry::registry_list(&store)
                    .into_iter()
                    .find(|r| r.model_id == model_id || r.tag == model_id)
                {
                    let record = registry::registry_remove(&store, &record.installation_id)?;
                    action_view::notice(action, &format!("{} was removed from the local model store.",record.label), Some(&record.model_id), Value::Null, None)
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
                action_view::notice(action, &format!("Removed the unclaimed model folder {name}."), None, Value::Null, Some(reclaimed))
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
                action_view::notice(action, &format!("{} is now the default model for new conversations.",model.label), Some(&model.model_id), body.get("role").cloned().unwrap_or(Value::Null), None)
            }
            "reveal_model" => {
                let path = engine::reveal_target(ctx, model_id)?;
                codevalanche_platform::external::reveal_model(
                    &path, ctx.env("SystemRoot").or_else(|| ctx.env("SYSTEMROOT")),
                ).map_err(|_| LocalError::new(
                    400, "local_models_unavailable", "The model folder could not be opened.",
                ))?;
                action_view::notice(action, "Opened the model's folder.", Some(model_id), Value::Null, None)
            }
            _ => self.runtime.execute(ctx, action, model, body)?,
        };
        let mut response = json!(action_view::LocalRoleReceipt {
            ok: true,
            action: value,
            runtime_settings: None,
            defaults: &original["localAiRoleDefaults"],
        });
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

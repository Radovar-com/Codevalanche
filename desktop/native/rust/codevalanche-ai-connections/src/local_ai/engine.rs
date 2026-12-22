//! Concrete in-process adapters over the existing engine supervisor and transfer owners.
use super::*;
use codevalanche_engine_control::{
    runtime::{planned_context_in, planned_contexts_in},
    store::{registry_entry, ModelInventory},
    transfer::{self, TransferControl},
};
use std::{fs, sync::atomic::Ordering};
#[path = "jobs.rs"]
pub(super) mod job_owner;
fn next_job_order() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    NEXT.fetch_add(1, Ordering::Relaxed)
}
fn download_busy<T>(_: std::sync::PoisonError<T>) -> LocalError {
    LocalError::new(409, "local_models_busy", "The download job owner is busy.")
}

struct Job {
    value: Arc<Mutex<Value>>,
    control: Arc<TransferControl>,
    order: u64,
    active: Arc<std::sync::atomic::AtomicUsize>,
}
struct DownloadActivity(Arc<std::sync::atomic::AtomicUsize>);
impl Drop for DownloadActivity {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
/// A start the route has accepted: the one place "starting" and "failed" come from
/// before and after the supervisor owns the start.
#[derive(Clone)]
pub(super) enum StartMark {
    Pending { tag: String },
    Failed { tag: String, code: String, message: String },
}
pub type ChangeHook = Arc<dyn Fn() + Send + Sync>;
/// The one owner of the local engine: its process, its port and the model it
/// has loaded. The app composes engine-control here, the same engine every
/// conversation runs on. Check of 1.1.56 (11 Nov 2026): Settings used to start
/// a second engine inside the app's own process; both wanted the engine port,
/// so a conversation's engine could not start and the run ended with no
/// answer. There is now one engine, and Settings only asks it.
pub trait EngineOwner: Send + Sync {
    /// The engine's runtime record, or `None` when no engine is running.
    /// Never starts one.
    fn status(&self) -> Option<Value>;
    /// Starts the engine when needed, then loads the model; returns once it
    /// is loaded or refused.
    fn start(&self, model_id: &str, replan: bool) -> Result<(), LocalError>;
    fn stop_model(&self, tag: &str) -> Result<(), LocalError>;
    fn recover(&self) -> Result<(), LocalError>;
    /// Restarts an idle engine so it picks up a newly installed inference runtime.
    fn refresh_inference_runtime(&self) -> Result<(), LocalError>;
    /// Stops the engine this app started.
    fn shutdown(&self);
}
fn unreachable() -> LocalError {
    LocalError::new(503, "codevalanche_local_engine_unreachable", "The Codevalanche local engine is not reachable.")
}
/// The record of an engine that is not running.
fn stopped_record() -> Value {
    json!({"status":"installed_stopped","tag":null,"modelLoaded":false,"modelReady":false,"activeRequests":0,"activeRounds":0,
        "generation":1,"modelGeneration":0,"startedAt":null,"readyAt":null,"error":null,"recoveryReason":null,"diagnostics":null})
}

/// Status only needs effective tokens. A failed or unknown window also belongs
/// to the snapshot, so a second projection cannot retry it and disagree.
fn effective_windows<'a>(
    tags: impl Iterator<Item = &'a str>,
    held: &Value,
    mut resolve: impl FnMut(&str) -> Option<CatalogEntry>,
    plan: impl FnOnce(&[CatalogEntry]) -> Vec<Option<u64>>,
) -> BTreeMap<&'a str, Option<u64>> {
    let mut windows = BTreeMap::new();
    let mut pending = Vec::new();
    let mut keys = Vec::new();
    for tag in tags {
        let std::collections::btree_map::Entry::Vacant(slot) = windows.entry(tag) else {
            continue;
        };
        let window = slot.insert(None);
        let Some(model) = resolve(tag) else { continue };
        if held["tag"] == model.tag && held["modelReady"] == true {
            *window = held["contextWindowTokens"].as_u64();
        } else {
            keys.push(tag);
            pending.push(model);
        }
    }
    if !pending.is_empty() {
        windows.extend(keys.into_iter().zip(plan(&pending)));
    }
    windows
}

fn checked_catalog_model(store: &Path, model: &CatalogEntry) -> Result<CatalogEntry, LocalError> {
    let file = store.join(&model.id).join(&model.file);
    match storage::read_bytes(&file, 0) {
        Err(e) if e == "profile_file_too_large" => {}
        Ok(_) => {}
        _ => return Err(LocalError::new(
            409,
            "settings_unavailable",
            "The model artifact path is redirected or linked.",
        )),
    }
    Ok(model.clone())
}
pub struct EngineRuntime {
    owner: Mutex<Option<Arc<dyn EngineOwner>>>,
    watching: std::sync::atomic::AtomicBool,
    jobs: Mutex<BTreeMap<(PathBuf, String), Job>>,
    retry_delays: Vec<std::time::Duration>,
    /// What a start that has been accepted but not settled is, per profile.
    pub(super) marks: Arc<Mutex<BTreeMap<PathBuf, StartMark>>>,
    /// Told whenever the engine goes up or down, so the models list refreshes.
    pub(super) changed: Arc<Mutex<Option<ChangeHook>>>,
    /// Told whenever anything the Local AI screen shows moved: the engine, or a transfer (its status,
    /// its bytes). Kept apart from `changed`: a download's progress must not retire the models list.
    pub(super) told: Arc<Mutex<Option<ChangeHook>>>,
    #[cfg(test)]
    start_gate: Option<download_tests::StartGate>,
}
pub(super) fn reveal_target(ctx: &Context, id: &str) -> Result<PathBuf, LocalError> {
    let catalog = load_catalog().map_err(|_| {
        LocalError::new(
            400,
            "unknown_local_model",
            "Unknown Codevalanche local model.",
        )
    })?;
    let model = EngineRuntime::shared().model(
        ctx,
        catalog.iter().find(|m| m.model_id == id || m.tag == id),
        &json!({"modelId":id}),
    )?;
    let store = model_store(ctx)?;
    let path = registry::registry_list(&store)
        .iter()
        .find(|r| r.tag == model.tag)
        .map(|r| r.artifact_path(&store))
        .unwrap_or_else(|| transfer::final_model_dir(&store, &model).join(&model.file));
    let present = match storage::read_bytes(&path, 0) {
        Err(e) if e == "profile_file_too_large" => true,
        Ok(Some(_)) => true,
        _ => false,
    };
    if !present {
        return Err(LocalError::new(
            400,
            "local_models_unavailable",
            "This model's files are not on disk anymore.",
        ));
    }
    Ok(path)
}
impl Default for EngineRuntime {
    fn default() -> Self {
        Self::new()
    }
}
impl EngineRuntime {
    pub fn new() -> Self {
        Self {
            owner: Mutex::new(None),
            watching: std::sync::atomic::AtomicBool::new(false),
            jobs: Mutex::new(BTreeMap::new()),
            marks: Arc::new(Mutex::new(BTreeMap::new())),
            changed: Arc::new(Mutex::new(None)),
            told: Arc::new(Mutex::new(None)),
            retry_delays: [5, 15, 45]
                .into_iter()
                .map(std::time::Duration::from_secs)
                .collect(),
            #[cfg(test)]
            start_gate: None,
        }
    }
    #[cfg(test)]
    pub(crate) fn with_retry_delays(delays: Vec<std::time::Duration>) -> Self {
        {
            let mut owner = Self::new();
            owner.retry_delays = delays;
            owner
        }
    }
    #[cfg(test)]
    pub(crate) fn with_queued_start_gate(gate: Arc<(Mutex<bool>, std::sync::Condvar)>) -> Self {
        let mut owner = Self::new();
        owner.start_gate = Some(download_tests::StartGate::new(gate));
        owner
    }
    pub(super) fn clear_mark(&self, ctx: &Context) {
        if let Ok(mut marks) = self.marks.lock() {
            marks.remove(&ctx.user_data);
        }
    }
    /// One state for the card and the banner: an accepted start reads "starting"
    /// and a failed one reads "error", never "ready" beside a failure.
    pub(super) fn apply_mark(&self, ctx: &Context, raw: &mut Value) {
        let Ok(mut marks) = self.marks.lock() else {
            return;
        };
        let Some(mark) = marks.get(&ctx.user_data).cloned() else {
            return;
        };
        let status = raw["status"].as_str().unwrap_or("");
        match mark {
            StartMark::Pending { tag } => {
                if status != "starting" {
                    raw["status"] = json!("starting");
                    raw["tag"] = json!(tag);
                    raw["modelLoaded"] = json!(false);
                    raw["modelReady"] = json!(false);
                    raw["error"] = Value::Null;
                }
            }
            StartMark::Failed { tag, code, message } => {
                if status == "ready" && raw["tag"].as_str() == Some(tag.as_str()) {
                    marks.remove(&ctx.user_data);
                } else if status != "starting" && status != "ready" {
                    raw["status"] = json!("error");
                    raw["tag"] = json!(tag);
                    raw["modelLoaded"] = json!(false);
                    raw["modelReady"] = json!(false);
                    raw["error"] = json!({"code":code,"message":message});
                }
            }
        }
    }
    /// Registers what runs when the engine comes up, goes down or a start fails.
    pub fn on_change(&self, hook: ChangeHook) {
        if let Ok(mut slot) = self.changed.lock() {
            *slot = Some(hook);
        }
    }
    /// Registers what runs when the state the Local AI screen shows moved (27 Nov 2026: the screen
    /// asked for it every five seconds while a transfer ran; the shell now announces it instead).
    pub fn on_state_change(&self, hook: ChangeHook) {
        if let Ok(mut slot) = self.told.lock() {
            *slot = Some(hook);
        }
    }
    /// What the screen shows of the transfers, as one string: it differs exactly when a card would.
    fn transfers_shown(&self) -> String {
        let Ok(jobs) = self.jobs.lock() else {
            return String::new();
        };
        jobs.values()
            .map(|job| job.value.lock().map(|value| transfer_shown(&value)).unwrap_or_default())
            .collect::<Vec<_>>()
            .join(";")
    }
    fn notify(changed: &Mutex<Option<ChangeHook>>) {
        let hook = changed.lock().ok().and_then(|slot| slot.clone());
        if let Some(hook) = hook {
            hook();
        }
    }
    /// Composes the one engine owner (the app does, at startup), and watches
    /// it so the models list refreshes when the engine goes up or down.
    pub fn set_owner(self: &Arc<Self>, owner: Arc<dyn EngineOwner>) {
        if let Ok(mut slot) = self.owner.lock() {
            *slot = Some(owner);
        }
        if !self.watching.swap(true, Ordering::AcqRel) {
            watch(Arc::downgrade(self));
        }
    }
    fn engine_owner(&self) -> Option<Arc<dyn EngineOwner>> {
        self.owner.lock().ok().and_then(|slot| slot.clone())
    }
    /// The engine's record: the one engine's, or stopped when none runs.
    pub(super) fn held(&self) -> Value {
        self.engine_owner().and_then(|owner| owner.status()).filter(Value::is_object).unwrap_or_else(stopped_record)
    }
    pub fn shared() -> Arc<Self> {
        static OWNER: std::sync::OnceLock<Arc<EngineRuntime>> = std::sync::OnceLock::new();
        Arc::clone(OWNER.get_or_init(|| Arc::new(Self::new())))
    }
    pub(super) fn status_windows<'a>(
        ctx: &Context,
        inventory: &ModelInventory<'_>,
        catalog: &[CatalogEntry],
        receipts: &[CatalogEntry],
        records: &'a [Value],
        runtime: &Value,
        hardware: &codevalanche_engine_control::hardware::HardwareProfile,
    ) -> BTreeMap<&'a str, Option<u64>> {
        if records.is_empty() || Self::shared().engine_dir(ctx).is_err() {
            return BTreeMap::new();
        }
        // Same first match as model(): catalog by tag, then receipts and
        // registered imports by tag or model id. Every target came from these.
        let mut baked = BTreeMap::new();
        let mut installed = BTreeMap::new();
        let mut imports = BTreeMap::new();
        for m in catalog {
            baked.entry(m.tag.as_str()).or_insert(m);
        }
        for m in receipts {
            installed.entry(m.tag.as_str()).or_insert(m);
            installed.entry(m.model_id.as_str()).or_insert(m);
        }
        for r in inventory.records() {
            imports.entry(r.tag.as_str()).or_insert(r);
            imports.entry(r.model_id.as_str()).or_insert(r);
        }
        effective_windows(
            records.iter().filter_map(|r| r["tag"].as_str()),
            runtime,
            |tag| {
                if let Some(model) = baked.get(tag) {
                    return checked_catalog_model(inventory.root(), model).ok();
                }
                installed.get(tag).copied().cloned()
                    .or_else(|| imports.get(tag).copied().map(registry_entry))
            },
            |models| planned_contexts_in(Self::environment(ctx), inventory, hardware, models),
        )
    }

    pub fn model_window(&self, ctx: &Context, tag: &str) -> Option<Value> {
        let catalog = load_catalog().ok()?;
        let model = self
            .model(
                ctx,
                catalog.iter().find(|m| m.tag == tag),
                &json!({"modelId":tag}),
            )
            .ok()?;
        let store = model_store(ctx).ok()?;
        let records = registry::registry_list(&store);
        let record = records.iter().find(|r| r.tag == model.tag);
        let max = record.and_then(|r| r.context_window_tokens).or_else(|| {
            registry::read_gguf_header(
                &record
                    .map(|r| r.artifact_path(&store))
                    .unwrap_or_else(|| transfer::final_model_dir(&store, &model).join(&model.file)),
            )
            .ok()
            .and_then(|h| h.context_length)
        });
        self.engine_dir(ctx).ok()?;
        let held = self.held();
        let effective = if held["tag"] == model.tag && held["modelReady"] == true {
            held["contextWindowTokens"].as_u64()
        } else {
            planned_context_in(Self::environment(ctx), &model, &store, &ctx.user_data.join("codevalanche-engine"))
                .map(|(tokens, _)| tokens)
        };
        Some(
            json!({"maxTokens":max,"effectiveTokens":effective,"effectiveSource":if effective.is_none(){Value::Null}else if held["tag"]==model.tag&&held["modelReady"]==true{json!("loaded_runtime")}else{json!("engine_load_plan")},"effectiveLimitedBy":null}),
        )
    }
    fn environment(ctx: &Context) -> BTreeMap<String, String> {
        let mut env = ctx
            .env
            .iter()
            .filter(|(key, _)| {
                [
                    "PATH",
                    "HOME",
                    "USERPROFILE",
                    "APPDATA",
                    "LOCALAPPDATA",
                    "TEMP",
                    "TMP",
                    "TMPDIR",
                    "SystemRoot",
                    "SYSTEMROOT",
                    "WINDIR",
                    "LANG",
                    "LC_ALL",
                    "CUDA_VISIBLE_DEVICES",
                    "GGML_VK_VISIBLE_DEVICES",
                    "VULKAN_SDK",
                ]
                .contains(&key.as_str())
                    || key.starts_with("CODEVALANCHE_MANAGED_")
                    || key.starts_with("CODEVALANCHE_RUST_ENGINE_")
                    || key.starts_with("CODEVALANCHE_ENGINE_CONTROL_")
                    || key.starts_with("CODEVALANCHE_LLAMA_")
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<BTreeMap<_, _>>();
        env.insert(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            ctx.user_data.to_string_lossy().into_owned(),
        );
        env.insert(
            "CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH".into(),
            ctx.user_data
                .join("codevalanche-local-ai-runtime-settings.json")
                .to_string_lossy()
                .into_owned(),
        );
        if let Some(resources) = ctx.env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH") {
            let resources = Path::new(resources);
            env.entry("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE".into())
                .or_insert_with(|| {
                    resources
                        .join("runtime/engine-host/codevalanche-engine-host.exe")
                        .to_string_lossy()
                        .into_owned()
                });
            env.entry("CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR".into())
                .or_insert_with(|| {
                    resources
                        .join("runtime/engine-host/chat-templates")
                        .to_string_lossy()
                        .into_owned()
                });
        }
        if let Ok((descriptor, root)) =
            crate::qualification::packs::resolve_active(ctx, codevalanche_engine_control::windows_packs::LLAMA)
        {
            env.insert(
                "CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE".into(),
                root.join(descriptor["entrypoint"].as_str().unwrap_or(""))
                    .to_string_lossy()
                    .into_owned(),
            );
            env.insert(
                "CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH".into(),
                ctx.user_data
                    .join(codevalanche_engine_control::windows_packs::LLAMA_POINTER)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        env
    }
    /// The engine directory must be the profile's own (not redirected).
    pub(super) fn engine_dir(&self, ctx: &Context) -> Result<(), LocalError> {
        storage::read_bytes(&ctx.user_data.join("codevalanche-engine/.path-check"), 1)
            .map(|_| ())
            .map_err(|_| LocalError::new(409, "local_models_unavailable", "The engine directory is redirected."))
    }
    fn owner_for(&self, ctx: &Context) -> Result<Arc<dyn EngineOwner>, LocalError> {
        self.engine_dir(ctx)?;
        self.engine_owner().ok_or_else(unreachable)
    }
    fn model(
        &self,
        ctx: &Context,
        model: Option<&CatalogEntry>,
        body: &Value,
    ) -> Result<CatalogEntry, LocalError> {
        if let Some(model) = model {
            return checked_catalog_model(&model_store(ctx)?, model);
        }
        let id = body["modelId"].as_str().unwrap_or("");
        if let Some(entry) = status::receipt_models(ctx)
            .into_iter()
            .find(|entry| entry.tag == id || entry.model_id == id)
        {
            return Ok(entry);
        }
        if let Some(record) = registry::registry_list(&model_store(ctx)?)
            .into_iter()
            .find(|r| r.model_id == id || r.tag == id)
        {
            return Ok(registry_entry(&record));
        }
        if let Ok(Some(installs)) = storage::read_json(&browse_installs::path(&ctx.user_data)) {
            if let Some(spec) = installs["installs"]
                .as_array()
                .and_then(|a| a.iter().find(|s| s["modelId"] == id || s["tag"] == id))
            {
                return browse_entry(&browse::resolve_spec(Some(ctx), spec, ctx.now_ms)?);
            }
        }
        Err(LocalError::new(
            400,
            "unknown_local_model",
            "Choose an installed local model first.",
        ))
    }
    fn download(
        &self,
        ctx: &Context,
        entry: CatalogEntry,
        action: &str,
        extras: Option<Value>,
    ) -> Result<Value, LocalError> {
        if entry.sha256.len() != 64 || entry.download_url.is_empty() {
            return Err(LocalError::new(
                400,
                "local_models_invalid",
                "This model is not available as a Codevalanche-managed GGUF download.",
            ));
        }
        let store = model_store(ctx)?;
        let key = (ctx.user_data.clone(), entry.model_id.clone());
        let reply = |job: &Value| {
            let message = match action {
                "retry" => format!("{} retrying.", entry.label),
                "resume" => format!("{} resuming.", entry.label),
                _ => format!("{} download started.", entry.label),
            };
            json!({
                "ok": true, "action": action, "modelId": entry.model_id,
                "role": null, "message": message, "job": job,
            })
        };
        let mut jobs = self.jobs.lock().map_err(download_busy)?;
        let kind = if action == "update" { "update" } else { "pull" };
        let queue = |prior: Option<&Value>| job_owner::queued(&entry, kind, prior, ctx.now_ms);
        let (queued, active) = match jobs.get(&key) {
            None => (queue(None), Arc::default()),
            Some(job) => {
                let prior = job.value.lock().map_err(download_busy)?;
                if matches!(prior["status"].as_str(), Some("queued" | "running")) {
                    return Ok(reply(&prior));
                }
                (queue(Some(&prior)), Arc::clone(&job.active))
            }
        };
        let response = reply(&queued);
        let value = Arc::new(Mutex::new(queued));
        let control = TransferControl::new();
        active.fetch_add(1, Ordering::AcqRel);
        let activity = DownloadActivity(active.clone());
        jobs.insert(
            key,
            Job {
                value: Arc::clone(&value),
                control: Arc::clone(&control),
                order: next_job_order(),
                active,
            },
        );
        drop(jobs);
        let inspected = extras.is_some().then_some(entry.download_url.as_str());
        let source = download::GovernedDownloadSource::for_model_job(Arc::clone(&ctx.transport));
        let source = Arc::new(source.inspecting(inspected, ctx));
        let delays = self.retry_delays.clone();
        let started = ctx.now_ms;
        #[cfg(test)]
        let start_gate = self.start_gate.clone();
        std::thread::spawn(move || {
            let _activity = activity;
            #[cfg(test)]
            let finished = start_gate.and_then(download_tests::StartGate::wait);
            job_owner::run(
                value, control, entry, store, extras, source, delays, started,
            );
            #[cfg(test)]
            if let Some(done) = finished {
                drop(_activity);
                let _ = done.send(());
            }
        });
        Ok(response)
    }
    fn download_intent(
        &self,
        ctx: &Context,
        model: Option<&CatalogEntry>,
        body: &Value,
    ) -> Result<(CatalogEntry, Option<Value>), LocalError> {
        if model.is_none() {
            let reference = body["modelId"].as_str().unwrap_or("");
            if let Ok(Some(register)) = storage::read_json(&browse_installs::path(&ctx.user_data)) {
                if register["format"] == browse_installs::FORMAT {
                    if let Some(stored) = register["installs"].as_array().and_then(|a| {
                        a.iter().find(|s| {
                            s["modelId"] == reference
                                || s["tag"] == reference
                                || s["id"] == reference
                        })
                    }) {
                        let spec = browse::resolve_spec(Some(ctx), stored, ctx.now_ms)?;
                        return Ok((browse_entry(&spec)?, Some(browse_extras(&spec))));
                    }
                }
            }
        }
        Ok((self.model(ctx, model, body)?, None))
    }
}
impl LocalRuntime for EngineRuntime {
    fn snapshot(&self, ctx: &Context) -> Result<Value, LocalError> {
        self.engine_dir(ctx)?;
        let mut raw = self.held();
        self.apply_mark(ctx, &mut raw);
        Ok(super::runtime_projection::normalize(&raw))
    }
    fn jobs(&self, ctx: &Context) -> Vec<Value> {
        self.jobs
            .lock()
            .map(|mut jobs| {
                seed_paused_from_partials(ctx, &mut jobs);
                jobs.retain(|(profile, _), j| {
                    profile != &ctx.user_data
                        || j.active.load(Ordering::Acquire) > 0
                        || j.value
                            .lock()
                            .ok()
                            .and_then(|v| {
                                v["finishedAt"]
                                    .as_str()
                                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                                    .map(|d| ctx.now_ms - d.timestamp_millis() <= 600000)
                            })
                            .unwrap_or(true)
                });
                let mut rows = jobs
                    .iter()
                    .filter(|((profile, _), _)| profile == &ctx.user_data)
                    .filter_map(|(_, j)| j.value.lock().ok().map(|v| (j.order, v.clone())))
                    .collect::<Vec<_>>();
                rows.sort_by(|(oa, a), (ob, b)| {
                    b["updatedAt"]
                        .as_str()
                        .cmp(&a["updatedAt"].as_str())
                        .then(oa.cmp(ob))
                });
                rows.into_iter().map(|(_, v)| v).collect()
            })
            .unwrap_or_default()
    }
    fn download_in_progress(&self, ctx: &Context, reference: &str) -> bool {
        self.jobs
            .lock()
            .map(|jobs| {
                jobs.iter().any(|((profile, _), job)| {
                    profile == &ctx.user_data
                        && job.active.load(Ordering::Acquire) > 0
                        && job
                            .value
                            .lock()
                            .map(|v| v["modelId"] == reference || v["modelTag"] == reference)
                            .unwrap_or(true)
                })
            })
            .unwrap_or(true)
    }
    fn directory_in_use(&self, ctx: &Context, store_root: &Path, directory_name: &str) -> bool {
        let target = store_root.join(directory_name);
        let receipt = storage::read_json(&target.join("model.json"))
            .ok()
            .flatten();
        let receipt_tag = receipt
            .as_ref()
            .and_then(|r| r["tag"].as_str())
            .map(str::to_owned);
        let receipt_model_id = receipt
            .as_ref()
            .and_then(|r| r["modelId"].as_str())
            .map(str::to_owned);
        let held = self.held();
        let held_status = held["status"].as_str().unwrap_or("");
        let held_tag = held["tag"].as_str().unwrap_or("");
        if matches!(held_status, "ready" | "loading" | "starting") && !held_tag.is_empty() {
            if receipt_tag.as_deref() == Some(held_tag) {
                return true;
            }
            if let Ok(catalog) = load_catalog() {
                if catalog
                    .iter()
                    .any(|m| m.id == directory_name && m.tag == held_tag)
                {
                    return true;
                }
            }
        }
        if let Some(model_id) = receipt_model_id.as_deref() {
            if self.download_in_progress(ctx, model_id) {
                return true;
            }
        }
        false
    }
    fn execute(
        &self,
        ctx: &Context,
        action: &str,
        model: Option<&CatalogEntry>,
        body: &Value,
    ) -> Result<Value, LocalError> {
        self.engine_dir(ctx)?;
        let model_id = body.get("modelId").cloned().unwrap_or(Value::Null);
        let plain = |message: String| json!({"ok":true,"action":action,"message":message,"modelId":model_id,"role":null});
        let held = self.held();
        let holds = |tag: &str| {
            held["tag"] == tag && matches!(held["status"].as_str(), Some("starting" | "ready" | "busy"))
        };
        match action {
            "start_model" => {
                let model = self.model(ctx, model, body)?;
                if !model.architecture_runnable {
                    return Err(LocalError::new(
                        409,
                        "codevalanche_local_model_incompatible",
                        "This model cannot run on this Codevalanche build.",
                    ));
                }
                // 6 Dec 2026: an older pack left by an app update is upgraded by
                // the start itself (lifecycle, in the start thread below), so
                // Settings' Start no longer refuses here first.
                if crate::qualification::packs::resolve_active(ctx, codevalanche_engine_control::windows_packs::LLAMA).is_err()
                    && !super::runtime_packs::llama_upgrade_pending(ctx)
                {
                    return Err(LocalError::new(
                        412,
                        "codevalanche_llama_server_executable_missing",
                        "The local inference runtime is not installed on this PC yet.",
                    ));
                }
                let owner = self.owner_for(ctx)?;
                let replan = body["replan"] == true;
                let profile = ctx.user_data.clone();
                let mark = StartMark::Pending { tag: model.tag.clone() };
                self.marks
                    .lock()
                    .map_err(|_| {
                        LocalError::new(503, "codevalanche_local_engine_unreachable", "The runtime owner could not be read.")
                    })?
                    .insert(profile.clone(), mark);
                let marks = Arc::clone(&self.marks);
                let changed = Arc::clone(&self.changed);
                let entry = model.clone();
                std::thread::spawn(move || {
                    let outcome = owner.start(&entry.model_id, replan);
                    if let Ok(mut marks) = marks.lock() {
                        match outcome {
                            Ok(()) => {
                                marks.remove(&profile);
                            }
                            Err(refusal) => {
                                marks.insert(
                                    profile,
                                    StartMark::Failed {
                                        tag: entry.tag.clone(),
                                        code: refusal.code.clone(),
                                        message: refusal.message.clone(),
                                    },
                                );
                            }
                        }
                    }
                    EngineRuntime::notify(&changed);
                });
                EngineRuntime::notify(&self.changed);
                Ok(json!({"ok":true,"action":action,"status":"starting","message":format!("{} is starting.", model.label),"modelId":model_id,"role":null}))
            }
            "stop_model" => {
                let model = self.model(ctx, model, body)?;
                self.clear_mark(ctx);
                let stopped = self.owner_for(ctx).and_then(|owner| owner.stop_model(&model.tag));
                EngineRuntime::notify(&self.changed);
                stopped?;
                Ok(plain(format!("{} was unloaded.", model.label)))
            }
            "recover_runtime" => {
                self.clear_mark(ctx);
                let recovered = self.owner_for(ctx).and_then(|owner| owner.recover());
                EngineRuntime::notify(&self.changed);
                recovered?;
                Ok(plain(
                    "The Codevalanche local engine runtime was recovered.".into(),
                ))
            }
            "restart_engine" => {
                let resolved = if body["modelId"].is_string() {
                    match self.model(ctx, model, body) {
                        Ok(model) => Some(model),
                        Err(error) if error.code == "unknown_local_model" => None,
                        Err(error) => return Err(error),
                    }
                } else {
                    None
                };
                let _claim = if let Some(selected) =
                    resolved.as_ref().filter(|m| !holds(&m.tag))
                {
                    let store = model_store(ctx)?;
                    let file = registry::registry_list(&store)
                        .iter()
                        .find(|r| r.tag == selected.tag)
                        .map(|r| r.artifact_path(&store))
                        .unwrap_or_else(|| {
                            transfer::final_model_dir(&store, selected).join(&selected.file)
                        });
                    Some(registry::lock_model_artifact(&store,&file,false).map_err(|_|LocalError::new(409,"codevalanche_managed_model_lifecycle_busy","Another Codevalanche process is still running this model. Close it, or wait for it to exit, before restarting the local engine here."))?)
                } else {
                    None
                };
                // 1.1.70 Astra #11: the engine is actually restarted (its own
                // recover), and the answer reads its state after that, never
                // the one from before; a refused restart is no success.
                self.clear_mark(ctx);
                let restarted = self.owner_for(ctx).and_then(|owner| owner.recover());
                EngineRuntime::notify(&self.changed);
                restarted?;
                let held = self.held();
                Ok(plain(if held["modelReady"] == true {
                    format!(
                        "The Codevalanche local engine was restarted and {} is ready.",
                        held["tag"].as_str().unwrap_or("the model")
                    )
                } else {
                    "The Codevalanche local engine was restarted. Start the model to use it again."
                        .into()
                }))
            }
            "refresh_inference_runtime" => {
                if held["activeRounds"].as_u64().unwrap_or(0) > 0
                    || held["activeRequests"].as_u64().unwrap_or(0) > 0
                {
                    return Err(LocalError::new(
                        409,
                        "codevalanche_managed_model_lifecycle_busy",
                        "The current model is in use.",
                    ));
                }
                self.owner_for(ctx)?.refresh_inference_runtime()?;
                if crate::qualification::packs::resolve_active(ctx, codevalanche_engine_control::windows_packs::LLAMA).is_err()
                {
                    return Err(LocalError::new(
                        412,
                        "codevalanche_llama_server_executable_missing",
                        "The local inference runtime is still not available on this PC.",
                    ));
                }
                Ok(plain(
                    "The local inference runtime is installed and the engine picked it up.".into(),
                ))
            }
            "install_engine" => {
                let env = Self::environment(ctx);
                let path = env
                    .get("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE")
                    .filter(|p| Path::new(p).is_file())
                    .ok_or_else(|| {
                        LocalError::new(
                            503,
                            "codevalanche_local_engine_unreachable",
                            "The bundled native EngineHost executable is unavailable.",
                        )
                    })?;
                storage::read_bytes(Path::new(path), 0)
                    .or_else(|e| {
                        if e == "profile_file_too_large" {
                            Ok(None)
                        } else {
                            Err(e)
                        }
                    })
                    .map_err(|_| {
                        LocalError::new(
                            503,
                            "codevalanche_local_engine_unreachable",
                            "The bundled EngineHost path is redirected.",
                        )
                    })?;
                fs::create_dir_all(ctx.user_data.join("codevalanche-engine")).map_err(|_| {
                    LocalError::new(
                        503,
                        "local_models_unavailable",
                        "The engine directory could not be created.",
                    )
                })?;
                Ok(plain(
                    "Codevalanche Local AI Engine is installed and ready.".into(),
                ))
            }
            "remove" if model_id == "codevalanche-engine" => {
                if let Some(owner) = self.engine_owner() {
                    owner.shutdown();
                }
                let root = ctx.user_data.join("codevalanche-engine");
                storage::read_bytes(&root.join(".path-check"), 1).map_err(|_| {
                    LocalError::new(
                        409,
                        "local_models_unavailable",
                        "The engine directory is redirected.",
                    )
                })?;
                if root.exists() {
                    fs::remove_dir_all(&root).map_err(|_| {
                        LocalError::new(
                            503,
                            "local_models_unavailable",
                            "The engine directory could not be removed.",
                        )
                    })?
                }
                Ok(plain(
                    "Codevalanche Local AI Engine was uninstalled.".into(),
                ))
            }
            "remove" => {
                let model = self.model(ctx, model, body)?;
                if self.download_in_progress(ctx, &model.model_id) {
                    return Err(LocalError::new(409,"model_download_in_progress","A download is running for this model. Pause or cancel it before removing its files."));
                }
                if holds(&model.tag) {
                    return Err(LocalError::new(
                        409,
                        "registry_model_busy",
                        "Unload this model before removing it.",
                    ));
                }
                let store = model_store(ctx)?;
                let target = transfer::final_model_dir(&store, &model);
                let artifact_path = target.join(&model.file);
                let lease = registry::lock_model_artifact(&store, &artifact_path, false)?;
                storage::read_bytes(&target.join("model.json"), 1024 * 1024).map_err(|_| {
                    LocalError::new(
                        409,
                        "local_models_unavailable",
                        "The model directory is redirected.",
                    )
                })?;
                if target.exists() {
                    fs::remove_dir_all(&target).map_err(|_| {
                        LocalError::new(
                            503,
                            "local_models_failed",
                            "The model could not be removed.",
                        )
                    })?
                }
                drop(lease);
                codevalanche_engine_control::artifact_lease::remove_model_lock(
                    &store,
                    &artifact_path,
                );
                let _ = remove_from_browse_register(ctx, &model.model_id);
                Ok(plain(format!(
                    "{} was removed from the local model store.",
                    model.label
                )))
            }
            "pull" | "update" | "resume" | "retry" => {
                let (entry, extras) = self.download_intent(ctx, model, body)?;
                self.download(ctx, entry, action, extras)
            }
            "pause" | "cancel" => {
                let model = self.model(ctx, model, body)?;
                let key = (ctx.user_data.clone(), model.model_id.clone());
                let mut writer = None;
                if let Some(job) = self.jobs.lock().map_err(download_busy)?.get(&key) {
                    if action == "pause" {
                        job.control.pause.store(true, Ordering::Release)
                    } else {
                        job.control.cancel.store(true, Ordering::Release)
                    }
                    if let Ok(mut value) = job.value.lock() {
                        job_owner::mark_control(&mut value, action == "cancel", ctx.now_ms)
                    }
                    writer = Some(Arc::clone(&job.active));
                }
                if action == "cancel" {
                    // COR-L (owner, 5 Dec): Cancel means gone. Wait for the
                    // writer to stop, then drop every staged part and the
                    // discovery register entry, so neither a later look nor a
                    // restart brings the download back as paused.
                    if let Some(writer) = writer {
                        let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
                        while writer.load(Ordering::Acquire) > 0 && std::time::Instant::now() < until {
                            std::thread::sleep(std::time::Duration::from_millis(10));
                        }
                    }
                    let restarted = self.jobs.lock().ok().and_then(|jobs| {
                        jobs.get(&key).and_then(|job| job.value.lock().ok().map(|v| {
                            ["queued", "running"].contains(&v["status"].as_str().unwrap_or(""))
                        }))
                    });
                    if restarted != Some(true) {
                        discard_canceled_download(ctx, &model)?;
                    }
                }
                Ok(plain(format!(
                    "{} download {}.",
                    model.label,
                    if action == "pause" {
                        "paused"
                    } else {
                        "canceled"
                    }
                )))
            }
            "install_browse_model" => {
                let spec = browse::resolve_spec(Some(ctx), &body["artifact"], ctx.now_ms)?;
                let entry = browse_entry(&spec)?;
                let extras = browse_extras(&spec);
                update_browse_register(ctx, &entry.model_id, Some(spec))?;
                self.download(ctx, entry, action, Some(extras))
            }
            _ => Err(LocalError::new(
                400,
                "local_models_invalid",
                "Unsupported Local AI action.",
            )),
        }
    }
}
impl Drop for EngineRuntime {
    fn drop(&mut self) {
        if let Ok(jobs) = self.jobs.lock() {
            for job in jobs.values() {
                job.control.cancel.store(true, Ordering::Release)
            }
        }
    }
}
/// Jobs live only in memory, so after a restart a paused download had no card
/// and no Resume. The partial file on disk is the truth: catalog AND Discover
/// (`hf-*`) models with `.part` files and no job get a paused job back, while
/// empty or orphaned `.staging/*` directories and stale `.locks/` are cleaned.
fn seed_paused_from_partials(ctx: &Context, jobs: &mut BTreeMap<(PathBuf, String), Job>) {
    let (Ok(store), Ok(catalog)) = (model_store(ctx), load_catalog()) else { return };
    let mut entries = catalog;
    let mut known_ids: std::collections::BTreeSet<String> =
        entries.iter().map(|e| e.id.clone()).collect();
    if let Ok(Some(register)) = storage::read_json(&ctx.user_data.join(browse_installs::FILE)) {
        if register["format"] == browse_installs::FORMAT {
            if let Some(installs) = register["installs"].as_array() {
                for spec in installs {
                    if let Ok(entry) = browse_entry(spec) {
                        known_ids.insert(entry.id.clone());
                        if !entries.iter().any(|e| e.model_id == entry.model_id) {
                            entries.push(entry);
                        }
                    }
                }
            }
        }
    }
    for entry in &entries {
        let key = (ctx.user_data.clone(), entry.model_id.clone());
        if jobs.contains_key(&key) || entry.sha256.len() != 64 {
            continue;
        }
        let installed = transfer::final_model_dir(&store, entry)
            .join("model.json")
            .is_file();
        let first = transfer::staging_partial_path(&store, entry);
        let mut part_files: Vec<(PathBuf, u64)> = vec![(first.clone(), entry.size_bytes)];
        for extra in &entry.extra_parts {
            part_files.push((
                first.with_file_name(format!("{}.part", extra.sha256)),
                extra.size_bytes,
            ));
        }
        if installed {
            for (partial, _) in &part_files {
                let _ = fs::remove_file(partial);
            }
            if let Some(dir) = first.parent() {
                let _ = fs::remove_dir(dir);
            }
            continue;
        }
        let mut done: u64 = 0;
        let mut any_partial = false;
        for (partial, expected_size) in &part_files {
            if let Ok(meta) = fs::metadata(partial) {
                if meta.is_file() && meta.len() > 0 && (*expected_size == 0 || meta.len() <= *expected_size) {
                    done = done.saturating_add(meta.len());
                    any_partial = true;
                }
            }
        }
        let total = entry.total_size_bytes();
        if !any_partial || done == 0 || (total > 0 && done >= total && entry.extra_parts.is_empty()) {
            continue;
        }
        let mut value = job_owner::queued(entry, "pull", None, ctx.now_ms);
        value["completedBytes"] = json!(done);
        if total > 0 {
            value["totalBytes"] = json!(total);
            value["percent"] = json!(((done as f64 / total as f64) * 100.).floor().clamp(0., 99.) as u64);
        }
        job_owner::mark_control(&mut value, false, ctx.now_ms);
        jobs.insert(
            key,
            Job {
                value: Arc::new(Mutex::new(value)),
                control: TransferControl::new(),
                order: next_job_order(),
                active: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            },
        );
    }
    let any_active_download = jobs.iter().any(|((ud, _), job)| {
        ud == &ctx.user_data
            && (job.active.load(Ordering::Acquire) > 0
                || job.value.lock().ok().is_some_and(|v| {
                    matches!(v["status"].as_str(), Some("queued" | "running"))
                }))
    });
    if !any_active_download {
        cleanup_orphaned_staging(&store, &known_ids);
        codevalanche_engine_control::artifact_lease::prune_unused_model_locks(&store);
    }
}

fn cleanup_orphaned_staging(store: &Path, known_ids: &std::collections::BTreeSet<String>) {
    let staging_root = store.join(".staging");
    let Ok(entries) = fs::read_dir(&staging_root) else {
        return;
    };
    for dir_entry in entries.flatten() {
        let path = dir_entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with("hf-") && !known_ids.contains(name) {
            if let Ok(files) = fs::read_dir(&path) {
                for file in files.flatten() {
                    if file.file_name().to_string_lossy().ends_with(".part") {
                        let _ = fs::remove_file(file.path());
                    }
                }
            }
        }
        // Only removes the folder if it is now empty (quarantined files stay intact).
        let _ = fs::remove_dir(&path);
    }
}

fn remove_from_browse_register(ctx: &Context, model_id: &str) -> Result<(), LocalError> {
    update_browse_register(ctx, model_id, None)
}

fn update_browse_register(ctx: &Context, model_id: &str, install: Option<Value>) -> Result<(), LocalError> {
    let path = browse_installs::path(&ctx.user_data);
    let corrupt = |message| LocalError::new(409, "local_models_corrupt", message);
    // Cleanup tolerates missing or corrupt data. Installation refuses to overwrite corrupt data.
    let mut register = match storage::read_json(&path) {
        Ok(Some(value)) => value,
        _ if install.is_none() => return Ok(()),
        Ok(None) => json!({"format": browse_installs::FORMAT, "installs": []}),
        Err(_) => return Err(corrupt("The discovered model register is unreadable.")),
    };
    let supported = register["format"] == browse_installs::FORMAT;
    let installs = match (supported, register.get_mut("installs")) {
        (true, Some(Value::Array(items))) => items,
        _ if install.is_none() => return Ok(()),
        _ => return Err(corrupt("The discovered model register has an unsupported format.")),
    };
    let before = installs.len();
    installs.retain(|spec| spec["modelId"] != model_id);
    if let Some(spec) = install {
        installs.push(spec);
    } else if installs.len() == before {
        return Ok(());
    }
    storage::write_json_atomic(&path, &register).map_err(|_| {
        LocalError::new(
            409,
            "local_models_unavailable",
            "The discovered model register could not be saved.",
        )
    })
}
/// What a canceled download leaves behind, removed: the staged `.part` of
/// every part of the artifact (a split set stages each part on its own), the
/// staging folder when that empties it, and, for a discovered model that is
/// not installed, its entry in the discovery register. The register is what
/// resume and retry re-read; a staged part is what a restart seeds a paused
/// card from.
fn discard_canceled_download(ctx: &Context, entry: &CatalogEntry) -> Result<(), LocalError> {
    let store = model_store(ctx)?;
    let first = transfer::staging_partial_path(&store, entry);
    let mut partials = vec![first.clone()];
    partials.extend(
        entry
            .extra_parts
            .iter()
            .map(|part| first.with_file_name(format!("{}.part", part.sha256))),
    );
    for partial in &partials {
        if let Err(error) = fs::remove_file(partial) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(LocalError::new(
                    409,
                    "local_models_unavailable",
                    "The canceled download's partial file could not be removed.",
                ));
            }
        }
    }
    if let Some(staging) = first.parent() {
        // Only an empty folder goes; a quarantined copy stays where it was.
        let _ = fs::remove_dir(staging);
    }
    let installed = transfer::final_model_dir(&store, entry).join("model.json").is_file();
    if installed {
        return Ok(());
    }
    remove_from_browse_register(ctx, &entry.model_id)
}
fn browse_extras(spec: &Value) -> Value {
    json!({
        "source": "discovery",
        "sourceUrl": spec["url"],
        "sourceRevision": spec["revision"],
        "license": spec["licenseId"],
        "emitsReasoningChannel": spec["emitsReasoningChannel"],
    })
}

fn browse_entry(spec: &Value) -> Result<CatalogEntry, LocalError> {
    let incomplete = || {
        LocalError::new(
            400,
            "local_models_invalid",
            "The discovered artifact coordinates are incomplete.",
        )
    };
    let field = |key: &str| spec[key].as_str().map(str::to_owned).ok_or_else(incomplete);
    Ok(CatalogEntry {
        id: field("id")?,
        tag: field("tag")?,
        label: field("displayName")?,
        repo: field("repoId")?,
        file: field("localFile")?,
        quant: field("quant")?,
        size_bytes: spec["firstSizeBytes"].as_u64().ok_or_else(|| {
            LocalError::new(400, "browse_size_invalid", "The artifact size is invalid.")
        })?,
        sha256: field("sha256")?,
        download_url: field("url")?,
        architecture_runnable: true,
        model_id: field("modelId")?,
        chat_template: None,
        // Bug 11: a split GGUF set's further parts, as `artifact_spec` checked them.
        extra_parts: super::browse_parts::extra_parts(spec).ok_or_else(incomplete)?,
    })
}

/// One transfer card's visible state.
fn transfer_shown(value: &Value) -> String {
    format!(
        "{}|{}|{}|{}|{}",
        value["id"], value["status"], value["percent"], value["completedBytes"], value["error"]
    )
}

/// Tells the models list when the one engine goes up or down, or switches
/// model (the engine unloads an idle model on its own). Reads the engine's
/// status every two seconds while this owner lives; an engine that is not
/// running answers without a request.
///
/// The same look also tells whoever asked through `on_state_change` when a transfer moved (status
/// or bytes) or the engine did: one look every two seconds here, instead of one request every five
/// from each open Local AI screen.
fn watch(owner: std::sync::Weak<EngineRuntime>) {
    std::thread::spawn(move || {
        let mut last = String::new();
        let mut last_shown = String::new();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(2));
            let Some(owner) = owner.upgrade() else {
                break;
            };
            let held = owner.held();
            let state = format!("{}|{}", held["status"], held["tag"]);
            let shown = format!("{state}|{}|{}", held["error"], owner.transfers_shown());
            if state != last {
                if !last.is_empty() {
                    EngineRuntime::notify(&owner.changed);
                }
                last = state;
            }
            if shown != last_shown {
                if !last_shown.is_empty() {
                    EngineRuntime::notify(&owner.told);
                }
                last_shown = shown;
            }
        }
    });
}

#[cfg(test)]
#[path = "engine_state_change_tests.rs"]
mod state_change_tests;

#[cfg(test)]
#[path = "engine_staging_cleanup_tests.rs"]
mod staging_and_browse_cleanup_tests;

#[cfg(test)]
#[path = "engine_download_tests.rs"]
mod download_tests;

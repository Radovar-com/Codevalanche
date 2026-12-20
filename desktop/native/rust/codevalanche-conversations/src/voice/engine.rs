//! Speech model host. Observation is separate from explicit process/model work.
use super::{
    catalog, fs, transport, CloudKeys, CloudResolution, TargetResolution, VoiceConfig, VoiceOwners,
};
use crate::{
    http::{Request, Response},
    Context, Error, Result,
};
use codevalanche_voice::transcription::Target;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    time::Duration,
};
#[path = "engine_jobs.rs"]
mod jobs;
#[path = "model_lock.rs"]
mod model_lock;
#[path = "model_store.rs"]
pub mod models;
#[path = "process.rs"]
pub mod process;
#[path = "engine_routes.rs"]
mod routes;

/// The one cloud provider a fallback was accepted for (24 Nov 2026). The
/// warning before the first use names who receives the voice, so a key added
/// later for another provider does not take it. `None` is the Settings
/// switch's own stated order: Groq first, then OpenAI.
pub(super) fn cloud_recipient(raw: &Value) -> Option<&'static str> {
    match raw.as_str().map(str::trim) {
        Some("groq") => Some("groq"),
        Some("openai") => Some("openai"),
        _ => None,
    }
}
#[derive(Clone)]
pub struct EngineOptions {
    pub base_environment: BTreeMap<String, String>,
    pub logical_processors: usize,
    pub machine_id: String,
    pub readiness_timeout_ms: u64,
    pub poll_ms: u64,
    pub stop_timeout_ms: u64,
    pub vad_model: Option<PathBuf>,
    pub gpu_backend: Option<PathBuf>,
    pub on_event: Option<Arc<dyn Fn(&Value) + Send + Sync>>,
    pub disk_free: Option<Arc<dyn Fn(&Path) -> Result<u64> + Send + Sync>>,
    pub download_urls: BTreeMap<String, String>,
}
impl Default for EngineOptions {
    fn default() -> Self {
        Self {
            base_environment: BTreeMap::new(),
            logical_processors: std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(2),
            machine_id: String::new(),
            readiness_timeout_ms: 60000,
            poll_ms: 150,
            stop_timeout_ms: 5000,
            vad_model: None,
            gpu_backend: None,
            on_event: None,
            disk_free: None,
            download_urls: BTreeMap::new(),
        }
    }
}
pub(super) fn refusal(code: &str, message: impl Into<String>) -> Error {
    let status = match code {
        "unknown-model" | "not-installed" => 404,
        "digest-uncaptured" | "install-busy" | "canceled" | "engine-busy" => 409,
        "insufficient-disk-space" => 507,
        "engine-unavailable" => 503,
        _ => 500,
    };
    Error::new(status, code, message)
}
pub(super) fn is_install_refusal(code: &str) -> bool {
    [
        "unknown-model",
        "digest-uncaptured",
        "install-busy",
        "disk-space-unknown",
        "insufficient-disk-space",
        "staging-invalid",
        "artifact-invalid",
        "digest-mismatch",
        "size-mismatch",
        "transfer-failed",
        "not-installed",
        "canceled",
        "engine-unavailable",
        "engine-start-failed",
        "engine-busy",
    ]
    .contains(&code)
}
pub(super) fn number(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n.abs() <= 9007199254740991.0 {
        json!(n as i64)
    } else {
        json!(n)
    }
}
#[derive(Default)]
struct LeaseLedger {
    records: BTreeMap<String, (String, i64)>,
    last_activity: Option<i64>,
}
pub struct EngineLease {
    ledger: Arc<Mutex<LeaseLedger>>,
    id: String,
    clock: super::Clock,
    released: AtomicBool,
}
impl EngineLease {
    pub fn release_at(&self, at: i64) {
        if !self.released.swap(true, Ordering::AcqRel) {
            let mut ledger = self.ledger.lock().unwrap_or_else(|e| e.into_inner());
            ledger.records.remove(&self.id);
            ledger.last_activity = Some(at);
        }
    }
}
impl Drop for EngineLease {
    fn drop(&mut self) {
        self.release_at((self.clock)());
    }
}
struct Inner {
    pub config: Arc<VoiceConfig>,
    pub models: models::ModelStore,
    pub process: process::ProcessHost,
    pub jobs: Mutex<jobs::Jobs>,
    leases: Arc<Mutex<LeaseLedger>>,
    lifecycle: Mutex<Lifecycle>,
    drained: Condvar,
}
#[derive(Default)]
struct Lifecycle {
    retired: bool,
    generation: u64,
    next_id: u64,
    starting: Option<u64>,
    operations: BTreeMap<u64, Arc<AtomicBool>>,
}
struct Operation {
    inner: Arc<Inner>,
    id: u64,
    generation: u64,
    cancel: Arc<AtomicBool>,
}
impl Drop for Operation {
    fn drop(&mut self) {
        let mut state = self
            .inner
            .lifecycle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        state.operations.remove(&self.id);
        if state.starting == Some(self.id) {
            state.starting = None;
        }
        self.inner.drained.notify_all();
    }
}
fn retired_error() -> Error {
    Error::new(
        503,
        "native_host_stopped",
        "Native conversation services have stopped.",
    )
}
#[derive(Clone)]
pub struct EngineHost {
    inner: Arc<Inner>,
}
#[derive(Clone)]
pub enum Residency {
    Running(process::Running),
    External(Target),
    Startable {
        model_id: String,
        model_path: PathBuf,
        executable: PathBuf,
    },
    Refused {
        code: String,
        message: String,
    },
}
impl EngineHost {
    pub fn new(config: Arc<VoiceConfig>) -> Self {
        Self {
            inner: Arc::new(Inner {
                models: models::ModelStore::new(config.model_root.clone(), config.variants.clone()),
                process: process::ProcessHost::new(config.clone()),
                config,
                jobs: Mutex::new(jobs::Jobs::default()),
                leases: Arc::new(Mutex::new(LeaseLedger::default())),
                lifecycle: Mutex::new(Lifecycle::default()),
                drained: Condvar::new(),
            }),
        }
    }
    pub fn is_disposed(&self) -> bool {
        self.inner
            .lifecycle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retired
    }
    fn check_live(&self) -> Result<()> {
        if self.is_disposed() {
            Err(retired_error())
        } else {
            Ok(())
        }
    }
    fn admit(&self) -> Result<Operation> {
        self.admit_child(None)
    }
    fn admit_child(&self, parent: Option<&Operation>) -> Result<Operation> {
        let mut state = self
            .inner
            .lifecycle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.retired {
            return Err(retired_error());
        }
        if let Some(parent) = parent {
            if !Arc::ptr_eq(&self.inner, &parent.inner) || parent.generation != state.generation {
                return Err(retired_error());
            }
            if parent.cancel.load(Ordering::Acquire) {
                return Err(refusal(
                    "canceled",
                    "The speech engine operation was canceled.",
                ));
            }
        }
        state.next_id += 1;
        let id = state.next_id;
        let cancel = parent
            .map(|p| p.cancel.clone())
            .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
        state.operations.insert(id, cancel.clone());
        Ok(Operation {
            inner: self.inner.clone(),
            id,
            generation: state.generation,
            cancel,
        })
    }
    fn begin_start(&self, caller: &AtomicBool) -> Result<(Operation, bool)> {
        let operation = self.admit()?;
        let mut state = self
            .inner
            .lifecycle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut waited = false;
        loop {
            if state.retired || operation.generation != state.generation {
                drop(state);
                return Err(retired_error());
            }
            if caller.load(Ordering::Acquire) || operation.cancel.load(Ordering::Acquire) {
                drop(state);
                return Err(refusal("canceled", "The speech engine start was canceled."));
            }
            if state.starting.is_none() {
                state.starting = Some(operation.id);
                drop(state);
                return Ok((operation, waited));
            }
            waited = true;
            state = self
                .inner
                .drained
                .wait_timeout(state, Duration::from_millis(20))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
    fn select_live(&self, id: &str, parent: &Operation) -> Result<()> {
        let now = self.now();
        // Register publication under the retirement guard, then perform its
        // filesystem work without holding that guard. Disposal drains this ticket.
        let _publication = self.admit_child(Some(parent))?;
        self.inner.models.select(id, &now)
    }
    /// Permanently close admission, cancel/drain jobs and starts, then retire the
    /// owned child. A dictation lease is a retryable cleanup refusal.
    pub fn dispose(&self) -> Result<()> {
        {
            let mut state = self
                .inner
                .lifecycle
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if !state.retired {
                state.retired = true;
                state.generation += 1;
            }
            for signal in state.operations.values() {
                signal.store(true, Ordering::Release);
            }
            self.inner.drained.notify_all();
        }
        let startup_stop = self.inner.process.retire();
        {
            let mut state = self
                .inner
                .lifecycle
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            while !state.operations.is_empty() {
                state = self
                    .inner
                    .drained
                    .wait(state)
                    .unwrap_or_else(|e| e.into_inner());
            }
        }
        let stopped = self.stop(false);
        startup_stop.and(stopped)
    }
    pub fn lease(&self) -> EngineLease {
        self.lease_at("dictation", (self.inner.config.clock)(), 300000)
    }
    pub fn lease_at(&self, holder: &str, now: i64, expires: i64) -> EngineLease {
        let id = uuid::Uuid::new_v4().to_string();
        let state = self
            .inner
            .lifecycle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.retired {
            return EngineLease {
                ledger: self.inner.leases.clone(),
                id,
                clock: self.inner.config.clock.clone(),
                released: AtomicBool::new(true),
            };
        }
        let mut l = self.inner.leases.lock().unwrap_or_else(|e| e.into_inner());
        l.records.retain(|_, (_, expiry)| *expiry > now);
        l.records.insert(
            id.clone(),
            (holder.into(), now.saturating_add(expires.max(1))),
        );
        EngineLease {
            ledger: self.inner.leases.clone(),
            id,
            clock: self.inner.config.clock.clone(),
            released: AtomicBool::new(false),
        }
    }
    pub fn lease_count(&self, now: i64) -> usize {
        let mut l = self.inner.leases.lock().unwrap_or_else(|e| e.into_inner());
        l.records.retain(|_, (_, expiry)| *expiry > now);
        l.records.len()
    }
    pub fn last_activity_at(&self) -> Option<i64> {
        self.inner
            .leases
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_activity
    }
    pub fn process_count(&self) -> usize {
        usize::from(self.inner.process.running().is_some())
    }
    pub fn stop(&self, ignore_leases: bool) -> Result<()> {
        if !ignore_leases && self.lease_count((self.inner.config.clock)()) > 0 {
            return Err(refusal(
                "engine-busy",
                "The speech engine is in use right now. It will unload when the work finishes.",
            ));
        }
        self.inner.process.stop()?;
        Ok(())
    }
    pub fn stop_if_idle(&self, idle_ms: i64, now: i64) -> Result<&'static str> {
        if idle_ms <= 0 {
            return Ok("disabled");
        }
        if self.lease_count(now) > 0 {
            return Ok("busy");
        }
        if self.inner.process.running().is_none() {
            return Ok("not-running");
        }
        if self
            .last_activity_at()
            .is_some_and(|last| now.saturating_sub(last) < idle_ms)
        {
            return Ok("not-idle");
        }
        if self.lease_count(now) > 0 {
            return Ok("busy");
        }
        self.stop(false)?;
        Ok("stopped")
    }
    pub fn inspect(&self, requested: Option<&str>) -> Result<Residency> {
        self.check_live()?;
        if let Some(running) = self.inner.process.running() {
            return Ok(Residency::Running(running));
        }
        if let Some(target) = &self.inner.config.operator_target {
            return Ok(Residency::External(target.clone()));
        }
        let model = requested
            .map(String::from)
            .or(self.inner.models.selected()?);
        let Some(model) = model else {
            return Ok(Residency::Refused{code:"no-model".into(),message:"No speech model is installed yet. Download one in Settings to dictate offline and for free.".into()});
        };
        let Some(model_path) = self.inner.models.artifact(&model)? else {
            return Ok(Residency::Refused {
                code: "no-model".into(),
                message: format!("The speech model \"{model}\" is not installed on this machine."),
            });
        };
        match self.inner.process.executable() {
            Ok(executable) => Ok(Residency::Startable {
                model_id: model,
                model_path,
                executable,
            }),
            Err(e) => Ok(Residency::Refused {
                code: "no-binary".into(),
                message: e.message,
            }),
        }
    }
    pub fn ensure_running(
        &self,
        requested: Option<&str>,
        cancel: &AtomicBool,
    ) -> Result<Residency> {
        let (operation, waited) = self.begin_start(cancel)?;
        if waited {
            if let Some(r) = self.inner.process.running() {
                if requested.is_some_and(|id| id != r.model_id) {
                    return Err(refusal("engine-start-failed","Another speech model was loading. Try selecting the requested model again."));
                }
            }
        }
        let residency = self.inspect(requested)?;
        if let Residency::Startable {
            model_id,
            model_path,
            executable,
        } = residency
        {
            let _lease = self.lease_at(
                "start",
                (self.inner.config.clock)(),
                ((self.inner.config.engine_options.readiness_timeout_ms
                    + self.inner.config.engine_options.stop_timeout_ms)
                    .saturating_mul(3)
                    .saturating_add(65000))
                .min(i64::MAX as u64) as i64,
            );
            let _startup = self.admit_child(Some(&operation))?;
            let started = self
                .inner
                .process
                .start(&executable, &model_path, &model_id, cancel)
                .map(Residency::Running)
                .map_err(|e| refusal("engine-start-failed", e.message));
            self.check_live()?;
            return started;
        }
        Ok(residency)
    }
    fn label(&self, id: &str) -> String {
        self.inner
            .config
            .variants
            .iter()
            .find(|v| v.id == id)
            .map(|v| v.label.clone())
            .unwrap_or_else(|| id.into())
    }
    pub fn local_status(&self, provider_available: bool) -> Result<Value> {
        let operation = self.admit()?;
        let installed = self.inner.models.installed()?;
        let jobs = {
            let live = self.inner.jobs.lock().unwrap_or_else(|e| e.into_inner());
            let mut rows = live.project();
            rows.extend(self.inner.models.staged_jobs(&live.ids())?);
            rows
        };
        let residency = self.inspect(None)?;
        let mut selected = self.inner.models.selected()?;
        if selected.is_none() {
            selected = match &residency {
                Residency::Running(r) => Some(r.model_id.clone()),
                _ => installed
                    .iter()
                    .find(|m| {
                        self.inner
                            .config
                            .variants
                            .iter()
                            .any(|v| v.id == m.model_id && v.recommended)
                    })
                    .or(installed.first())
                    .map(|m| m.model_id.clone()),
            };
            if let (Some(id), Residency::Running(r)) = (&selected, &residency) {
                if id == &r.model_id {
                    let _ = self.select_live(id, &operation);
                }
            }
        }
        let mut value = json!({"ok":true,"variants":self.inner.config.variants,"installed":installed,"jobs":jobs,"providerRouteAvailable":provider_available,"localEngineResidency":"not-installed","selectedModelId":selected});
        let (available,label,kind,reason,active,state)=match residency{Residency::Running(r)=>(true,Some(format!("Local · Whisper ({})",self.label(&r.model_id))),Some("local"),None,Some(r.model_id),"running"),Residency::External(_)=>(true,Some("Local · Whisper".into()),Some("local"),None,None,"external"),Residency::Startable{model_id,..}=>(true,Some(format!("Local · Whisper ({}) · stopped",self.label(&model_id))),Some("local"),Some(format!("The speech model ({}) is installed and the engine is stopped. Dictation starts it, which makes the first phrase slower; start it now to avoid that wait.",self.label(&model_id))),None,"installed-stopped"),Residency::Refused{code,message}=>(provider_available,provider_available.then(||"Provider · your own API key".into()),provider_available.then_some("provider"),Some(if code=="no-binary"||self.inner.config.variants.iter().any(|v|v.digest_status=="captured"&&v.sha256.is_some()){message}else{"This engine has no verified checksum yet, so Codevalanche will not download it. Run scripts/capture-codevalanche-voice-model-digests.mjs.".into()}),None,if code=="no-binary"{"no-binary"}else{"not-installed"})};
        value["available"] = json!(available);
        value["engineLabel"] = json!(label);
        value["engineKind"] = json!(kind);
        value["unavailableReason"] = json!(reason);
        value["activeModelId"] = json!(active);
        value["localEngineResidency"] = json!(state);
        Ok(value)
    }
    pub fn resolve(
        &self,
        ctx: &Context,
        selection: &Value,
        start_stopped: bool,
        cancel: &AtomicBool,
        owners: &VoiceOwners<'_>,
    ) -> Result<TargetResolution> {
        let _operation = self.admit()?;
        let (route, fallback) = routes::selection(selection);
        let to = cloud_recipient(&selection["cloudFallbackTo"]);
        let model = selection["modelId"].as_str().unwrap_or("");
        if route != "local" {
            return self.cloud(ctx, &route, model, owners);
        }
        let local = self.local_target(start_stopped, cancel)?;
        let selected = matches!(&local, TargetResolution::Unavailable { selected: true, .. });
        if matches!(local, TargetResolution::Available { .. }) || !fallback || selected {
            return Ok(local);
        }
        let keys = owners
            .cloud
            .map(|o| o.keys(ctx))
            .transpose()?
            .unwrap_or_default();
        // An acceptance that named one provider reaches that provider only.
        if keys.groq && to != Some("openai") {
            return self.cloud(ctx, "groq", model, owners);
        }
        if keys.openai && to != Some("groq") {
            let openai = self.cloud(ctx, "openai", model, owners)?;
            if matches!(openai, TargetResolution::Available { .. }) {
                return Ok(openai);
            }
        }
        Ok(local)
    }
    fn cloud(
        &self,
        ctx: &Context,
        route: &str,
        model: &str,
        owners: &VoiceOwners<'_>,
    ) -> Result<TargetResolution> {
        let owner = owners.cloud.ok_or_else(|| {
            Error::new(
                503,
                "voice_cloud_owner_unbound",
                "The native cloud transcription owner is unavailable.",
            )
        })?;
        Ok(match owner.resolve(ctx, route, model)? {
            CloudResolution::Available {
                target,
                provider_id,
            } => TargetResolution::Available {
                target,
                engine: "provider".into(),
                provider_id: Some(provider_id),
            },
            CloudResolution::Unavailable { code, message } => TargetResolution::Unavailable {
                code: Some(code),
                message,
                starts_on_demand: None,
                selected: false,
            },
        })
    }
    fn local_target(&self, start: bool, cancel: &AtomicBool) -> Result<TargetResolution> {
        if let Some(r) = self.inner.process.running() {
            return Ok(self.running_target(r));
        }
        let invalid_operator = if let Some(t) = &self.inner.config.operator_target {
            match process::validate_operator(&t.base_url) {
                Ok(()) => {
                    return Ok(TargetResolution::Available {
                        target: t.clone(),
                        engine: "local".into(),
                        provider_id: None,
                    })
                }
                Err(error) => Some(error.message),
            }
        } else {
            None
        };
        let selected = self.inner.models.selected()?;
        let Some(model) = selected else {
            return Ok(TargetResolution::Unavailable{code:Some("no-local-engine".into()),message:"No local speech engine is selected. Choose one in Settings to dictate for free.".into(),starts_on_demand:None,selected:false});
        };
        if !start {
            let residency = self.inspect(Some(&model))?;
            return Ok(match residency{
                Residency::Startable{model_id,..}=>TargetResolution::Unavailable{code:None,message:"The local speech engine is installed and stopped; dictation will start it.".into(),starts_on_demand:Some((model_id.clone(),format!("Local · Whisper ({})",self.label(&model_id)))),selected:true},
                Residency::Refused{message,..}=>TargetResolution::Unavailable{code:Some("local-engine-failed".into()),message,starts_on_demand:None,selected:true},
                _=>TargetResolution::Unavailable{code:Some("local-engine-failed".into()),message:invalid_operator.unwrap_or_else(||"No local speech engine is running and no speech endpoint is configured on this machine.".into()),starts_on_demand:None,selected:true}
            });
        }
        match self.ensure_running(Some(&model), cancel) {
            Ok(Residency::Running(r)) => Ok(self.running_target(r)),
            Ok(Residency::External(_))=>Ok(TargetResolution::Unavailable{code:Some("local-engine-failed".into()),message:invalid_operator.unwrap_or_else(||"No local speech engine is running and no speech endpoint is configured on this machine.".into()),starts_on_demand:None,selected:true}),
            Ok(Residency::Refused { message, .. }) | Err(Error { message, .. }) => {
                Ok(TargetResolution::Unavailable {
                    code: Some("local-engine-failed".into()),
                    message,
                    starts_on_demand: None,
                    selected: true,
                })
            }
            _ => Err(refusal(
                "engine-start-failed",
                "The speech engine stopped while its state was being read. Try again.",
            )),
        }
    }
    fn running_target(&self, r: process::Running) -> TargetResolution {
        TargetResolution::Available {
            target: Target {
                base_url: r.base_url,
                model: "whisper-1".into(),
                api_key: None,
                label: format!("Local · Whisper ({})", self.label(&r.model_id)),
                timeout_ms: None,
            },
            engine: "local".into(),
            provider_id: None,
        }
    }
    pub fn effective_status_with_start(
        &self,
        ctx: &Context,
        selection: &Value,
        start_stopped: bool,
        cancel: &AtomicBool,
        owners: &VoiceOwners<'_>,
    ) -> Result<Value> {
        let _operation = self.admit()?;
        let keys = owners
            .cloud
            .map(|o| o.keys(ctx))
            .transpose()?
            .unwrap_or(CloudKeys::default());
        let mut value = self.local_status(keys.openai)?;
        let local = json!({"available":value["engineKind"]=="local"&&value["available"]==true,"label":if value["engineKind"]=="local"{value["engineLabel"].clone()}else{Value::Null},"reason":if value["engineKind"]=="local"{Value::Null}else{value["unavailableReason"].clone()}});
        let outcome = self.resolve(ctx, selection, start_stopped, cancel, owners)?;
        match outcome {
            TargetResolution::Available {
                target,
                engine,
                provider_id,
            } => {
                value["available"] = json!(true);
                value["engineKind"] = json!(engine);
                value["engineLabel"] = json!(target.label);
                value["unavailableReason"] = Value::Null;
                value["unavailableCode"] = Value::Null;
                value["destination"] = json!(if engine == "local" {
                    Some("local".into())
                } else {
                    provider_id.filter(|p| p == "groq" || p == "openai")
                });
            }
            TargetResolution::Unavailable {
                code,
                message,
                starts_on_demand,
                ..
            } => {
                value["available"] = json!(starts_on_demand.is_some());
                value["engineKind"] = json!(starts_on_demand.as_ref().map(|_| "local"));
                value["engineLabel"] = json!(starts_on_demand
                    .as_ref()
                    .map(|(_, label)| format!("{label} · stopped")));
                if starts_on_demand.is_none() {
                    value["unavailableReason"] = json!(message);
                }
                value["unavailableCode"] = json!(if starts_on_demand.is_some() {
                    None
                } else {
                    code
                });
                value["destination"] = json!(starts_on_demand.map(|_| "local"));
            }
        }
        value["localEngine"] = local;
        value["providerRouteAvailable"] = json!(keys.groq || keys.openai);
        value["cloudKeys"] = json!({"groq":keys.groq,"openai":keys.openai});
        Ok(value)
    }
    pub fn handle(
        &self,
        ctx: &Context,
        request: &Request<'_>,
        cancel: &AtomicBool,
        owners: &VoiceOwners<'_>,
    ) -> Result<Response> {
        let operation = self.admit()?;
        routes::handle(self, ctx, request, cancel, owners, &operation)
    }
    pub(super) fn now(&self) -> String {
        chrono::DateTime::from_timestamp_millis((self.inner.config.clock)())
            .unwrap_or_default()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }
    pub(super) fn event(&self, v: &Value) {
        if let Some(log) = &self.inner.config.engine_options.on_event {
            log(v)
        } else {
            eprintln!("{v}")
        }
    }
}

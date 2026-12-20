//! `codevalancheAndroidService.ts`: the registry of private devices (one per
//! tenant, user, workspace and conversation) and what each one answers to the
//! route. The installer is behind [`Installer`]; the machine behind [`Deps`].
use super::{
    contracts::{Binding, Failure, Result, Sdk, Status},
    deps::{Cancel, Deps, Env},
    runtime::{Config, Runtime},
    sdk::{self, DetectOptions},
};
use crate::ordered::Json;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
};

/// A plan Node's `fetchAndroidInstallPlan` made: its JSON and the three things the service reads.
#[derive(Clone, Debug)]
pub struct Plan {
    pub id: String,
    pub licences: Vec<String>,
    pub download_bytes: u64,
    pub json: Json,
}

pub struct Acceptance {
    pub plan_id: String,
    pub accepted: bool,
    pub licences: Vec<String>,
}

pub trait Installer: Send + Sync {
    fn plan(&self, sdk_directory: &Path, cancel: Option<&Cancel>) -> Result<Plan>;
    /// `installAndroidPackages`; `progress(step, downloaded, total)`.
    fn install(&self, plan: &Plan, acceptance: &Acceptance, progress: &dyn Fn(&str, u64, u64), cancel: &Cancel) -> Result<()>;
}

pub trait Host: Send + Sync {
    /// `getCodevalancheWorkspace(workspaceId).rootDir`.
    fn workspace_root(&self, tenant_id: &str, user_id: &str, workspace_id: &str) -> Option<String>;
    fn now_ms(&self) -> u64;
}

pub struct ServiceConfig {
    /// `<profile>/android`
    pub root: PathBuf,
    /// `process.env` (the SDK roots) and what `androidChildEnvironment` makes of it.
    pub env: HashMap<String, String>,
    pub base_env: Env,
    pub home: PathBuf,
    pub windows: bool,
    pub arm64: bool,
}

struct EntryState {
    sdk: Option<Sdk>,
    plan: Option<Plan>,
    progress: Option<Status>,
    installing: bool,
    abort: Option<Cancel>,
    used: u64,
    seq: u64,
    agent_until: u64,
    agent_calls: u64,
    /// How many times an agent reached this device (its tool, any action); the Studio opens the
    /// pane when it grows.
    agent_seq: u64,
}

struct Entry {
    runtime: Arc<Runtime>,
    state: Mutex<EntryState>,
    install_done: Condvar,
}

pub struct Service {
    deps: Arc<dyn Deps>,
    installer: Arc<dyn Installer>,
    host: Arc<dyn Host>,
    config: ServiceConfig,
    devices: Mutex<HashMap<String, Arc<Entry>>>,
    installing: AtomicBool,
    sequence: AtomicU64,
    /// `is_mobile_project` per folder, read again after [`MOBILE_TTL`].
    mobile: Mutex<HashMap<PathBuf, (std::time::Instant, bool)>>,
}

const MOBILE_TTL: std::time::Duration = std::time::Duration::from_secs(10);

fn key(tenant: &str, user: &str, workspace: &str, conversation: &str) -> String {
    let identity = serde_json::to_string(&[tenant, user, workspace, conversation]).expect("strings");
    Sha256::digest(identity.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

pub struct Scope {
    service: Arc<Service>,
    entry: Arc<Entry>,
}

impl Service {
    pub fn new(deps: Arc<dyn Deps>, installer: Arc<dyn Installer>, host: Arc<dyn Host>, config: ServiceConfig) -> Arc<Self> {
        Arc::new(Self {
            deps,
            installer,
            host,
            config,
            devices: Mutex::new(HashMap::new()),
            installing: AtomicBool::new(false),
            sequence: AtomicU64::new(0),
            mobile: Mutex::new(HashMap::new()),
        })
    }

    fn sdk_directory(&self) -> PathBuf {
        self.config.root.join("sdk")
    }

    fn detect(&self, explicit: PathBuf, env: HashMap<String, String>) -> Option<Sdk> {
        sdk::detect(&DetectOptions { env, windows: self.config.windows, home: self.config.home.clone(), explicit: Some(explicit) })
    }

    /// `getAndroidDeviceScope`.
    pub fn scope(self: &Arc<Self>, tenant: &str, user: &str, workspace_id: &str, conversation_id: &str) -> Result<Scope> {
        if conversation_id.is_empty() || crate::js::utf16_len(conversation_id) > 256 {
            return Err(Failure::new("permission"));
        }
        let root_dir = self.host.workspace_root(tenant, user, workspace_id).ok_or(Failure::Other)?;
        let key = key(tenant, user, workspace_id, conversation_id);
        let now = self.host.now_ms();
        let entry = {
            let mut devices = self.devices.lock().unwrap_or_else(|p| p.into_inner());
            if !devices.contains_key(&key) {
                if devices.len() >= 8 {
                    let idle = devices
                        .iter()
                        .filter(|(_, entry)| {
                            let state = entry.state.lock().unwrap_or_else(|p| p.into_inner());
                            entry.runtime.status().phase() == "idle" && !state.installing
                        })
                        .min_by_key(|(_, entry)| {
                            let state = entry.state.lock().unwrap_or_else(|p| p.into_inner());
                            (state.used, state.seq)
                        })
                        .map(|(key, _)| key.clone());
                    match idle {
                        Some(idle) => {
                            devices.remove(&idle);
                        }
                        None => return Err(Failure::new("busy")),
                    }
                }
                let runtime = Runtime::new(
                    self.deps.clone(),
                    Config {
                        directory: self.config.root.join("devices").join(&key),
                        workspace_root: PathBuf::from(root_dir),
                        binding: Binding { workspace_id: workspace_id.to_owned(), conversation_id: conversation_id.to_owned() },
                        base_env: self.config.base_env.clone(),
                        arm64: self.config.arm64,
                    },
                );
                let state = EntryState {
                    sdk: None,
                    plan: None,
                    progress: None,
                    installing: false,
                    abort: None,
                    used: now,
                    seq: self.sequence.fetch_add(1, Ordering::Relaxed),
                    agent_until: 0,
                    agent_calls: 0,
                    agent_seq: 0,
                };
                devices.insert(key.clone(), Arc::new(Entry { runtime, state: Mutex::new(state), install_done: Condvar::new() }));
            }
            devices.get(&key).expect("entry").clone()
        };
        entry.state.lock().unwrap_or_else(|p| p.into_inner()).used = now;
        Ok(Scope { service: self.clone(), entry })
    }

    /// `stopAllAndroidDevices`.
    pub fn stop_all(&self) {
        let entries: Vec<Arc<Entry>> = self.devices.lock().unwrap_or_else(|p| p.into_inner()).values().cloned().collect();
        for entry in &entries {
            if let Some(abort) = &entry.state.lock().unwrap_or_else(|p| p.into_inner()).abort {
                abort.abort();
            }
        }
        std::thread::scope(|scope| {
            for entry in &entries {
                scope.spawn(move || {
                    let mut state = entry.state.lock().unwrap_or_else(|p| p.into_inner());
                    while state.installing {
                        state = entry.install_done.wait(state).unwrap_or_else(|p| p.into_inner());
                    }
                    drop(state);
                    entry.runtime.stop();
                });
            }
        });
        self.devices.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }

    pub fn has_devices(&self) -> bool {
        !self.devices.lock().unwrap_or_else(|p| p.into_inner()).is_empty()
    }

    /// Whether a folder is a native mobile project (`project::is_mobile_project`), cached briefly
    /// because the Studio asks every few seconds.
    pub fn mobile_project(&self, root: &Path) -> bool {
        let now = std::time::Instant::now();
        let mut cache = self.mobile.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, known)) = cache.get(root) {
            if now.duration_since(*at) < MOBILE_TTL {
                return *known;
            }
        }
        let found = super::project::is_mobile_project(root);
        if cache.len() > 64 {
            cache.clear();
        }
        cache.insert(root.to_path_buf(), (now, found));
        found
    }

    /// The device of a conversation is running or an agent already used it: never creates an entry.
    pub fn in_use(&self, tenant: &str, user: &str, workspace_id: &str, conversation_id: &str) -> bool {
        if conversation_id.is_empty() || crate::js::utf16_len(conversation_id) > 256 {
            return false;
        }
        self.devices.lock().unwrap_or_else(|p| p.into_inner()).get(&key(tenant, user, workspace_id, conversation_id)).is_some_and(|entry| {
            entry.runtime.status().phase() == "running" || entry.state.lock().unwrap_or_else(|p| p.into_inner()).agent_seq > 0
        })
    }

    /// `isAndroidDeviceRunning`: never creates an entry.
    pub fn is_running(&self, tenant: &str, user: &str, workspace_id: &str, conversation_id: &str) -> bool {
        if conversation_id.is_empty() || crate::js::utf16_len(conversation_id) > 256 {
            return false;
        }
        self.devices
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&key(tenant, user, workspace_id, conversation_id))
            .is_some_and(|entry| entry.runtime.status().phase() == "running")
    }
}

impl Scope {
    /// Another handle on the same device.
    pub fn clone_handle(&self) -> Scope {
        Scope { service: self.service.clone(), entry: self.entry.clone() }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, EntryState> {
        self.entry.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn agent_using(&self) -> bool {
        let state = self.state();
        state.agent_calls > 0 || state.agent_until > self.service.host.now_ms()
    }

    pub fn peek_status(&self) -> Json {
        let base = self.state().progress.clone().unwrap_or_else(|| self.entry.runtime.status());
        let mut out = base.0;
        out.set("agentUsing", self.agent_using());
        out.set("agentSeq", self.state().agent_seq);
        out
    }

    /// An agent reached this device: the Studio opens the pane and marks its button.
    pub fn note_agent(&self) {
        let mut state = self.state();
        state.agent_seq += 1;
        state.agent_until = state.agent_until.max(self.service.host.now_ms() + 1000);
    }

    /// The SDK has an emulator, adb and an image for this machine: `start` can run without a download.
    pub fn sdk_ready(&self) -> bool {
        let abi = if self.service.config.arm64 { "arm64-v8a" } else { "x86_64" };
        self.sdk().is_some_and(|sdk| sdk.images.iter().any(|image| image.abi == abi))
    }

    pub fn phase(&self) -> String {
        self.state().progress.clone().unwrap_or_else(|| self.entry.runtime.status()).phase().to_owned()
    }

    /// Whether the folder of this device is a native mobile project.
    pub fn mobile_project(&self) -> bool {
        self.service.mobile_project(self.entry.runtime.workspace_root())
    }

    fn detect_default(&self) -> Option<Sdk> {
        self.service.detect(self.service.sdk_directory(), self.service.config.env.clone())
    }

    fn sdk(&self) -> Option<Sdk> {
        if let Some(sdk) = self.state().sdk.clone() {
            return Some(sdk);
        }
        let found = self.detect_default();
        self.state().sdk = found.clone();
        found
    }

    pub fn status(&self) -> Json {
        let sdk = self.sdk();
        let base = self.state().progress.clone().unwrap_or_else(|| self.entry.runtime.status());
        let mut out = base.0;
        match &sdk {
            Some(sdk) => out.set("sdkRoot", sdk.root.as_str()),
            None => out.remove("sdkRoot"),
        }
        match &sdk {
            Some(sdk) => {
                let abi = if self.service.config.arm64 { "arm64-v8a" } else { "x86_64" };
                out.set("images", Json::Array(sdk.images.iter().filter(|image| image.abi == abi).map(|image| image.json()).collect()));
            }
            None => out.remove("images"),
        }
        out.set("agentUsing", self.agent_using());
        out.set("agentSeq", self.state().agent_seq);
        out.set("mobileProject", self.mobile_project());
        out
    }

    pub fn select_sdk(&self, root: &str) -> Result<()> {
        if self.state().installing || self.entry.runtime.status().phase() != "idle" {
            return Err(Failure::new("busy"));
        }
        let canonical = sdk::realpath(Path::new(root)).ok_or(Failure::new("sdk_missing"))?;
        let found = self.service.detect(canonical.clone(), HashMap::new());
        match found {
            Some(sdk) if Path::new(&sdk.root) == canonical => {
                self.state().sdk = Some(sdk);
                Ok(())
            }
            _ => Err(Failure::new("sdk_missing")),
        }
    }

    pub fn plan(&self, cancel: Option<&Cancel>) -> Result<Json> {
        if self.state().installing {
            return Err(Failure::new("busy"));
        }
        let plan = self.service.installer.plan(&self.service.sdk_directory(), cancel)?;
        let json = plan.json.clone();
        self.state().plan = Some(plan);
        Ok(json)
    }

    pub fn install(&self, acceptance: Acceptance) -> Result<()> {
        let plan = {
            let state = self.state();
            match &state.plan {
                Some(plan) if !self.service.installing.load(Ordering::SeqCst) => plan.clone(),
                _ => return Err(Failure::new("busy")),
            }
        };
        if !acceptance.accepted || acceptance.plan_id != plan.id {
            return Err(Failure::new("consent"));
        }
        if plan.licences.iter().any(|hash| !acceptance.licences.contains(hash)) {
            return Err(Failure::new("licence"));
        }
        self.service.installing.store(true, Ordering::SeqCst);
        let abort = Cancel::new();
        {
            let mut state = self.state();
            state.abort = Some(abort.clone());
            state.progress = Some(Status::installing("download", 0, plan.download_bytes));
            state.installing = true;
        }
        let (service, entry) = (self.service.clone(), self.entry.clone());
        std::thread::spawn(move || {
            let scope = Scope { service: service.clone(), entry: entry.clone() };
            let outcome = (|| -> Result<()> {
                let progress = |step: &str, downloaded: u64, total: u64| {
                    scope.state().progress = Some(Status::installing(step, downloaded, total));
                };
                service.installer.install(&plan, &acceptance, &progress, &abort)?;
                abort.check()?;
                let sdk = scope.detect_default().ok_or(Failure::new("sdk_missing"))?;
                scope.state().sdk = Some(sdk.clone());
                abort.check()?;
                scope.state().progress = Some(Status::starting(&sdk.root));
                entry.runtime.start(&sdk, true)?;
                scope.state().progress = None;
                Ok(())
            })();
            let mut state = entry.state.lock().unwrap_or_else(|p| p.into_inner());
            if let Err(error) = outcome {
                state.progress = Some(Status::error(error.code().unwrap_or("download")));
            }
            state.installing = false;
            service.installing.store(false, Ordering::SeqCst);
            state.abort = None;
            entry.install_done.notify_all();
        });
        Ok(())
    }

    pub fn start(&self, accepted: bool, image_id: Option<&str>) -> Result<()> {
        if self.state().installing {
            return Err(Failure::new("busy"));
        }
        self.state().progress = None;
        let sdk = self.sdk().ok_or(Failure::new("sdk_missing"))?;
        let images: Vec<_> = match image_id {
            Some(id) if !id.is_empty() => sdk.images.iter().filter(|image| image.id == id).cloned().collect(),
            _ => sdk.images.clone(),
        };
        if images.is_empty() {
            return Err(Failure::new("sdk_missing"));
        }
        self.entry.runtime.start(&Sdk { images, ..sdk }, accepted)
    }

    pub fn stop(&self) {
        if let Some(abort) = &self.state().abort {
            abort.abort();
        }
        {
            let mut state = self.state();
            while state.installing {
                state = self.entry.install_done.wait(state).unwrap_or_else(|p| p.into_inner());
            }
        }
        self.entry.runtime.stop();
        self.state().progress = None;
    }

    /// `scope.action`; an agent's call also marks the device as in use for a second after it.
    pub fn action(&self, raw: &Value, authorize: &dyn Fn() -> Result<()>, signal: Option<&Cancel>, agent: bool) -> Result<Json> {
        if !agent {
            return self.entry.runtime.action(raw, authorize, signal);
        }
        {
            let mut state = self.state();
            state.agent_calls += 1;
            state.agent_seq += 1;
        }
        let outcome = self.entry.runtime.action(raw, authorize, signal);
        let mut state = self.state();
        state.agent_calls -= 1;
        state.agent_until = self.service.host.now_ms() + 1000;
        outcome
    }

    pub fn stream(&self, receive: &mut dyn FnMut(super::contracts::Frame), signal: Option<&Cancel>) -> Result<()> {
        self.entry.runtime.stream(receive, signal)
    }
}

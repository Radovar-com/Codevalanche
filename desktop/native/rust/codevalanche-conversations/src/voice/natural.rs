use super::{
    catalog, contract::parse_synthesis, failure, fs, response, text, transport, VoiceConfig,
    VoiceOwners,
};
use crate::{
    http::{Request, Response},
    Context, Error, Result,
};
use codevalanche_voice::{
    runtime::OrtRuntime,
    synthesis::{SynthesisRuntime, VoiceId},
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    thread::JoinHandle,
    time::Duration,
};
struct State {
    phase: &'static str,
    error: Option<String>,
    downloaded: u64,
    revision: u64,
    install: Option<Arc<AtomicBool>>,
    disposed: bool,
}
struct Queue {
    active: bool,
    waiting: VecDeque<u64>,
}
struct Inner {
    config: Arc<VoiceConfig>,
    state: Mutex<State>,
    runtime: Mutex<Option<SynthesisRuntime>>,
    verified: AtomicBool,
    queue: Mutex<Queue>,
    wake: Condvar,
    last_used: AtomicI64,
    sequence: AtomicU64,
    idle_epoch: AtomicU64,
    install_thread: Mutex<Option<JoinHandle<()>>>,
}
#[derive(Clone)]
pub struct NaturalHost {
    inner: Arc<Inner>,
}
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}
fn canceled() -> Error {
    Error::new(499, "canceled", "Natural voice request aborted")
}
impl NaturalHost {
    pub fn new(config: Arc<VoiceConfig>) -> Result<Self> {
        if config.natural_assets.is_empty()
            || config.natural_assets.iter().any(|a| {
                a.bytes == 0
                    || a.sha256.len() != 64
                    || !a
                        .sha256
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    || a.relative_path.split('/').count() > 3
                    || a.relative_path.split('/').any(|p| {
                        p.is_empty()
                            || p == "."
                            || p == ".."
                            || !p
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    })
            })
        {
            return Err(Error::new(
                500,
                "natural_voice_catalog_invalid",
                "Natural voice asset catalog is invalid",
            ));
        }
        Ok(Self {
            inner: Arc::new(Inner {
                last_used: AtomicI64::new((config.clock)()),
                config,
                state: Mutex::new(State {
                    phase: "missing",
                    error: None,
                    downloaded: 0,
                    revision: 0,
                    install: None,
                    disposed: false,
                }),
                runtime: Mutex::new(None),
                verified: AtomicBool::new(false),
                queue: Mutex::new(Queue {
                    active: false,
                    waiting: VecDeque::new(),
                }),
                wake: Condvar::new(),
                sequence: AtomicU64::new(0),
                idle_epoch: AtomicU64::new(0),
                install_thread: Mutex::new(None),
            }),
        })
    }
    fn total(&self) -> u64 {
        self.inner
            .config
            .natural_assets
            .iter()
            .map(|a| a.bytes)
            .sum()
    }
    fn receipt(&self) -> Value {
        json!({"revision":catalog::REVISION,"files":self.inner.config.natural_assets.iter().map(|a|json!({"relativePath":a.relative_path,"sha256":a.sha256,"bytes":a.bytes})).collect::<Vec<_>>()})
    }
    fn ready(&self) -> Result<bool> {
        let root = &self.inner.config.natural_root;
        let Some(observed) = fs::json(root, "receipt.json")? else {
            return Ok(false);
        };
        if serde_json::to_string(&observed)? != serde_json::to_string(&self.receipt())? {
            return Ok(false);
        }
        for asset in &self.inner.config.natural_assets {
            if !root.exists() {
                return Ok(false);
            }
            let path = fs::path(root, &asset.relative_path, false)?;
            let metadata = match std::fs::symlink_metadata(path) {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                Err(e) => return Err(e.into()),
            };
            if !metadata.is_file()
                || metadata.file_type().is_symlink()
                || metadata.len() != asset.bytes
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
    pub fn status(&self) -> Result<Value> {
        let revision = {
            let state = lock(&self.inner.state);
            if state.phase == "downloading" || state.phase == "failed" {
                return Ok(self.project(&state));
            }
            state.revision
        };
        let ready = self.ready();
        let unsafe_store = ready.is_err();
        let mut state = lock(&self.inner.state);
        if state.revision != revision || state.disposed {
            return Ok(self.project(&state));
        }
        match ready {
            Ok(true) => {
                if state.phase != "ready" {
                    state.revision += 1
                }
                state.phase = "ready";
                state.error = None;
            }
            Ok(false) => {
                if state.phase != "missing" {
                    state.revision += 1
                }
                state.phase = "missing";
                state.error = None;
            }
            Err(_) => {
                state.phase = "failed";
                state.revision += 1;
                state.error = Some("Natural voice store is unsafe or unreadable".into())
            }
        }
        let mut value = self.project(&state);
        if unsafe_store {
            value["downloadedBytes"] = json!(0)
        }
        Ok(value)
    }
    fn project(&self, state: &State) -> Value {
        json!({"ok":true,"state":state.phase,"downloadedBytes":if state.phase=="ready"{self.total()}else if state.phase=="missing"{0}else{state.downloaded},"totalBytes":self.total(),"error":if state.phase=="failed"{state.error.clone()}else{None},"voices":if state.phase=="ready"{catalog::voices()}else{json!([])}})
    }
    pub fn install(&self, ctx: &Context) -> Result<()> {
        let mut state = lock(&self.inner.state);
        if state.disposed {
            return Err(Error::new(
                503,
                "",
                "Natural voice service has been disposed",
            ));
        }
        if state.install.is_some() {
            return Ok(());
        }
        let reverify = state.phase == "failed";
        state.revision += 1;
        if state.phase != "ready" {
            state.phase = "downloading";
            state.error = None;
            state.downloaded = 0
        }
        let signal = Arc::new(AtomicBool::new(false));
        state.install = Some(signal.clone());
        drop(state);
        if let Some(previous) = lock(&self.inner.install_thread).take() {
            let _ = previous.join();
        }
        let this = self.clone();
        let ctx = ctx.clone();
        let task = std::thread::spawn(move || {
            let outcome = this.install_core(&ctx, &signal, reverify);
            let mut state = lock(&this.inner.state);
            if state
                .install
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &signal))
            {
                state.install = None;
                state.revision += 1;
                if outcome.is_ok() {
                    state.phase = "ready";
                    state.error = None;
                    state.downloaded = this.total();
                    this.inner.verified.store(false, Ordering::Release)
                } else if signal.load(Ordering::Acquire) {
                    state.phase = "missing";
                    state.error = None
                } else {
                    state.phase = "failed";
                    let err = outcome.unwrap_err();
                    state.error=Some(if err.message.contains("natural_voice_install_busy"){"Another window is installing natural voices"}else if err.message.to_lowercase().contains("integrity")||err.code.contains("digest"){"Natural voice asset integrity check failed"}else{"Natural voice installation failed; check the download and available space"}.into())
                }
            }
        });
        *lock(&self.inner.install_thread) = Some(task);
        Ok(())
    }
    fn install_core(&self, ctx: &Context, signal: &AtomicBool, reverify: bool) -> Result<()> {
        if !reverify && self.ready()? {
            return Ok(());
        }
        if signal.load(Ordering::Acquire) {
            return Err(canceled());
        }
        let root = &self.inner.config.natural_root;
        fs::ensure(root)?;
        let mut projects = ctx.projects.clone();
        projects.now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
            &projects,
            root,
            ".install.lock",
            "natural_voice_install_busy",
        )?;
        let mut completed = 0;
        for asset in &self.inner.config.natural_assets {
            if signal.load(Ordering::Acquire) {
                return Err(canceled());
            }
            if fs::verified(root, &asset.relative_path, asset.bytes, &asset.sha256)? {
                completed += asset.bytes;
                lock(&self.inner.state).downloaded = completed;
                continue;
            }
            let stage_relative = format!(".staging/{}", asset.relative_path);
            let staged = fs::path(root, &stage_relative, true)?;
            let parent = staged.parent().unwrap();
            fs::ensure(parent)?;
            if !fs::verified(root, &stage_relative, asset.bytes, &asset.sha256)? {
                if staged.exists() {
                    std::fs::remove_file(fs::path(root, &stage_relative, true)?)?
                }
                transport::download_verified(asset, parent, &staged, signal, &|bytes| {
                    lock(&self.inner.state).downloaded =
                        (completed + bytes.min(asset.bytes)).min(self.total());
                })?;
            }
            if signal.load(Ordering::Acquire) {
                return Err(canceled());
            }
            if !fs::verified(root, &stage_relative, asset.bytes, &asset.sha256)? {
                return Err(Error::new(
                    500,
                    "digest_mismatch",
                    "Natural voice asset integrity check failed",
                ));
            }
            let final_path = fs::path(root, &asset.relative_path, true)?;
            fs::ensure(final_path.parent().unwrap())?;
            if final_path.exists() {
                std::fs::remove_file(fs::path(root, &asset.relative_path, true)?)?
            }
            codevalanche_fs_journal::atomic::move_entry(
                &fs::path(root, &stage_relative, true)?,
                &fs::path(root, &asset.relative_path, true)?,
            )?;
            completed += asset.bytes;
            lock(&self.inner.state).downloaded = completed;
        }
        for asset in &self.inner.config.natural_assets {
            if signal.load(Ordering::Acquire) {
                return Err(canceled());
            }
            if !fs::verified(root, &asset.relative_path, asset.bytes, &asset.sha256)? {
                return Err(Error::new(
                    500,
                    "digest_mismatch",
                    "Natural voice asset integrity check failed",
                ));
            }
        }
        if signal.load(Ordering::Acquire) {
            return Err(canceled());
        }
        fs::write_json(root, "receipt.json", &self.receipt(), true)?;
        lease.finish()?;
        Ok(())
    }
    pub fn cancel(&self) {
        let mut state = lock(&self.inner.state);
        state.revision += 1;
        if let Some(signal) = &state.install {
            signal.store(true, Ordering::Release)
        }
    }
    pub fn resident_sessions(&self) -> usize {
        if lock(&self.inner.runtime).is_some() {
            4
        } else {
            0
        }
    }
    pub(super) fn sweep(&self) {
        let queue = lock(&self.inner.queue);
        if queue.active || !queue.waiting.is_empty() {
            return;
        }
        if (self.inner.config.clock)() - self.inner.last_used.load(Ordering::Acquire) > 60_000 {
            lock(&self.inner.runtime).take();
            self.inner.verified.store(false, Ordering::Release);
        }
    }
    fn schedule_idle(&self) {
        let epoch = self.inner.idle_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        let weak = Arc::downgrade(&self.inner);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let Some(inner) = weak.upgrade() else { break };
            if inner.idle_epoch.load(Ordering::Acquire) != epoch || lock(&inner.state).disposed {
                break;
            }
            let host = NaturalHost { inner };
            host.sweep();
            if host.resident_sessions() == 0 {
                break;
            }
        });
    }
    pub fn synthesize(
        &self,
        text: &str,
        language: &str,
        voice: &str,
        rate: f64,
        signal: &AtomicBool,
    ) -> Result<Vec<u8>> {
        if signal.load(Ordering::Acquire) {
            return Err(canceled());
        }
        if self.status()?["state"] != "ready" {
            return Err(Error::new(409, "", "Natural voices are not installed"));
        }
        self.exclusive(Some((text, language, voice, rate)), signal)
    }
    /// Loads the voice before the first sentence needs it, when nobody is
    /// speaking. Nothing to do is not a failure.
    pub fn warm(&self, signal: &AtomicBool) -> Result<()> {
        let idle = {
            let queue = lock(&self.inner.queue);
            !queue.active && queue.waiting.is_empty()
        };
        if !idle || self.status()?["state"] != "ready" {
            return Ok(());
        }
        self.exclusive(None, signal).map(|_| ())
    }
    fn exclusive(
        &self,
        speech: Option<(&str, &str, &str, f64)>,
        signal: &AtomicBool,
    ) -> Result<Vec<u8>> {
        let ticket = self.inner.sequence.fetch_add(1, Ordering::AcqRel);
        let mut queue = lock(&self.inner.queue);
        if queue.waiting.len() >= 4 {
            return Err(Error::new(429, "", "Natural voice synthesis queue is full"));
        }
        queue.waiting.push_back(ticket);
        loop {
            if signal.load(Ordering::Acquire) || lock(&self.inner.state).disposed {
                queue.waiting.retain(|id| *id != ticket);
                self.inner.wake.notify_all();
                return Err(canceled());
            }
            if !queue.active && queue.waiting.front() == Some(&ticket) {
                queue.waiting.pop_front();
                queue.active = true;
                break;
            }
            queue = self
                .inner
                .wake
                .wait_timeout(queue, Duration::from_millis(10))
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        drop(queue);
        let result = (|| {
            let mut runtime = lock(&self.inner.runtime);
            if runtime.is_none() {
                if !self.inner.verified.load(Ordering::Acquire) {
                    for asset in &self.inner.config.natural_assets {
                        if !fs::verified(
                            &self.inner.config.natural_root,
                            &asset.relative_path,
                            asset.bytes,
                            &asset.sha256,
                        )
                        .unwrap_or(false)
                        {
                            let mut state = lock(&self.inner.state);
                            state.phase = "failed";
                            state.revision += 1;
                            state.error=Some("Natural voice assets failed integrity verification; reinstall them".into());
                            return Err(Error::new(503,"","Natural voice assets failed integrity verification; reinstall them"));
                        }
                    }
                    self.inner.verified.store(true, Ordering::Release)
                }
                let loaded = OrtRuntime::load(&self.inner.config.ort_library).and_then(|ort| {
                    SynthesisRuntime::load(
                        &ort,
                        &self.inner.config.natural_root,
                        self.inner.config.cpu_threads,
                    )
                });
                match loaded {
                    Ok(model) => *runtime = Some(model),
                    Err(error) => {
                        eprintln!("natural voice load failed: {error}");
                        let mut state = lock(&self.inner.state);
                        state.phase = "failed";
                        state.revision += 1;
                        state.error = Some("Natural voice model could not load".into());
                        return Err(Error::new(503, "", "Natural voice model could not load"));
                    }
                }
            }
            if signal.load(Ordering::Acquire) {
                return Err(canceled());
            }
            let Some((text, language, voice, rate)) = speech else {
                return Ok(Vec::new());
            };
            runtime
                .as_mut()
                .unwrap()
                .synthesize_in(
                    text,
                    language,
                    if voice == "local:F1" {
                        VoiceId::Female
                    } else {
                        VoiceId::Male
                    },
                    rate,
                    signal,
                )
                .map_err(|e| {
                    Error::new(
                        if signal.load(Ordering::Acquire) {
                            499
                        } else {
                            503
                        },
                        "",
                        e.to_string(),
                    )
                })
        })();
        let runtime_loaded = lock(&self.inner.runtime).is_some();
        let mut queue = lock(&self.inner.queue);
        queue.active = false;
        let schedule_idle =
            runtime_loaded && queue.waiting.is_empty() && !lock(&self.inner.state).disposed;
        self.inner
            .last_used
            .store((self.inner.config.clock)(), Ordering::Release);
        self.inner.wake.notify_all();
        drop(queue);
        if schedule_idle {
            self.schedule_idle()
        }
        result
    }
    pub fn dispose(&self) -> Result<()> {
        {
            let mut state = lock(&self.inner.state);
            state.disposed = true;
            state.revision += 1;
            if let Some(cancel) = &state.install {
                cancel.store(true, Ordering::Release)
            }
        }
        self.inner.wake.notify_all();
        if let Some(worker) = lock(&self.inner.install_thread).take() {
            let _ = worker.join();
        }
        let mut queue = lock(&self.inner.queue);
        while queue.active {
            queue = self
                .inner
                .wake
                .wait_timeout(queue, Duration::from_millis(10))
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        queue.waiting.clear();
        drop(queue);
        lock(&self.inner.runtime).take();
        Ok(())
    }
    pub fn handle(
        &self,
        ctx: &Context,
        request: &Request<'_>,
        signal: &AtomicBool,
        owners: &VoiceOwners<'_>,
    ) -> Result<Response> {
        if request.method == "GET" {
            return self
                .status()
                .and_then(|v| response(&v, 200, "no-store"))
                .or_else(|_| {
                    failure(
                        "Natural voice status is unavailable. Try again.",
                        503,
                        "no-store",
                    )
                });
        }
        if request.method != "POST" {
            return Err(Error::new(405, "", "Method not allowed."));
        }
        if request.body.len() > 8192 {
            return failure("Natural voice request is too large.", 413, "no-store");
        }
        if request.body.is_empty() {
            return failure("A natural voice action is required.", 400, "no-store");
        }
        let Ok(body) = serde_json::from_slice::<Value>(request.body) else {
            return failure("Natural voice request is invalid.", 400, "no-store");
        };
        let action = parse_synthesis(&body);
        if action.is_null() {
            return failure(
                "Choose a valid local voice action, text and speaking speed.",
                400,
                "no-store",
            );
        }
        if action["action"] != "speak" && action["action"] != "warm" {
            owners
                .authorization
                .authorize(ctx, "desktop.settings_write")?
        }
        match text(&action, "action") {
            "install" => {
                self.install(ctx)?;
                let mut status = self.status()?;
                if status["state"] == "missing" {
                    status["state"] = json!("downloading")
                }
                response(&status, 202, "no-store")
            }
            "cancel" => {
                self.cancel();
                response(&self.status()?, 200, "no-store")
            }
            "warm" => match self.warm(signal) {
                Ok(()) => response(&json!({"ok":true}), 200, "no-store"),
                Err(_) => failure(
                    "The local voice could not finish. Check Settings → Voice and try again.",
                    503,
                    "no-store",
                ),
            },
            _ => match self.synthesize(
                text(&action, "text"),
                action["language"].as_str().unwrap_or("en"),
                text(&action, "voiceId"),
                action["rate"].as_f64().unwrap(),
                signal,
            ) {
                Ok(wav) => {
                    let mut result = Response::bytes(200, wav, "audio/wav").no_store();
                    result
                        .headers
                        .insert("content-length".into(), result.body.len().to_string());
                    Ok(result)
                }
                Err(e) => {
                    if signal.load(Ordering::Acquire) {
                        failure("Speech was cancelled.", 499, "no-store")
                    } else if e.message.contains("missing") || e.message.contains("not installed") {
                        failure(
                            "Download natural voices in Settings → Voice first.",
                            409,
                            "no-store",
                        )
                    } else if e.message.contains("queue") || e.message.contains("busy") {
                        failure(
                            "The local voice is busy. Try again shortly.",
                            429,
                            "no-store",
                        )
                    } else {
                        failure("The local voice could not finish. Check Settings → Voice and try again.",503,"no-store")
                    }
                }
            },
        }
    }
}

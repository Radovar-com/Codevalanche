use crate::{
    feed::{self, Candidate},
    storage, NativeHttpsTransport, PRODUCTION_FEED_PUBLIC_KEY,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Utc;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use std::{
    collections::BTreeMap,
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Condvar, Mutex, MutexGuard, TryLockError,
    },
};

mod person_stop;

#[derive(Clone)]
pub struct HttpRequest {
    pub url: String,
    pub headers: BTreeMap<String, String>,
}
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Box<dyn Read + Send>,
}
pub trait HttpTransport: Send + Sync {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String>;
}
/// Constructed from the shell's sealed release authority, never from request JSON.
#[derive(Clone)]
pub struct FeedAuthority {
    pub feed_url: String,
    pub channel: String,
    pub signer_pins: Option<Value>,
    pub authorization: Option<String>,
    pub cohort: String,
}
impl FeedAuthority {
    pub fn new(url: impl Into<String>, channel: impl Into<String>, pins: Option<Value>) -> Self {
        Self {
            feed_url: url.into(),
            channel: channel.into(),
            signer_pins: pins,
            authorization: None,
            cohort: "general".into(),
        }
    }
}
/// Missing or malformed observations remain unknown and cannot authorize installation.
pub trait IdleCollaborator: Send + Sync {
    fn observe(&self) -> Value;
}
impl<F: Fn() -> Value + Send + Sync> IdleCollaborator for F {
    fn observe(&self) -> Value {
        self()
    }
}
pub struct UpdateConfig {
    pub staging_root: PathBuf,
    pub current_version: String,
    pub feed: Option<FeedAuthority>,
    pub app_name: String,
    pub current_commit: String,
    pub build_label: Option<String>,
    pub releases_url: String,
    pub idle: Option<Arc<dyn IdleCollaborator>>,
    pub release_manifest_path: Option<PathBuf>,
    /// Opt in to signed v2 ranges and retaining one installer for reuse.
    pub small_updates: bool,
    pub experimental_installer_files: Option<InstallerFilesConfig>,
}
#[derive(Clone)]
pub struct InstallerFilesConfig {
    pub enabled: bool,
    pub base_installer_path: PathBuf,
}
impl UpdateConfig {
    pub fn new(root: PathBuf, current: impl Into<String>) -> Self {
        Self {
            staging_root: root,
            current_version: current.into(),
            feed: None,
            app_name: "Creator".into(),
            current_commit: "unknown".into(),
            build_label: None,
            releases_url: "not-configured".into(),
            idle: None,
            release_manifest_path: None,
            small_updates: false,
            experimental_installer_files: None,
        }
    }
}
#[derive(Clone, Debug, serde::Serialize)]
pub struct ActionResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
impl ActionResult {
    fn ok() -> Self {
        Self {
            ok: true,
            error: None,
        }
    }
    fn err(code: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(code.into()),
        }
    }
}
struct Inner {
    state: Value,
    candidate: Option<Candidate>,
    active: bool,
}
pub struct NativeUpdateService {
    config: UpdateConfig,
    keys: Vec<String>,
    transport: Arc<dyn HttpTransport>,
    inner: Mutex<Inner>,
    operation: Mutex<()>,
    stop: AtomicU8,
    settled: Condvar,
    events: crate::events::Signal,
    remote_features: crate::remote_features::RemoteFeatures,
}
impl NativeUpdateService {
    /// The update's record, also after another thread failed while it held it.
    fn record(&self) -> std::sync::MutexGuard<'_, Inner> {
        let held = self.inner.lock();
        held.unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    pub fn subscribe(&self, listener: crate::NativeListener) -> crate::Subscription {
        self.events.subscribe(listener)
    }
    pub fn subscribe_remote_features(
        &self,
        listener: crate::NativeListener,
    ) -> crate::Subscription {
        self.remote_features.subscribe(listener)
    }
    pub fn is_feature_disabled(&self, feature: &str) -> bool {
        self.remote_features.disabled(feature)
    }
    pub fn remote_features_json(&self) -> Value {
        self.remote_features.snapshot()
    }
    /// Native equivalent of GET /update/status: each request refreshes the feed.
    /// Recognized feed refusals use the running-release fallback. Unexpected
    /// fallback IO or route failures keep the established 500 error envelope.
    pub fn handle_status(&self) -> (u16, Value) {
        let outcome =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.refresh_status()));
        match outcome {
            Ok(Ok(status)) => (200, json!({"ok":true,"status":status})),
            _ => (500, crate::errors::envelope("update_failed")),
        }
    }
    fn refresh_status(&self) -> Result<Value, String> {
        let _operation = self.operation.lock().map_err(|_| "update_failed")?;
        let Some(authority) = &self.config.feed else {
            return self.fallback_status();
        };
        let read = feed::read_verified_feed(
            self.transport.as_ref(),
            authority,
            &self.config.staging_root,
            &self.keys,
            Utc::now().timestamp_millis(),
        )
        .inspect(|verified| self.remote_features.observe(&verified.body));
        let projection = read.as_ref().ok().and_then(|body| {
            feed::status_feed(
                body,
                &self.config.current_version,
                &self.config.staging_root,
                Utc::now().timestamp_millis(),
            )
            .ok()
            .flatten()
        });
        // This GET is a badge read, not a downloader control action. Signed
        // remote feature statements still apply above, and the badge hides a
        // halted release, but only an explicit download check can replace a
        // candidate, reconcile/sweep staging, or persist its publisher halt.
        match projection {
            Some(status) => Ok(self.build_status(status)),
            None => self.fallback_status(),
        }
    }
    fn build_status(&self, source: Value) -> Value {
        let latest = source["latestVersion"]
            .as_str()
            .unwrap_or(&self.config.current_version);
        let latest_commit = source["latestCommit"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.config.current_commit);
        let difference = feed::compare_versions(&self.config.current_version, latest);
        let available = difference > 0
            || (difference == 0
                && self.config.current_commit != "unknown"
                && latest_commit != "unknown"
                && latest_commit != self.config.current_commit);
        let mut status = json!({"appName":source["appName"].as_str().unwrap_or(&self.config.app_name),"currentVersion":self.config.current_version,"latestVersion":latest,"currentCommit":self.config.current_commit,"latestCommit":latest_commit,"updateSource":source["updateSource"].as_str().unwrap_or("manual-release"),"releasesUrl":source["releasesUrl"].as_str().unwrap_or(&self.config.releases_url),"available":available,"autoUpdateEnabled":false,"status":if available{"update_available"}else{"manual_check_only"}});
        if let Some(url) = source["downloadUrl"].as_str() {
            status["downloadUrl"] = json!(url);
        }
        if let Some(label) = &self.config.build_label {
            status["buildLabel"] = json!(label);
        }
        status
    }
    fn fallback_status(&self) -> Result<Value, String> {
        if let Some(path) = &self.config.release_manifest_path {
            let text = std::fs::read_to_string(path).map_err(|_| "update_failed")?;
            if let Ok(manifest) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}'))
            {
                let required = [
                    "appName",
                    "version",
                    "commit",
                    "channel",
                    "generatedAt",
                    "updateSource",
                    "releasesUrl",
                ];
                if required
                    .iter()
                    .all(|key| manifest[*key].as_str().is_some_and(|s| !s.is_empty()))
                    && manifest["autoUpdateReady"].is_boolean()
                    && manifest["installer"]["fileName"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                    && manifest["installer"]["path"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                    && manifest["installer"]["sizeBytes"]
                        .as_u64()
                        .is_some_and(|n| n > 0)
                {
                    return Ok(self.build_status(json!({"appName":manifest["appName"],"latestVersion":manifest["version"],"latestCommit":manifest["commit"],"updateSource":manifest["updateSource"],"releasesUrl":manifest["releasesUrl"]})));
                }
            }
        }
        Ok(self.build_status(json!({"latestVersion":self.config.current_version,"latestCommit":self.config.current_commit})))
    }
    pub fn new(config: UpdateConfig) -> Arc<Self> {
        Self::build(
            config,
            vec![PRODUCTION_FEED_PUBLIC_KEY.into()],
            Arc::new(NativeHttpsTransport),
        )
    }
    #[cfg(any(test, feature = "test-support"))]
    pub fn new_for_test(
        config: UpdateConfig,
        keys: Vec<String>,
        transport: Arc<dyn HttpTransport>,
    ) -> Arc<Self> {
        Self::build(config, keys, transport)
    }
    fn build(
        config: UpdateConfig,
        keys: Vec<String>,
        transport: Arc<dyn HttpTransport>,
    ) -> Arc<Self> {
        let state = json!({"status":"idle","currentVersion":config.current_version,"latestVersion":"","bytesDownloaded":0,"totalBytes":null,"resumed":false,"failureCode":"","enabled":config.feed.is_some(),"fromVersion":"","rolloutStage":"general"});
        let remote_features = crate::remote_features::RemoteFeatures::new(&config.staging_root);
        Arc::new(Self {
            config,
            keys,
            transport,
            inner: Mutex::new(Inner {
                state,
                candidate: None,
                active: false,
            }),
            operation: Mutex::new(()),
            stop: AtomicU8::new(0),
            settled: Condvar::new(),
            events: crate::events::Signal::default(),
            remote_features,
        })
    }
    pub fn snapshot(&self) -> Value {
        self.inner.lock().unwrap().state.clone()
    }
    fn publish(&self, patch: Value) {
        let mut inner = self.inner.lock().unwrap();
        for (key, value) in patch.as_object().unwrap() {
            inner.state[key] = value.clone();
        }
        let state = inner.state.clone();
        drop(inner);
        self.events.emit(state);
    }
    fn fail(&self, code: &str, recovery: bool) -> ActionResult {
        self.publish(
            json!({"status":if recovery{"recovery-required"}else{"failed"},"failureCode":code}),
        );
        ActionResult::err(code)
    }
    fn locked(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap()
    }
    fn active(&self) -> bool {
        self.locked().active
    }
    pub fn status_json(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        let available = inner.candidate.is_some()
            && !matches!(
                inner.state["status"].as_str(),
                Some("failed" | "recovery-required")
            );
        let candidate = inner.candidate.as_ref();
        let mut value = json!({"appName":self.config.app_name,"currentVersion":self.config.current_version,"latestVersion":candidate.map(|c|c.version.as_str()).unwrap_or(&self.config.current_version),"currentCommit":self.config.current_commit,"latestCommit":candidate.map(|c|c.commit.as_str()).unwrap_or(&self.config.current_commit),"updateSource":"update-feed","releasesUrl":self.config.releases_url,"available":available,"autoUpdateEnabled":false,"status":if available{"update_available"}else{"manual_check_only"}});
        if let Some(candidate) = candidate {
            value["downloadUrl"] = json!(candidate.artifact_url);
        }
        if let Some(label) = &self.config.build_label {
            value["buildLabel"] = json!(label);
        }
        value
    }
    /// Whether this owner answers `/update/idle` from a real census. An owner
    /// built without one answers `unknown` forever, which refuses every
    /// in-app restart and every install at quit.
    pub fn has_idle(&self) -> bool {
        self.config.idle.is_some()
    }
    pub fn idle_json(&self) -> Value {
        let unknown = || json!({"schema":"codevalanche.update-idle@1","status":"unknown","liveWorkers":0,"unknownWorkers":0,"runnableQueues":0,"pausedQueues":0,"unknownSources":1});
        let Some(collaborator) = &self.config.idle else {
            return unknown();
        };
        let value = collaborator.observe();
        let Some(object) = value.as_object() else {
            return unknown();
        };
        let fields = [
            "schema",
            "status",
            "liveWorkers",
            "unknownWorkers",
            "runnableQueues",
            "pausedQueues",
            "unknownSources",
        ];
        if object.len() != 7
            || fields.iter().any(|f| !object.contains_key(*f))
            || value["schema"] != "codevalanche.update-idle@1"
        {
            return unknown();
        }
        let mut count = 0u64;
        for field in [
            "liveWorkers",
            "unknownWorkers",
            "runnableQueues",
            "unknownSources",
        ] {
            let Some(n) = value[field]
                .as_u64()
                .filter(|n| *n <= 9_007_199_254_740_991)
            else {
                return unknown();
            };
            let Some(sum) = count.checked_add(n).filter(|n| *n <= 9_007_199_254_740_991) else {
                return unknown();
            };
            count = sum;
        }
        if value["pausedQueues"]
            .as_u64()
            .is_none_or(|n| n > 9_007_199_254_740_991)
            || !matches!(value["status"].as_str(), Some("idle" | "busy" | "unknown"))
            || (value["status"] == "idle" && count != 0)
        {
            return unknown();
        }
        value
    }
    pub fn check(&self) -> ActionResult {
        let _operation = match self.operation.try_lock() {
            Ok(g) => g,
            Err(TryLockError::WouldBlock) => {
                return ActionResult::err("update_operation_in_progress")
            }
            Err(_) => return ActionResult::err("update_check_failed"),
        };
        if self.active() {
            return ActionResult::err("update_download_already_running");
        }
        let result = self.check_locked();
        let _ = crate::compatibility::append_check(
            &self.config.staging_root,
            &self.snapshot(),
            &result,
        );
        result
    }
    fn check_locked(&self) -> ActionResult {
        let Some(authority) = &self.config.feed else {
            self.publish(json!({"failureCode":"update_delivery_not_configured"}));
            return ActionResult::err("update_delivery_not_configured");
        };
        let ready = self.snapshot()["status"] == "ready_to_install";
        if !ready {
            self.publish(json!({"status":"checking","failureCode":""}));
        }
        let discovered = feed::read_verified_feed(
            self.transport.as_ref(),
            authority,
            &self.config.staging_root,
            &self.keys,
            Utc::now().timestamp_millis(),
        )
        .inspect(|verified| self.remote_features.observe(&verified.body))
        .and_then(|body| {
            feed::select(
                &body,
                authority,
                &self.config.current_version,
                &self.config.staging_root,
                Utc::now().timestamp_millis(),
            )
        });
        self.apply_discovery(discovered)
    }
    fn apply_discovery(&self, discovered: Result<Option<Candidate>, String>) -> ActionResult {
        let ready = self.snapshot()["status"] == "ready_to_install";
        let candidate = match discovered {
            Ok(candidate) => candidate,
            Err(code) => {
                if code == "update_halted_by_publisher" {
                    self.inner.lock().unwrap().candidate = None;
                    self.clear_offer_flags();
                    if storage::write_json(
                        &self.config.staging_root.join("update-publisher-halt.json"),
                        &json!({"reason":"update_halted_by_publisher"}),
                    )
                    .is_err()
                    {
                        return self.fail("update_halt_persistence_failed", true);
                    }
                    return self.fail(&code, false);
                }
                if ready {
                    return ActionResult::err(code);
                }
                if code == "update_feed_not_published" {
                    self.inner.lock().unwrap().candidate = None;
                    self.clear_offer_flags();
                    self.publish(json!({"status":"up-to-date","latestVersion":self.config.current_version,"failureCode":code}));
                    return ActionResult::ok();
                }
                return self.fail(&code, false);
            }
        };
        let Some(candidate) = candidate else {
            self.inner.lock().unwrap().candidate = None;
            self.clear_offer_flags();
            self.publish(json!({"status":"up-to-date","latestVersion":self.config.current_version,"failureCode":"","bytesDownloaded":0,"totalBytes":null}));
            let _ = self.sweep(None);
            return ActionResult::ok();
        };
        let halt = self.config.staging_root.join("update-publisher-halt.json");
        if halt.exists() && (self.sweep(None).is_err() || storage::remove_file(&halt).is_err()) {
            self.inner.lock().unwrap().candidate = None;
            return self.fail("update_halt_persistence_failed", true);
        }
        self.clear_offer_flags();
        {
            let mut inner = self.inner.lock().unwrap();
            inner.state["latestVersion"] = json!(candidate.version);
            inner.state["fromVersion"] = json!(candidate.from_version);
            inner.state["rolloutStage"] = json!(candidate.rollout_stage);
            inner.state["totalBytes"] = json!(candidate.expected_total_bytes);
            inner.state["failureCode"] = json!("");
            if let Some(v) = candidate.update_required {
                inner.state["updateRequired"] = json!(v);
            }
            if let Some(v) = &candidate.restart_policy {
                inner.state["restartPolicy"] = json!(v);
            }
            inner.candidate = Some(candidate.clone());
        }
        self.recover_locked();
        let _ = self.sweep(Some(&candidate.version));
        ActionResult::ok()
    }
    fn clear_offer_flags(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner
            .state
            .as_object_mut()
            .unwrap()
            .remove("updateRequired");
        inner.state.as_object_mut().unwrap().remove("restartPolicy");
    }
    pub fn download(self: &Arc<Self>) -> ActionResult {
        self.start_download(false)
    }
    /// `automatic`: nobody pressed anything. The screen decided from a state it read earlier, so what
    /// the person stopped since then is asked here, under the lock that starts the transfer.
    fn start_download(self: &Arc<Self>, automatic: bool) -> ActionResult {
        let Ok(_operation) = self.operation.try_lock() else {
            return ActionResult::err("update_operation_in_progress");
        };
        let (candidate, interrupted) = {
            let mut inner = self.record();
            if inner.active {
                return ActionResult::err("update_download_already_running");
            }
            if inner.state["status"] == "recovery-required" {
                return ActionResult::err("update_staging_requires_clear");
            }
            if inner.state["status"] == "ready_to_install" {
                return ActionResult::ok();
            }
            let Some(candidate) = inner.candidate.clone() else {
                return ActionResult::err("no_update_candidate");
            };
            if automatic && self.person_stop(&candidate.version).is_some() {
                return ActionResult::err("no_update_candidate");
            }
            // Dropped before the transfer exists and under the lock `pause`
            // takes, so nothing the transfer does later can erase a new pause.
            if self.forget_person_stop(&candidate.version).is_err() {
                return ActionResult::err("update_metadata_persist_failed");
            }
            self.stop.store(0, Ordering::SeqCst);
            inner.active = true;
            inner.state["status"] = json!("downloading");
            let interrupted = inner.state["downloadInterrupted"] == true;
            Self::set_download_flags(&mut inner.state, false, false);
            inner.state["failureCode"] = json!("");
            (candidate, interrupted)
        };
        self.events.emit(self.snapshot());
        let service = self.clone();
        if std::thread::Builder::new()
            .name("creator-update-download".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    service.transfer(&candidate, interrupted)
                }));
                match result {
                    Ok(Err(code)) => {
                        let recovery = matches!(
                            code.as_str(),
                            "update_checksum_mismatch"
                                | "update_staging_artifact_corrupt"
                                | "update_installer_promotion_failed"
                                | "update_metadata_persist_failed"
                        );
                        service.fail(&code, recovery);
                    }
                    Err(_) => {
                        service.fail("update_transport_failed", false);
                    }
                    _ => {}
                }
                let mut inner = service.record();
                inner.active = false;
                service.settled.notify_all();
            })
            .is_err()
        {
            let mut inner = self.record();
            inner.active = false;
            self.settled.notify_all();
            return ActionResult::err("update_transport_failed");
        }
        ActionResult::ok()
    }
    pub fn clear(&self) -> ActionResult {
        let Ok(_operation) = self.operation.try_lock() else {
            return ActionResult::err("update_operation_in_progress");
        };
        if self.active() {
            return ActionResult::err("update_download_already_running");
        }
        self.clear_locked(false)
    }
    fn clear_locked(&self, cancelled: bool) -> ActionResult {
        let Some(candidate) = self.inner.lock().unwrap().candidate.clone() else {
            return ActionResult::err("no_update_candidate");
        };
        if storage::safe_remove_tree(
            &self.config.staging_root,
            &self.config.staging_root.join(&candidate.version),
        )
        .is_err()
        {
            return self.fail("update_clear_failed", true);
        }
        Self::set_download_flags(&mut self.locked().state, false, cancelled);
        self.publish(
            json!({"status":"available","bytesDownloaded":0,"resumed":false,"failureCode":""}),
        );
        ActionResult::ok()
    }
    pub fn recover(&self) -> Value {
        let Ok(_operation) = self.operation.try_lock() else {
            return self.snapshot();
        };
        if !self.active() {
            self.recover_locked();
        }
        self.snapshot()
    }
    fn recover_locked(&self) {
        let Some(candidate) = self.inner.lock().unwrap().candidate.clone() else {
            return;
        };
        let dir = self.config.staging_root.join(&candidate.version);
        let partial = dir.join("installer.part");
        let final_path = dir.join(&candidate.file_name);
        let result = (|| {
            storage::validate_ancestors(&dir)?;
            if final_path.exists() {
                self.verify_file(&candidate, &final_path)?;
                storage::remove_file(&partial)?;
                self.write_metadata(
                    &candidate,
                    "ready_to_install",
                    candidate.expected_total_bytes,
                    true,
                    None,
                    None,
                )?;
                return Ok(("ready_to_install", candidate.expected_total_bytes));
            }
            if partial.exists() {
                let count = storage::open_file(&partial, false, false)?
                    .metadata()
                    .map_err(|_| "update_staging_artifact_corrupt")?
                    .len();
                if count > candidate.expected_total_bytes {
                    return Err("update_staging_artifact_corrupt".into());
                }
                if count == candidate.expected_total_bytes {
                    self.verify_file(&candidate, &partial)?;
                    storage::promote(&partial, &final_path)
                        .map_err(|_| "update_installer_promotion_failed")?;
                    self.write_metadata(&candidate, "ready_to_install", count, true, None, None)?;
                    return Ok(("ready_to_install", count));
                }
                return Ok(("paused", count));
            }
            Ok::<_, String>(("available", 0))
        })();
        let stopped = self.person_stop(&candidate.version);
        Self::set_download_flags(
            &mut self.locked().state,
            matches!(result, Ok(("paused", _))) && stopped.is_none(),
            matches!(result, Ok(("available", _))) && stopped.as_deref() == Some("cancelled"),
        );
        match result {
            Ok((status, count)) => self.publish(
                json!({"status":status,"bytesDownloaded":count,"resumed":count>0,"failureCode":""}),
            ),
            Err(code) => {
                self.fail(&code, true);
            }
        }
    }
    pub fn settle(&self) {
        let mut inner = self.inner.lock().unwrap();
        while inner.active {
            inner = self.settled.wait(inner).unwrap();
        }
    }
    pub fn handle_download(self: &Arc<Self>, method: &str, body: &Value) -> (u16, Value) {
        if method == "GET" {
            return (200, json!({"ok":true,"state":self.snapshot()}));
        }
        if method != "POST" {
            return (
                405,
                json!({"ok":false,"error":"method_not_allowed","state":self.snapshot()}),
            );
        }
        let action = body.get("action").and_then(Value::as_str).unwrap_or("");
        let result = match action {
            "check" => self.check(),
            "download" | "resume" => self.start_download(body["automatic"] == true),
            "pause" => self.pause(),
            "cancel" => self.cancel(),
            "clear" => self.clear(),
            "recover" => {
                self.recover();
                ActionResult::ok()
            }
            _ => ActionResult::err("unsupported_update_action"),
        };
        let status = if result.ok {
            if matches!(action, "download" | "resume") {
                202
            } else {
                200
            }
        } else if action == "check" || result.error.as_deref() == Some("unsupported_update_action")
        {
            400
        } else {
            409
        };
        let mut body = if result.ok {
            serde_json::to_value(result).unwrap()
        } else {
            crate::errors::envelope(result.error.as_deref().unwrap_or("update_failed"))
        };
        body["state"] = self.snapshot();
        (status, body)
    }
    fn small_update_base(&self) -> Option<PathBuf> {
        if !self.config.small_updates || self.config.experimental_installer_files.is_some() {
            return None;
        }
        crate::small_updates::base(&self.config.staging_root, &self.config.current_version)
    }
    fn sweep(&self, keep: Option<&str>) -> Result<(), String> {
        let root = &self.config.staging_root;
        storage::validate_ancestors(root)?;
        if !root.exists() {
            return Ok(());
        }
        // A publisher halt still clears the entire staging area.
        let base = if !self.config.small_updates || root.join("update-publisher-halt.json").exists()
        {
            None
        } else {
            self.small_update_base()
        };
        for entry in std::fs::read_dir(root).map_err(|_| "update_clear_failed")? {
            let entry = entry.map_err(|_| "update_clear_failed")?;
            let name = entry.file_name();
            let name = name.to_str().ok_or("update_clear_failed")?;
            if Some(name) != keep
                && base.as_deref().and_then(std::path::Path::parent) != Some(entry.path().as_path())
                && name.starts_with(|c: char| c.is_ascii_digit())
                && name.contains('.')
                && feed::safe_version(name)
                && entry.path().is_dir()
            {
                storage::safe_remove_tree(root, &entry.path())?;
            }
        }
        Ok(())
    }
    fn verify_file(&self, candidate: &Candidate, path: &std::path::Path) -> Result<(), String> {
        let mut file = storage::open_file(path, false, false)?;
        if file
            .metadata()
            .map_err(|_| "update_staging_artifact_corrupt")?
            .len()
            != candidate.expected_total_bytes
        {
            return Err("update_staging_artifact_corrupt".into());
        }
        let mut hash = Sha512::new();
        let mut chunk = [0; 65536];
        loop {
            let count = file
                .read(&mut chunk)
                .map_err(|_| "update_staging_artifact_corrupt")?;
            if count == 0 {
                break;
            }
            hash.update(&chunk[..count]);
        }
        if STANDARD.encode(hash.finalize()) != candidate.sha512 {
            return Err("update_checksum_mismatch".into());
        }
        Ok(())
    }
    fn write_metadata(
        &self,
        candidate: &Candidate,
        phase: &str,
        count: u64,
        resumed: bool,
        etag: Option<&str>,
        modified: Option<&str>,
    ) -> Result<(), String> {
        let mut record = serde_json::to_value(candidate).unwrap();
        record["schema"] = json!("codevalanche-desktop-update-download-v1");
        record["bytesDownloaded"] = json!(count);
        record["etag"] = json!(etag);
        record["lastModified"] = json!(modified);
        record["phase"] = json!(phase);
        record["resumed"] = json!(resumed);
        record["restartCount"] = json!(0);
        record["updatedAt"] =
            json!(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        record["failure"] = Value::Null;
        storage::write_json(
            &self
                .config
                .staging_root
                .join(&candidate.version)
                .join("download.json"),
            &record,
        )
        .map_err(|_| "update_metadata_persist_failed".into())
    }
    fn transfer(&self, candidate: &Candidate, interrupted: bool) -> Result<(), String> {
        let dir = self.config.staging_root.join(&candidate.version);
        storage::create_dir(&dir)?;
        let partial = dir.join("installer.part");
        let final_path = dir.join(&candidate.file_name);
        if final_path.exists() {
            return Err("update_installer_promotion_collision".into());
        }
        let progress = |count: u64| {
            self.publish(json!({"status":"downloading","bytesDownloaded":count,"totalBytes":candidate.expected_total_bytes,"resumed":false}))
        };
        let small = self.config.small_updates && self.config.experimental_installer_files.is_none();
        let rebuilt = dir.join(crate::small_updates::REBUILT);
        let assembly = small
            .then(|| crate::small_updates::discard_interrupted(&dir, interrupted))
            .flatten();
        let reconstructed = if let Some(config) = &self.config.experimental_installer_files {
            crate::installer_files::reconstruct(
                config,
                candidate,
                &self.config.staging_root,
                &self.keys,
                self.transport.as_ref(),
                &self.stop,
                progress,
            )
        } else if small
            && rebuilt
                .try_exists()
                .map_err(|_| "update_staging_artifact_corrupt")?
        {
            // A real HTTP prefix takes precedence over any leftover local file.
            if storage::open_file(&partial, true, true)?
                .metadata()
                .map_err(|_| "update_staging_artifact_corrupt")?
                .len()
                == 0
            {
                true
            } else {
                storage::remove_file(&rebuilt)?;
                false
            }
        } else if let Some((assembly, base)) = assembly.zip(self.small_update_base()) {
            crate::small_updates::reconstruct(
                &base,
                candidate,
                assembly,
                &self.keys,
                self.transport.as_ref(),
                &self.stop,
                progress,
            )
        } else {
            false
        };
        if small && reconstructed {
            // Check the retained file against the current offer, including the
            // final disk read after the verifying notification. Only a failed
            // local check may fall through to an ordinary whole-file request.
            let attempt = self
                .verify_file(candidate, &rebuilt)
                .and_then(|()| self.finish_transfer(candidate, rebuilt.clone(), false, None, None));
            match attempt {
                Err(code)
                    if matches!(
                        code.as_str(),
                        "update_checksum_mismatch" | "update_staging_artifact_corrupt"
                    ) =>
                {
                    storage::remove_file(&rebuilt)?;
                    progress(0);
                }
                result => return result,
            }
        } else if reconstructed {
            if self.verify_file(candidate, &partial).is_ok() {
                return self.finish_transfer(candidate, partial, false, None, None);
            }
            storage::remove_file(&partial)?;
        }
        let mut file = storage::open_file(&partial, true, true)?;
        let mut count = file
            .metadata()
            .map_err(|_| "update_staging_artifact_corrupt")?
            .len();
        if count > candidate.expected_total_bytes {
            return Err("update_staging_artifact_corrupt".into());
        }
        // 1.1.70 Astra #16: every byte is already here. A `Range: bytes=N-`
        // past the end is answered 416, so check what was kept instead; only
        // bytes that fail the check are downloaded again, from the start.
        if count > 0 && count == candidate.expected_total_bytes {
            file.sync_all().map_err(|_| "update_transport_failed")?;
            drop(file);
            if self.verify_file(candidate, &partial).is_ok() {
                return self.finish_transfer(candidate, partial, true, None, None);
            }
            file = storage::open_file(&partial, true, true)?;
            file.set_len(0).map_err(|_| "update_transport_failed")?;
            count = 0;
        }
        let resumed = count > 0;
        let mut headers = BTreeMap::new();
        headers.insert("Accept-Encoding".into(), "identity".into());
        if count > 0 {
            headers.insert("Range".into(), format!("bytes={count}-"));
        }
        if self.stop.load(Ordering::SeqCst) != 0 {
            return self.stopped(candidate, &file, count, resumed);
        }
        let response = self.transport.get(HttpRequest {
            url: candidate.artifact_url.clone(),
            headers,
        });
        let mut response = match response {
            Ok(response) => response,
            Err(_) if self.stop.load(Ordering::SeqCst) != 0 => {
                return self.stopped(candidate, &file, count, resumed)
            }
            Err(_) => return Err("update_transport_failed".into()),
        };
        if self.stop.load(Ordering::SeqCst) != 0 {
            return self.stopped(candidate, &file, count, resumed);
        }
        if count > 0 && response.status == 200 {
            file.set_len(0).map_err(|_| "update_transport_failed")?;
            count = 0;
        } else if count > 0 && response.status == 206 {
            let want = format!(
                "bytes {}-{}/{}",
                count,
                candidate.expected_total_bytes - 1,
                candidate.expected_total_bytes
            );
            if response.headers.get("content-range") != Some(&want) {
                return Err("update_content_range_invalid".into());
            }
        } else if response.status == 416 {
            return Err("update_range_not_satisfiable".into());
        } else if response.status != 200 {
            return Err("update_transport_failed".into());
        }
        if response
            .headers
            .get("content-encoding")
            .is_some_and(|v| v != "identity")
        {
            return Err("update_total_mismatch".into());
        }
        if response
            .headers
            .get("content-length")
            .and_then(|s| s.parse::<u64>().ok())
            .is_some_and(|length| length != candidate.expected_total_bytes - count)
        {
            return Err("update_total_mismatch".into());
        }
        file.seek(SeekFrom::Start(count))
            .map_err(|_| "update_transport_failed")?;
        let etag = response.headers.get("etag").cloned();
        let modified = response.headers.get("last-modified").cloned();
        let mut chunk = [0; 65536];
        loop {
            if self.stop.load(Ordering::SeqCst) != 0 {
                return self.stopped(candidate, &file, count, resumed);
            }
            let bytes = match response.body.read(&mut chunk) {
                Ok(bytes) => bytes,
                Err(_) if self.stop.load(Ordering::SeqCst) != 0 => {
                    return self.stopped(candidate, &file, count, resumed)
                }
                Err(_) => return Err("update_transport_failed".into()),
            };
            if bytes == 0 {
                break;
            }
            if count + bytes as u64 > candidate.expected_total_bytes {
                return Err("update_total_mismatch".into());
            }
            crate::small_updates::write_or_release(&mut file, count, &chunk[..bytes], || {
                self.small_update_base()
            })
            .map_err(|_| "update_transport_failed")?;
            count += bytes as u64;
            self.publish(json!({"status":"downloading","bytesDownloaded":count,"totalBytes":candidate.expected_total_bytes,"resumed":resumed}));
        }
        file.sync_all().map_err(|_| "update_transport_failed")?;
        drop(file);
        if count != candidate.expected_total_bytes {
            return Err("update_transport_failed".into());
        }
        self.finish_transfer(
            candidate,
            partial,
            resumed,
            etag.as_deref(),
            modified.as_deref(),
        )
    }
    fn finish_transfer(
        &self,
        candidate: &Candidate,
        partial: PathBuf,
        resumed: bool,
        etag: Option<&str>,
        modified: Option<&str>,
    ) -> Result<(), String> {
        let dir = self.config.staging_root.join(&candidate.version);
        let count = candidate.expected_total_bytes;
        let final_path = dir.join(&candidate.file_name);
        if self.stop.load(Ordering::SeqCst) != 0 {
            self.publish(json!({"status":"paused"}));
            return Ok(());
        }
        self.publish(json!({"status":"verifying"}));
        self.verify_file(candidate, &partial)?;
        if self.stop.load(Ordering::SeqCst) != 0 {
            self.publish(json!({"status":"paused"}));
            return Ok(());
        }
        storage::promote(&partial, &final_path).map_err(|_| "update_installer_promotion_failed")?;
        if partial == dir.join(crate::small_updates::REBUILT) {
            storage::remove_file(&dir.join("installer.part"))
                .map_err(|_| "update_metadata_persist_failed")?;
        }
        self.write_metadata(
            candidate,
            "ready_to_install",
            count,
            resumed,
            etag,
            modified,
        )?;
        self.publish(json!({"status":"ready_to_install","bytesDownloaded":count,"failureCode":"","resumed":resumed}));
        Ok(())
    }
    fn stopped(
        &self,
        candidate: &Candidate,
        file: &std::fs::File,
        count: u64,
        resumed: bool,
    ) -> Result<(), String> {
        file.sync_all().map_err(|_| "update_transport_failed")?;
        if self.stop.load(Ordering::SeqCst) == 2 {
            self.publish(json!({"status":"available","bytesDownloaded":count}));
            return Ok(());
        }
        self.write_metadata(candidate, "paused", count, resumed, None, None)?;
        self.publish(json!({"status":"paused","bytesDownloaded":count}));
        Ok(())
    }
}

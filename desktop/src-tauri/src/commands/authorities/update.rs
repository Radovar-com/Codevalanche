//! The update authority (GO criterion 7).
//!
//! Two halves, delegating exactly where the Electron main process delegates:
//!
//! **The check/download lifecycle is the SIDECAR's.** `updates.getState` and the
//! action verbs map onto `/api/codevalanche-desktop/update/download`, the same
//! route `createCodevalancheDesktopUpdateFeedCheck` in `software-update.cjs`
//! posts `{ action }` to. The request goes through the shell's OWN loopback
//! proxy origin, which is what attaches the launch token and session cookie —
//! never a second door, and never direct feed access from the shell. The public
//! feed is reached by the sidecar, as it already is under Electron.
//!
//! **The staged-install lifecycle is native.** `observeRestart` owns the exact
//! activity acknowledgement, and the executable operations delegate into
//! [`super::update_handoff`]. There is no rollback door (owner, 11 Oct 2026:
//! no revert anywhere); every restart here is a forward install (`rollback:
//! false` in the acknowledgement it binds).
//! That unit re-resolves the version-only request, binds release-trusted signer
//! pins, drives the packaged Rust satellite, audits the lifecycle, and performs
//! controlled quiescence/exit. A headless or non-packaged configuration refuses
//! instead of fabricating success.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::sidecar_http::{request_json, SidecarHttpError};
#[path = "update_fn3.rs"]
pub mod fn3;
#[path = "update_idle.rs"]
pub(crate) mod idle;
#[path = "update_idle_cut.rs"]
mod idle_cut;

#[cfg(test)]
#[path = "update_backend_operations_tests.rs"]
mod backend_admission_tests;
#[cfg(all(test,windows))]
#[path = "update_backend_process_tests.rs"]
mod backend_process_tests;
#[path = "update_install_on_quit.rs"]
mod install_on_quit;
#[path = "update_backend_parked.rs"] mod backend_parked; // #81
#[path = "update_agent_turn_custody.rs"] pub(crate) mod agent_turn_custody_control;
#[cfg(test)]
#[path = "update_install_on_quit_tests.rs"]
mod install_on_quit_tests;

// DOWNLOAD_ROUTE (the sidecar's route) is generated from CODEVALANCHE_DESKTOP_UPDATE_ENDPOINT;
// generate-wire-constants.mjs refuses it unless app/<route>/route.ts exists.
include!("update_wire_constants.generated.rs");

/// A headless or non-packaged shell has no native handoff authority to invoke.
pub const HANDOFF_NOT_PACKAGED: &str = "update_handoff_not_packaged";

/// `observationTtlMs` in `staged-install.cjs`.
const OBSERVATION_TTL: Duration = Duration::from_secs(60);
/// The same 128-entry ceiling the `.cjs` keeps on outstanding observations.
const MAX_OBSERVATIONS: usize = 128;

pub struct UpdateConfig {
    /// The shell's own loopback proxy origin, e.g. `http://127.0.0.1:41234`.
    pub proxy_origin: String,
    pub user_data_path: PathBuf,
    pub current_version: String,
    pub handoff: Option<std::sync::Arc<super::update_handoff::UpdateHandoffAuthority>>,
}

#[derive(Clone)]
struct Observation {
    fingerprint: String,
    version: String,
    rollback: bool,
    expires_at_ms: u128,
}

pub struct UpdateAuthorityImpl {
    config: UpdateConfig,
    observations: Mutex<BTreeMap<String, Observation>>,
    activity: Mutex<ActivityGateState>,
    activity_changed: Condvar,
    backend_activity_observer: Mutex<Option<std::sync::Arc<dyn Fn() + Send + Sync>>>,
    global_idle_observer: Mutex<Option<std::sync::Arc<dyn Fn() -> Result<Value, &'static str> + Send + Sync>>>,
    prefix_cache_leases: Mutex<super::prefix_cache_cutover::PrefixCacheLeaseStore>,
    /// Owner, 10 Oct 2026: the one install armed for when the app has quit.
    quit_install: Mutex<Option<install_on_quit::QuitInstall>>,
}

struct BackendFreeze {
    id: String,
    generation: Option<String>,
    handoff_started: bool,
    sealed_epoch: Option<u64>,
    /// Only native stop/verified containment may retire this original generation.
    retired_generation: bool,
}

/// Application updates only authorize an idle, drained cut.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RestartConsent {
    /// Nothing was running: the handoff waits for a drained cut, as before.
    NothingRunning,
}

struct ActivityGateState {
    backend: super::update_backend_operations::BackendOperations,
    backend_freeze: Option<BackendFreeze>,
    snapshot: Option<Value>,
    epoch: u64,
    quiescing: bool,
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default()
}

fn failure(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

pub(super) fn project_managed_open_result(mut result: Value) -> Value {
    if result.get("ok").and_then(Value::as_bool) != Some(true) {
        return failure(result.get("error").and_then(Value::as_str).unwrap_or("update_handoff_failed"));
    }
    if let Some(object) = result.as_object_mut() {
        if object.get("audited").and_then(Value::as_bool) == Some(true) {
            object.remove("audited");
        }
    }
    result
}

impl UpdateAuthorityImpl {
    pub(crate) fn unpublished_backend_operations(&self, generation: &str, after: Option<&(String,String)>) -> Value {
        self.activity.lock().map(|state| state.backend.unpublished_candidates(generation, after))
            .unwrap_or_else(|_| failure("update_activity_unavailable"))
    }

    pub(crate) fn settle_unpublished_backend_operation(&self, request: &super::update_backend_operations::UnpublishedSettlementRequest) -> Value {
        let Ok(mut state) = self.activity.lock() else { return failure("update_activity_unavailable"); };
        let Some(epoch) = state.epoch.checked_add(1) else { return failure("update_activity_epoch_exhausted"); };
        let (response, changed) = state.backend.settle_unpublished(request);
        if changed { state.epoch = epoch; }
        response
    }
    pub(crate) fn backend_power_activity(&self) -> super::update_backend_operations::BackendPowerActivity {
        self.activity.lock().map(|state| state.backend.power_activity()).unwrap_or_default()
    }

    pub(crate) fn set_backend_activity_observer(&self, observer: std::sync::Arc<dyn Fn() + Send + Sync>) {
        *self.backend_activity_observer.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(observer);
    }
    pub(crate) fn set_global_idle_observer(&self, observer: std::sync::Arc<dyn Fn() -> Result<Value, &'static str> + Send + Sync>) {
        *self.global_idle_observer.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(observer);
    }

    pub(crate) fn notify_backend_activity(&self) {
        let observer = self.backend_activity_observer.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        if let Some(observer) = observer { observer(); }
    }
    pub fn new(config: UpdateConfig) -> Self {
        Self {
            config,
            observations: Mutex::new(BTreeMap::new()),
            activity_changed: Condvar::new(),
            backend_activity_observer: Mutex::new(None),
            global_idle_observer: Mutex::new(None),
            prefix_cache_leases: Mutex::new(Default::default()),
            quit_install: Mutex::new(None),
            activity: Mutex::new(ActivityGateState {
                backend: Default::default(),
                backend_freeze: None,
                snapshot: None,
                epoch: 0,
                quiescing: false,
            }),
        }
    }

    /// Test seam for the activity snapshot the quiescence check reads.
    #[cfg(test)]
    fn set_activity(&self, snapshot: Value) {
        let mut activity = self.activity.lock().expect("activity");
        activity.snapshot = Some(snapshot);
        activity.epoch = activity.epoch.wrapping_add(1);
    }

    /// Mirrors an accepted `power.publishActivity` request into the updater's
    /// acknowledgement ledger. The command adapter has already validated the
    /// request; this repeat still drops anything outside the closed vocabulary
    /// so a future direct caller cannot manufacture restart evidence.
    #[cfg(test)]
    fn record_activity_publication(&self, request: &Value) {
        let _ = self.publish_activity(request, || json!({ "ok": true }));
    }

    pub(crate) fn publish_activity<F>(&self, request: &Value, publish: F) -> Value
    where
        F: FnOnce() -> Value,
    {
        let Ok(mut activity) = self.activity.lock() else {
            return failure("update_activity_unavailable");
        };
        let snapshot = Self::snapshot_from_publication(request);
        if activity.quiescing {
            // The cut closes admission, not settlement. A producer may withdraw
            // existing claims, but cannot introduce or change one while drain
            // is waiting. Unknown coverage never becomes a synthetic empty set.
            let valid_cut = activity.backend_freeze.as_ref().is_some_and(|cut|
                !cut.handoff_started && cut.generation == activity.backend.generation);
            let previous = activity.snapshot.as_ref().and_then(Self::normalize_activity);
            let downward = previous.as_ref().and_then(|old| old["claims"].as_array())
                .zip(snapshot["claims"].as_array())
                .is_some_and(|(old, next)| next.iter().all(|claim| old.contains(claim)));
            let complete = request["claims"].as_array().zip(snapshot["claims"].as_array())
                .is_some_and(|(raw, normalized)| raw.len() == normalized.len());
            if !valid_cut || !downward || !complete {
                return failure("update_restart_quiescing");
            }
        }
        let Some(next_epoch) = activity.epoch.checked_add(1) else {
            return failure("update_activity_epoch_exhausted");
        };
        let answer = publish();
        if answer.get("ok").and_then(Value::as_bool) != Some(true) {
            return answer;
        }
        activity.snapshot = Some(snapshot);
        activity.epoch = next_epoch;
        self.activity_changed.notify_all();
        answer
    }

    fn snapshot_from_publication(request: &Value) -> Value {
        let mut claims = Vec::<Value>::new();
        let mut work_ids = std::collections::BTreeSet::<String>::new();
        for candidate in request
            .get("claims")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(kind) = candidate.get("kind").and_then(Value::as_str) else {
                continue;
            };
            if !matches!(kind, "agent_run" | "automation_run") {
                continue;
            }
            let Some(work_id) = candidate
                .get("workId")
                .and_then(Value::as_str)
                .filter(|work_id| !work_id.is_empty())
            else {
                continue;
            };
            if !work_ids.insert(work_id.to_owned()) {
                continue;
            }
            claims.push(json!({
                "ownerId": "renderer:studio",
                "kind": kind,
                "workId": work_id,
            }));
        }
        claims.sort_by_key(crate::canonical_json::sorted_string);
        let mut kinds = claims
            .iter()
            .filter_map(|claim| claim.get("kind").and_then(Value::as_str).map(str::to_owned))
            .collect::<Vec<_>>();
        kinds.sort_unstable();
        kinds.dedup();
        json!({
            "activeTaskCount": claims.len(),
            "kinds": kinds,
            "owners": if claims.is_empty() { json!([]) } else { json!(["renderer:studio"]) },
            "claims": claims,
        })
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        match path {
            "updates.getState" => self.get_state(),
            "updates.observeRestart" => self.observe_restart(request),
            "updates.openStagedInstaller" => self.open_staged_installer(request),
            "updates.installAndRestart" => self.install_and_restart(request),
            "updates.installOnQuit" => self.arm_install_on_quit(request),
            _ => failure("unsupported_update_action"),
        }
    }

    fn handoff(&self) -> Option<&super::update_handoff::UpdateHandoffAuthority> {
        self.config.handoff.as_deref()
    }

    fn request_version<'a>(&self, request: &'a Value) -> Option<&'a str> {
        request
            .get("version")
            .and_then(Value::as_str)
            .filter(|version| {
                !version.is_empty()
                    && version.len() <= 64
                    && version.as_bytes()[0].is_ascii_alphanumeric()
                    && version.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'_' | b'-')
                    })
            })
    }

    fn open_staged_installer(&self, request: &Value) -> Value {
        let Some(_version) = self.request_version(request) else {
            return failure("staged_installer_version_invalid");
        };
        // Opening an unmanaged wizard could install after work resumed. The
        // compatibility action uses the same bounded managed idle handoff.
        project_managed_open_result(self.install_and_restart(request))
    }

    fn install_and_restart(&self, request: &Value) -> Value {
        let rollback = false;
        let Some(version) = self.request_version(request) else {
            return failure("staged_installer_version_invalid");
        };
        // The packaging check is FIRST because it is the only side-effect-free
        // one. `authorize_restart_epoch` SPENDS the acknowledgement nonce, so a
        // shell that can never hand off has to refuse before the one-shot
        // acknowledgement is burned — otherwise the owner acknowledges a
        // restart, is refused for an unrelated reason, and is asked to
        // acknowledge the very same restart a second time.
        if self.handoff().is_none() {
            return failure(HANDOFF_NOT_PACKAGED);
        }
        let (epoch, consent) = match self.authorize_restart_consent(request, version, rollback) {
            Ok(authorized) => authorized,
            Err(refusal) => return refusal,
        };
        self.install_with_consent(request, version, rollback, epoch, consent)
    }

    /// One action against the sidecar route, through the proxy.
    fn post_action(&self, action: &str) -> Result<Value, SidecarHttpError> {
        let response = request_json(
            &self.config.proxy_origin,
            DOWNLOAD_ROUTE,
            Some(&json!({ "action": action })),
            None,
        )?;
        Ok(response.body.unwrap_or(Value::Null))
    }

    /// `updates.getState`, projected into the DesktopHost contract shape.
    ///
    /// The sidecar's own state carries transfer counters (`bytesDownloaded`,
    /// `totalBytes`); the renderer's contract wants a percent and the release
    /// metadata. The projection is explicit rather than a passthrough so a
    /// sidecar field appearing or vanishing cannot silently reshape the answer
    /// the Studio reads.
    fn get_state(&self) -> Value {
        let response = match request_json(&self.config.proxy_origin, DOWNLOAD_ROUTE, None, None) {
            Ok(response) => response,
            Err(error) => return failure(error.code()),
        };
        let Some(state) = response.body.as_ref().and_then(|body| body.get("state")) else {
            return failure("update_check_response_invalid");
        };
        json!(self.project_state(state))
    }

    fn project_state(&self, state: &Value) -> BTreeMap<String, Value> {
        let text = |key: &str| {
            state
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let downloaded = state
            .get("bytesDownloaded")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let total = state
            .get("totalBytes")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let percent = if total > 0.0 {
            ((downloaded / total) * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        };
        let sidecar_status = text("status");
        // The sidecar's vocabulary is wider than the contract's. Each mapping is
        // stated; an unknown status becomes `error` rather than being passed
        // through as a value the renderer has no branch for.
        let status = match sidecar_status.as_str() {
            "idle" | "checking" | "up-to-date" | "available" | "downloading" | "downloaded"
            | "installing" => sidecar_status.clone(),
            // W3-F1: the sidecar's terminal staging status is now
            // `ready_to_install` — the word its own durable audit record has
            // always used. The host contract's enum is the narrower renderer
            // vocabulary and keeps `downloaded`, so the two names for one
            // state are reconciled here rather than by widening a contract the
            // renderer already branches on.
            "ready_to_install" => "downloaded".to_owned(),
            "paused" | "verifying" => "downloading".to_owned(),
            "failed" | "recovery-required" => "error".to_owned(),
            _ => "error".to_owned(),
        };
        let current_version = {
            let reported = text("currentVersion");
            if reported.is_empty() {
                self.config.current_version.clone()
            } else {
                reported
            }
        };
        let mut projected = BTreeMap::new();
        projected.insert("status".to_owned(), json!(status));
        projected.insert("currentVersion".to_owned(), json!(current_version));
        projected.insert("latestVersion".to_owned(), json!(text("latestVersion")));
        projected.insert("percent".to_owned(), json!(percent));
        // The failure code is the only message the sidecar carries, and it is a
        // code rather than prose — which is what the contract bounds.
        projected.insert("message".to_owned(), json!(text("failureCode")));
        projected.insert(
            "enabled".to_owned(),
            json!(state
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false)),
        );
        // The sidecar state carries no release metadata; the contract's fields
        // stay empty rather than being invented from the version string.
        projected.insert("releaseNotes".to_owned(), json!(""));
        projected.insert("releaseName".to_owned(), json!(""));
        projected.insert("releaseDate".to_owned(), json!(""));
        projected.insert("updateMode".to_owned(), json!("optional"));
        projected.insert("minimumSupportedVersion".to_owned(), json!(""));
        let last_install = super::install_rollback_recovery::last_install_state(
            &self.config.user_data_path,
            &self.config.current_version,
        );
        projected.insert("lastInstall".to_owned(), last_install);
        projected
    }

    /// Runs one `check` and reports the candidate answer.
    ///
    /// Exposed for the live proof: the same POST the Electron menu's "Check for
    /// Updates" performs, against the same route.
    pub fn check(&self) -> Result<Value, &'static str> {
        let body = self.post_action("check").map_err(SidecarHttpError::code)?;
        let Some(state) = body.get("state") else {
            return Err("update_check_response_invalid");
        };
        Ok(json!({
            "ok": body.get("ok").and_then(Value::as_bool).unwrap_or(false),
            "error": body.get("error").cloned().unwrap_or(Value::Null),
            "state": json!(self.project_state(state)),
        }))
    }

    /// The activity snapshot the quiescence gate reads, validated exactly as
    /// `readActivity` in `staged-install.cjs` validates it.
    fn read_activity(&self) -> Option<Value> {
        let activity = self.activity.lock().ok()?;
        Self::aggregate_activity(&activity)
    }

    fn aggregate_activity(activity: &ActivityGateState) -> Option<Value> {
        // Until all legacy producers migrate, missing/invalid renderer coverage
        // remains unknown. A backend publication cannot manufacture its absence.
        let mut snapshot = Self::normalize_activity(activity.snapshot.as_ref()?)?;
        let claims = snapshot.get_mut("claims")?.as_array_mut()?;
        // For migrated runs the renderer is only a projection. Native retains
        // the run through settlement, including Unknown and Released, so a
        // stale viewer cannot duplicate work or keep a proved-finished run alive.
        // Other legacy kinds still require their own coverage.
        claims.retain(|claim| !(claim["kind"].as_str() == Some("agent_run")
            && claim["workId"].as_str().is_some_and(|id| activity.backend.owns_durable_run(id))));
        claims.extend(activity.backend.claims());
        let mut kinds = claims
            .iter()
            .filter_map(|c| c.get("kind").and_then(Value::as_str).map(str::to_owned))
            .collect::<Vec<_>>();
        let mut owners = claims
            .iter()
            .filter_map(|c| c.get("ownerId").and_then(Value::as_str).map(str::to_owned))
            .collect::<Vec<_>>();
        kinds.sort_unstable();
        kinds.dedup();
        owners.sort_unstable();
        owners.dedup();
        claims.sort_by_key(crate::canonical_json::sorted_string);
        let count = claims.len();
        snapshot["activeTaskCount"] = json!(count);
        snapshot["kinds"] = json!(kinds);
        snapshot["owners"] = json!(owners);
        Some(snapshot)
    }

    /// Called only by native sidecar supervision, never the renderer command map.
    pub(crate) fn register_backend_generation(&self, generation: &str) -> Value {
        self.register_backend_generation_for_process(generation, None)
    }

    pub(crate) fn register_backend_generation_for_process(&self, generation: &str, identity: Option<uuid::Uuid>) -> Value {
        let Ok(mut state) = self.activity.lock() else {
            return failure("update_activity_unavailable");
        };
        let Some(next_epoch) = state.epoch.checked_add(1) else {
            return failure("update_activity_epoch_exhausted");
        };
        if state.backend_freeze.as_ref().is_some_and(|cut| cut.handoff_started)
            && state.backend.generation.as_deref() != Some(generation) {
            return failure("backend_generation_restart_cut");
        }
        match state.backend.register_generation_owned(generation, identity) {
            Ok(changed) => {
                if changed {
                    state.epoch = next_epoch;
                }
                drop(state); self.end_parked_backend_processes(false); // #81: the replaced sidecar's kept processes end; their runs are settled
                json!({"ok":true})
            }
            Err(error) => failure(error),
        }
    }

    pub(crate) fn record_backend_containment(&self, receipt: &crate::contained_process::ContainmentReceipt) -> Value {
        let children = {
            let Ok(mut state) = self.activity.lock() else { return failure("update_activity_unavailable"); };
            let Some(next_epoch) = state.epoch.checked_add(1) else { return failure("update_activity_epoch_exhausted"); };
            let continuation=state.backend_freeze.as_ref().and_then(|cut|cut.generation.clone())
                .filter(|generation|self.armed_idle_quit_cut(&state,generation)
                    && state.backend.generation_matches_containment(generation,receipt));
            match state.backend.record_containment(receipt) {
                Ok(changed) => { if changed {
                    state.epoch = next_epoch;
                    if continuation.as_ref().is_some_and(|generation|state.backend.generation_is_contained(generation)) {
                        Self::continue_retired_idle_cut(&mut state);
                    }
                } },
                Err(error) => return failure(error),
            }
            state.backend.contained_native_processes()
        };
        // Native-launched providers are not sidecar descendants. Each owned Job
        // must close independently; no OS wait is performed under activity.
        let deadline=std::time::Instant::now()+Duration::from_secs(2);
        for child in children {
            if let Err(error)=child.stop(deadline.saturating_duration_since(std::time::Instant::now())) {
                return json!({"ok":false,"error":"backend_native_containment_pending","reason":error.to_string()});
            }
        }
        self.end_parked_backend_processes(false); // #81: a contained generation's parked runs release with the settlement they carry
        self.notify_backend_activity();
        json!({"ok":true})
    }

    pub(crate) fn spawn_backend_process(&self,request:&super::backend_owned_process::NativeSpawnRequest)->Value {
        self.spawn_backend_process_until_stop(request, || false)
    }

    fn spawn_backend_process_until_stop(&self, request: &super::backend_owned_process::NativeSpawnRequest,
        stop_requested: impl Fn() -> bool) -> Value {
        self.spawn_backend_process_with_custody(request, stop_requested,
            |cancellation| self.create_turn_owned_process(request, cancellation))
    }

    fn spawn_backend_process_with(&self,request:&super::backend_owned_process::NativeSpawnRequest,
        create:impl FnOnce(std::sync::Arc<std::sync::atomic::AtomicBool>)->Result<std::sync::Arc<super::backend_owned_process::BackendOwnedProcess>,String>)->Value {
        self.spawn_backend_process_with_custody(request,||false,|cancel| create(cancel).map(|process| agent_turn_custody_control::TurnNativeCreation { process, custody:None, lease:None }))
    }
    fn spawn_backend_process_with_custody(&self,request:&super::backend_owned_process::NativeSpawnRequest,
        stop_requested:impl Fn()->bool,
        create:impl FnOnce(std::sync::Arc<std::sync::atomic::AtomicBool>)->Result<agent_turn_custody_control::TurnNativeCreation,String>)->Value {
        use super::update_backend_operations::NativeSpawnBegin;
        let cancellation={
            let Ok(mut state)=self.activity.lock()else{return failure("update_activity_unavailable")};
            let Some(next)=state.epoch.checked_add(1)else{return failure("update_activity_epoch_exhausted")};
            let freezing=state.quiescing;
            match state.backend.begin_native_spawn(request,freezing){
                Ok(NativeSpawnBegin::Existing(response))=>return response,
                Ok(NativeSpawnBegin::Create(cancellation))=>{state.epoch=next;cancellation},
                Err(refusal)=>return refusal,
            }
        };
        // The pending record remains visible while CreateProcess runs outside
        // both the activity and capability locks. It cannot drain or release.
        let mut created=create(cancellation.clone());
        let mut capture_retry=request.agent_turn_custody.is_some();
        let response=loop {let response=match created {
            Err(reason)=>json!({"ok":false,"error":"backend_process_creation_failed","reason":reason}),
            Ok(mut creation)=>{
                let stopped = || stop_requested() || cancellation.load(std::sync::atomic::Ordering::Acquire);
                let baseline_ready = !stopped() && (request.agent_turn_custody.is_none()
                    || crate::native_composition::agents_owners_write_safety::wait_before_first_write(
                        &request.run_id, stopped));
                // On Windows the child is suspended during Git capture. Arm
                // its exact custody only now, and hold the lease through resume.
                #[cfg(windows)]
                let armed = if baseline_ready && !stopped() {
                    self.arm_turn_owned_process(request, &mut creation)
                } else {
                    Ok(())
                };
                #[cfg(not(windows))]
                let armed: Result<(), String> = Ok(());
                let process=&creation.process;
                // A stopped child still owns a process identity and pipes
                // that the run must be able to settle.
                let launch_live={
                    let Ok(mut state)=self.activity.lock()else{
                        let _=process.stop(Duration::from_secs(2));return failure("update_activity_unavailable");
                    };
                    let freezing=state.quiescing;
                    let live=state.backend.attach_native_creation(request,process.clone(),freezing);
                    if let Some(next)=state.epoch.checked_add(1){state.epoch=next;live}else{false}
                };
                if baseline_ready && launch_live && !stopped() {
                    let failure_code = if armed.is_ok() {
                        "backend_process_resume_refused"
                    } else {
                        "backend_process_creation_failed"
                    };
                    match armed.and_then(|()| process.resume()){
                        Ok(())=>{let mut answer=json!({"ok":true,"processIdentity":process.identity(),"pid":process.pid(),"outputWaitMaxMs":super::backend_owned_process::OUTPUT_WAIT_MAX_MS});if let Some(custody)=&creation.custody{answer["agentTurnCustody"]=json!(custody);}answer},
                        Err(reason)=>{
                            let contained=process.stop(Duration::from_secs(2)).is_ok();
                            let retry=capture_retry&&contained&&process.never_started_confirmed()&&!stopped();
                            let failure=json!({"ok":false,"error":failure_code,"processIdentity":process.identity(),"reason":reason});
                            if retry {
                                capture_retry=false;
                                // Retire the existing proof authority only after
                                // the contained process proved it never started.
                                let invalidated = match creation.lease.take() {
                                    Some(lease) => lease.invalidate(),
                                    None => self.invalidate_failed_turn_capture(request),
                                };
                                drop(creation);
                                if invalidated.is_ok() && !stopped(){
                                    created=self.create_without_turn_capture(request,cancellation.clone());
                                    continue;
                                }
                            }
                            failure
                        },
                    }
                }else{
                    let result=process.stop(Duration::from_secs(2));
                    json!({"ok":false,"error":"backend_process_creation_retired","processIdentity":process.identity(),"contained":result.is_ok()})
                }
            },
        };break response;};
        let Ok(mut state)=self.activity.lock()else{return failure("update_activity_unavailable")};
        let response=state.backend.finish_native_creation(request,response);
        if let Some(next)=state.epoch.checked_add(1){state.epoch=next;}
        response
    }

    pub(crate) fn backend_process_io(&self,request:&super::backend_owned_process::NativeIoRequest)->Value{
        let process={let Ok(state)=self.activity.lock()else{return failure("update_activity_unavailable")};match state.backend.native_process_for_io(request){Ok(child)=>child,Err(refusal)=>return refusal}};
        process.io(request)
    }
    pub(crate) fn cancel_backend_process(&self,request:&super::backend_owned_process::NativeCancelRequest)->Value{
        let process={let Ok(mut state)=self.activity.lock()else{return failure("update_activity_unavailable")};match state.backend.cancel_native_process(request){Ok(child)=>child,Err(refusal)=>return refusal}};
        match process {None=>json!({"ok":true,"contained":false,"pendingCreation":true}),Some(child)=>match child.stop(Duration::from_secs(2)){
            Ok(_)=>json!({"ok":true,"contained":true,"processIdentity":child.identity()}),Err(error)=>json!({"ok":false,"error":"backend_process_stop_unconfirmed","reason":error.to_string()}),
        }}
    }

    pub(crate) fn retire_backend_generation(&self, generation: &str) -> Value {
        self.retire_backend_generation_inner(generation,false)
    }

    /// Native control has already revoked its held capability for teardown.
    pub(crate) fn stop_backend_generation(&self,generation:&str)->Value {
        self.retire_backend_generation_inner(generation,true)
    }

    fn retire_backend_generation_inner(&self,generation:&str,native_stop:bool)->Value {
        let Ok(mut state) = self.activity.lock() else { return failure("update_activity_unavailable"); };
        let Some(next_epoch) = state.epoch.checked_add(1) else { return failure("update_activity_epoch_exhausted"); };
        let continuation=native_stop && self.armed_idle_quit_cut(&state,generation);
        if state.backend.retire_generation(generation) {
            state.epoch = next_epoch;
            if continuation { Self::continue_retired_idle_cut(&mut state); }
        }
        drop(state);
        self.notify_backend_activity();
        json!({"ok":true})
    }

    fn armed_idle_quit_cut(&self,state:&ActivityGateState,generation:&str)->bool {
        state.quiescing && state.backend.outstanding()==0
            && Self::aggregate_activity(state).is_some_and(|snapshot|snapshot["activeTaskCount"].as_u64()==Some(0))
            && state.backend_freeze.as_ref().is_some_and(|cut|cut.generation.as_deref()==Some(generation)
                && cut.handoff_started && cut.sealed_epoch==Some(state.epoch)
                && (cut.generation==state.backend.generation || cut.retired_generation && state.backend.generation.is_none())
                && self.quit_install.lock().ok().is_some_and(|armed|armed.as_ref().is_some_and(|armed|armed.freeze==cut.id)))
    }

    fn continue_retired_idle_cut(state:&mut ActivityGateState) {
        if state.backend.generation.is_none() && state.backend.outstanding()==0
            && Self::aggregate_activity(state).is_some_and(|snapshot|snapshot["activeTaskCount"].as_u64()==Some(0)) {
            if let Some(cut)=state.backend_freeze.as_mut() {cut.retired_generation=true;cut.sealed_epoch=Some(state.epoch);}
        }
    }

    pub(crate) fn settle_contained_backend_operation(&self, request: &super::update_backend_operations::ContainedSettlementRequest) -> Value {
        self.settle_contained_with_output_drain(request, |process|
            process.drain_retired_output(Duration::from_secs(2)))
    }

    fn settle_contained_with_output_drain(&self, request: &super::update_backend_operations::ContainedSettlementRequest,
        drain: impl FnOnce(&super::backend_owned_process::BackendOwnedProcess) -> Result<(), &'static str>) -> Value {
        let process = {
            let Ok(state) = self.activity.lock() else { return failure("update_activity_unavailable"); };
            match state.backend.contained_settlement_process(request) { Ok(process) => process, Err(error) => return error }
        };
        // The old sidecar cannot consume its pipes after containment. Only an
        // exact, verified settlement request may discard this abandoned output,
        // and never while a process is live or while holding admission.
        if let Some(process) = process {
            if let Err(error) = drain(&process) { return failure(error); }
        }
        let Ok(mut state) = self.activity.lock() else { return failure("update_activity_unavailable"); };
        let Some(next_epoch) = state.epoch.checked_add(1) else { return failure("update_activity_epoch_exhausted"); };
        let (response, changed) = state.backend.settle_contained(request);
        if changed { state.epoch = next_epoch; }
        response
    }
    pub(crate) fn settle_current_backend_operation(&self,request:&super::update_backend_operations::ContainedSettlementRequest)->Value{
        let Ok(mut state)=self.activity.lock()else{return failure("update_activity_unavailable")};
        let Some(next)=state.epoch.checked_add(1)else{return failure("update_activity_epoch_exhausted")};
        let (response,changed)=state.backend.settle_current(request);if changed{state.epoch=next;}response
    }

    /// Private authenticated-generation adapter only. This is not in invoke().
    pub(crate) fn apply_backend_operation(
        &self,
        request: &super::update_backend_operations::OperationRequest,
    ) -> Value {
        let Ok(mut state) = self.activity.lock() else {
            return failure("update_activity_unavailable");
        };
        let Some(next_epoch) = state.epoch.checked_add(1) else {
            return failure("update_activity_epoch_exhausted");
        };
        let freezing = state.quiescing;
        let (response, changed) = state.backend.apply(request, freezing);
        if changed {
            state.epoch = next_epoch;
        }
        response
    }

    #[cfg(test)]
    pub(crate) fn set_activity_for_test(&self, snapshot: Value) { self.set_activity(snapshot); }

    pub(crate) fn reject_untrusted_prefix_cache_cutover(&self) -> Value {
        failure("prefix_cache_trusted_quiescence_required")
    }

    /// Internal trusted-producer adapter; renderer/signed caller JSON never reaches it.
    pub(crate) fn seal_prefix_cache_cutover(&self,
        receipt: &super::update_backend_operations::PrefixCacheQuiescenceReceipt) -> Value {
        let Ok(mut state) = self.activity.lock() else { return failure("update_activity_unavailable"); };
        if state.quiescing { return failure("update_restart_quiescing"); }
        if Self::aggregate_activity(&state).and_then(|snapshot|
            snapshot["activeTaskCount"].as_u64()) != Some(0) {
            return failure("prefix_cache_product_activity_live");
        }
        let Some(next_epoch) = state.epoch.checked_add(1) else {
            return failure("update_activity_epoch_exhausted");
        };
        let (response, changed) = state.backend.seal_prefix_cache_cutover(receipt);
        if changed { state.epoch = next_epoch; }
        response
    }

    /// Fresh check immediately before a generation opens writable cache state.
    pub(crate) fn admit_prefix_cache_writer(&self,
        request: &super::update_backend_operations::PrefixCacheWriterAdmission) -> Value {
        let Ok(state) = self.activity.lock() else { return failure("update_activity_unavailable"); };
        if state.quiescing { return failure("update_restart_quiescing"); }
        let context = match state.backend.prefix_cache_admission_context(request) {
            Ok(context) => context,
            Err(error) => return failure(error),
        };
        drop(state);
        self.prefix_cache_leases.lock().map(|mut leases| leases.issue(&context))
            .unwrap_or_else(|_| failure("prefix_cache_lease_state_unavailable"))
    }

    pub(crate) fn settle_prefix_cache_lease(&self,
        request: &super::update_backend_operations::PrefixCacheLeaseSettlement) -> Value {
        let Ok(state) = self.activity.lock() else { return failure("update_activity_unavailable"); };
        if state.backend.generation.as_deref() != Some(request.generation.as_str()) {
            return failure("prefix_cache_generation_stale");
        }
        drop(state);
        self.prefix_cache_leases.lock().map(|mut leases| leases.settle(
            &request.generation, &request.operation_id, &request.request_lease_id,
            &request.request_lease_digest, &request.transaction_receipt_sha256,
        )).unwrap_or_else(|_| failure("prefix_cache_lease_state_unavailable"))
    }

    pub(crate) fn validate_backend_execution(
        &self,
        generation: &str,
        operation_id: &str,
        nonce: &str,
        run_id: &str,
        request_sha256: &str,
    ) -> bool {
        self.activity.lock().is_ok_and(|state| {
            state
                .backend
                .execution_is_live(generation, operation_id, nonce, run_id, request_sha256)
        })
    }

    /// Native-only first half of drain; no callbacks/waits under the activity lock.
    fn begin_backend_freeze(&self, authorized_epoch: u64) -> Result<String, Value> {
        let mut state = self
            .activity
            .lock()
            .map_err(|_| failure("update_activity_unavailable"))?;
        if state.quiescing || state.epoch != authorized_epoch {
            return Err(failure("update_activity_acknowledgement_stale"));
        }
        let id = uuid::Uuid::new_v4().to_string();
        state.backend_freeze = Some(BackendFreeze {
            id: id.clone(),
            generation: state.backend.generation.clone(),
            handoff_started: false,
            sealed_epoch: None,
            retired_generation: false,
        });
        state.quiescing = true;
        state.backend.cancel_pending_creations_for_freeze();
        Ok(id)
    }

    fn backend_freeze_drained(&self, freeze_id: &str) -> bool {
        let Ok(state) = self.activity.lock() else {
            return false;
        };
        state.quiescing
            && state.backend_freeze.as_ref().is_some_and(|cut| {
                cut.id == freeze_id && cut.generation == state.backend.generation
            })
            && state.backend.outstanding() == 0
            && Self::aggregate_activity(&state).is_some_and(|snapshot|
                snapshot["activeTaskCount"].as_u64() == Some(0))
    }

    fn seal_backend_freeze(&self, freeze_id: &str, timeout: Duration) -> Result<(), Value> {
        let deadline = std::time::Instant::now() + timeout; let mut parked_ended = false; // #81
        loop {
            let mut state = self.activity.lock().map_err(|_| failure("update_activity_unavailable"))?;
            if !state.quiescing || !state.backend_freeze.as_ref().is_some_and(|cut|
                cut.id == freeze_id && cut.generation == state.backend.generation && !cut.handoff_started) {
                return Err(failure("update_backend_freeze_stale"));
            }
            if state.backend.outstanding() == 0 && Self::aggregate_activity(&state)
                .is_some_and(|snapshot| snapshot["activeTaskCount"].as_u64() == Some(0)) {
                if !parked_ended && !state.backend.parked_processes(true).is_empty() { drop(state); parked_ended = true; self.end_parked_backend_processes(true); continue; } // #81: an idle kept process ends like a Stop before the cut seals
                let epoch = state.epoch;
                let cut = state.backend_freeze.as_mut().expect("validated cut");
                cut.handoff_started = true;
                cut.sealed_epoch = Some(epoch);
                return Ok(());
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() { return Err(failure("update_backend_drain_incomplete")); }
            // Release admission while existing owners settle. Bounded timed
            // observation also covers native phase changes without a publisher.
            let waited = self.activity_changed.wait_timeout(state, remaining.min(Duration::from_millis(100)))
                .map_err(|_| failure("update_activity_unavailable"))?;
            drop(waited);
        }
    }

    /// Reopens only this still-current admission cut when the managed handoff
    /// confirms that the runtime remained intact.
    fn thaw_backend_freeze(
        &self,
        freeze_id: &str,
        disposition: super::update_handoff::InstallDisposition,
    ) -> Value {
        if disposition != super::update_handoff::InstallDisposition::RuntimeIntact {
            return failure("update_runtime_not_intact");
        }
        let Ok(mut state) = self.activity.lock() else {
            return failure("update_activity_unavailable");
        };
        // A drained cut reopens only if its original generation remains current
        // and nothing moved after sealing. Native teardown cannot be thawed.
        if !state.quiescing
            || !state.backend_freeze.as_ref().is_some_and(|cut| {
                cut.id == freeze_id && cut.generation == state.backend.generation
                    && (!cut.handoff_started
                        || cut.sealed_epoch == Some(state.epoch))
            })
        {
            return failure("update_backend_freeze_stale");
        }
        let Some(next_epoch) = state.epoch.checked_add(1) else {
            return failure("update_activity_epoch_exhausted");
        };
        state.backend_freeze = None;
        state.quiescing = false;
        state.epoch = next_epoch;
        json!({"ok":true})
    }

    fn normalize_activity(raw: &Value) -> Option<Value> {
        let active = raw.get("activeTaskCount").and_then(Value::as_u64)?;
        let claims = raw.get("claims").and_then(Value::as_array)?;
        let kinds = raw.get("kinds").and_then(Value::as_array)?;
        let owners = raw.get("owners").and_then(Value::as_array)?;
        // A claim list that disagrees with the count is a snapshot nobody can
        // act on: it is refused rather than reconciled.
        if claims.len() as u64 != active {
            return None;
        }
        let mut kind_list: Vec<String> = kinds
            .iter()
            .filter_map(|value| value.as_str().map(str::to_owned))
            .collect();
        let mut owner_list: Vec<String> = owners
            .iter()
            .filter_map(|value| value.as_str().map(str::to_owned))
            .collect();
        if kind_list.len() != kinds.len() || owner_list.len() != owners.len() {
            return None;
        }
        kind_list.sort_unstable();
        kind_list.dedup();
        owner_list.sort_unstable();
        owner_list.dedup();
        let mut claim_list: Vec<Value> = Vec::with_capacity(claims.len());
        for claim in claims {
            let owner_id = claim.get("ownerId").and_then(Value::as_str)?;
            let kind = claim.get("kind").and_then(Value::as_str)?;
            let work_id = claim.get("workId").and_then(Value::as_str)?;
            if owner_id.is_empty() || kind.is_empty() || work_id.is_empty() {
                return None;
            }
            claim_list.push(json!({ "ownerId": owner_id, "kind": kind, "workId": work_id }));
        }
        claim_list.sort_by_key(|claim| claim.to_string());
        Some(json!({
            "activeTaskCount": active,
            "kinds": kind_list,
            "owners": owner_list,
            "claims": claim_list,
        }))
    }

    /// The epoch only. Kept for the lifecycle tests that drive a quiet restart.
    #[cfg(test)]
    fn authorize_restart_epoch(
        &self,
        request: &Value,
        version: &str,
        rollback: bool,
    ) -> Result<u64, Value> {
        self.authorize_restart_consent(request, version, rollback)
            .map(|(epoch, _)| epoch)
    }

    /// Both native and global activity must be idle at the same held epoch.

    /// A restart authorised with nothing running. Kept for the lifecycle tests.
    #[cfg(test)]
    fn install_with_authorized_epoch(
        &self,
        request: &Value,
        version: &str,
        rollback: bool,
        authorized_epoch: u64,
    ) -> Value {
        self.install_with_consent(request, version, rollback, authorized_epoch, RestartConsent::NothingRunning)
    }

    fn install_with_consent(
        &self,
        _request: &Value,
        version: &str,
        rollback: bool,
        authorized_epoch: u64,
        _consent: RestartConsent,
    ) -> Value {
        let Some(handoff) = self.handoff() else {
            return failure(HANDOFF_NOT_PACKAGED);
        };
        let freeze = match self.begin_backend_freeze(authorized_epoch) {
            Ok(freeze) => freeze,
            Err(mut refusal) => {
                refusal["observation"] = self.read_activity().as_ref()
                    .map(|snapshot| self.issue_observation(version, rollback, snapshot))
                    .unwrap_or(Value::Null);
                return refusal;
            },
        };
        let sealed = self.prepare_idle_seal(&freeze);
        if let Err(refusal) = sealed {
            // No shutdown/handoff was invoked. Only the same live-generation
            // cut may reopen; a replaced generation stays refused for recovery.
            let _ = self.thaw_backend_freeze(&freeze, super::update_handoff::InstallDisposition::RuntimeIntact);
            return refusal;
        }
        // Sealing observed all sources empty under the admission mutex. New
        // reservations/publications and generation replacement remain fenced
        // while verifier I/O and controlled shutdown run without that mutex.
        let outcome = handoff.install_with_disposition(version, rollback);
        if outcome.response.get("ok").and_then(Value::as_bool) != Some(true)
            && outcome.disposition == super::update_handoff::InstallDisposition::RuntimeIntact
        {
            let _ = self.thaw_backend_freeze(&freeze, outcome.disposition);
        }
        outcome.response
    }



    /// SHA-256 over `{version, rollback, snapshot}` in sorted key order (crate::canonical_json).
    pub(crate) fn fingerprint(version: &str, rollback: bool, snapshot: &Value) -> String {
        let payload = json!({ "version": version, "rollback": rollback, "snapshot": snapshot });
        let mut hasher = Sha256::new();
        hasher.update(crate::canonical_json::sorted_string(&payload).as_bytes());
        format!("{:x}", hasher.finalize())
    }

    fn issue_observation(&self, version: &str, rollback: bool, snapshot: &Value) -> Value {
        let issued_at = now_ms();
        let mut observations = match self.observations.lock() {
            Ok(observations) => observations,
            Err(_) => return Value::Null,
        };
        observations.retain(|_, observed| observed.expires_at_ms >= issued_at);
        while observations.len() >= MAX_OBSERVATIONS {
            let Some(oldest) = observations.keys().next().cloned() else {
                break;
            };
            observations.remove(&oldest);
        }
        let nonce: String = uuid::Uuid::new_v4()
            .as_bytes()
            .iter()
            .chain(uuid::Uuid::new_v4().as_bytes().iter().take(8))
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let fingerprint = Self::fingerprint(version, rollback, snapshot);
        observations.insert(
            nonce.clone(),
            Observation {
                fingerprint: fingerprint.clone(),
                version: version.to_owned(),
                rollback,
                expires_at_ms: issued_at + OBSERVATION_TTL.as_millis(),
            },
        );
        json!({
            "schema": crate::commands::update::RESTART_ACTIVITY_SCHEMA,
            "nonce": nonce,
            "fingerprint": fingerprint,
            "version": version,
            "rollback": rollback,
            "activeTaskCount": snapshot.get("activeTaskCount").cloned().unwrap_or(json!(0)),
            "observedAtMs": issued_at as u64,
        })
    }

    fn observe_restart(&self, request: &Value) -> Value {
        let version = request
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let rollback = request.get("rollback").and_then(Value::as_bool) == Some(true);
        let Some(snapshot) = self.read_activity() else {
            return failure("update_activity_unavailable");
        };
        let global = match self.read_global_idle().and_then(|value| idle::global_count(&value)) {
            Ok(count) => count, Err(error) => return failure(error),
        };
        let mut snapshot = snapshot;
        let Some(count) = snapshot["activeTaskCount"].as_u64().and_then(|count|count.checked_add(global))
            .filter(|count|*count<=9_007_199_254_740_991) else { return failure(idle::UNKNOWN); };
        snapshot["activeTaskCount"] = json!(count);
        json!({ "ok": true, "observation": self.issue_observation(version, rollback, &snapshot) })
    }

    /// Whether a restart may proceed. Ported from `authorizeRestart`.
    ///
    /// With no work in flight an acknowledgement is not required. With work in
    /// flight it IS, it must be the one issued for this exact version, rollback
    /// flag and snapshot, and it is spent on use — so a stale acknowledgement
    /// cannot authorise a restart taken while different work was running.
    #[cfg_attr(not(test), allow(dead_code))]
    fn authorize_restart(
        &self,
        request: &Value,
        version: &str,
        rollback: bool,
        snapshot: &Value,
    ) -> Value {
        let acknowledgement = request.get("acknowledgement");
        let Some(acknowledgement) = acknowledgement.filter(|value| value.is_object()) else {
            if snapshot.get("activeTaskCount").and_then(Value::as_u64) == Some(0) {
                return json!({ "ok": true });
            }
            return json!({
                "ok": false,
                "error": "update_activity_acknowledgement_required",
                "observation": self.issue_observation(version, rollback, snapshot),
            });
        };
        let nonce = acknowledgement
            .get("nonce")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let observed = self
            .observations
            .lock()
            .ok()
            .and_then(|mut observations| observations.remove(nonce));
        let expected = Self::fingerprint(version, rollback, snapshot);
        let honoured = observed.is_some_and(|observed| {
            observed.expires_at_ms >= now_ms()
                && observed.version == version
                && observed.rollback == rollback
                && acknowledgement.get("fingerprint").and_then(Value::as_str)
                    == Some(observed.fingerprint.as_str())
                && observed.fingerprint == expected
        });
        if honoured {
            json!({ "ok": true })
        } else {
            json!({
                "ok": false,
                "error": "update_activity_acknowledgement_stale",
                "observation": self.issue_observation(version, rollback, snapshot),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    mod idle_policy_tests {
        include!("update_idle_policy_tests.rs");
    }
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;
    use tempfile::tempdir;

    /// A server that accepts EXACTLY `connections` requests and then returns.
    ///
    /// The count is explicit because an over-count is an unbounded hang: the
    /// listener blocks on an `accept` that never comes, and `join()` below waits
    /// for it forever. That defect wedged a whole `cargo test` run — including
    /// another agent's — for 27 minutes at zero CPU before it was caught.
    fn serve(
        body: &'static str,
        status: &'static str,
        connections: usize,
    ) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let handle = std::thread::spawn(move || {
            let mut seen = String::new();
            for _ in 0..connections {
                let Ok((mut socket, _)) = listener.accept() else {
                    break;
                };
                let mut buffer = [0u8; 4096];
                let read = socket.read(&mut buffer).unwrap_or(0);
                seen.push_str(&String::from_utf8_lossy(&buffer[..read]));
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes());
                let _ = socket.flush();
            }
            seen
        });
        (origin, handle)
    }

    pub(super) fn authority(origin: &str, root: &std::path::Path) -> UpdateAuthorityImpl {
        let authority = UpdateAuthorityImpl::new(UpdateConfig {
            proxy_origin: origin.to_owned(),
            user_data_path: root.to_path_buf(),
            current_version: "0.1.39".into(),
            handoff: None,
        });
        authority.set_global_idle_observer(std::sync::Arc::new(|| Ok(idle_global_fixture())));
        authority
    }

    fn idle_global_fixture() -> Value {
        json!({"schema":"codevalanche.update-idle@1","status":"idle","liveWorkers":0,"unknownWorkers":0,"runnableQueues":0,"pausedQueues":0,"unknownSources":0})
    }

    fn configured_handoff_authority(root: &std::path::Path) -> UpdateAuthorityImpl {
        configured_handoff_authority_with_effects(root, None, None, None)
    }

    fn configured_handoff_authority_with_effects(
        root: &std::path::Path,
        runner_override: Option<super::super::update_handoff::HandoffRunner>,
        quiesce_override: Option<super::super::update_handoff::LifecycleQuiesce>,
        exit_override: Option<super::super::update_handoff::LifecycleExit>,
    ) -> UpdateAuthorityImpl {
        use crate::commands::authorities::update_handoff::fixtures::{
            download_record, manifest_for, sha256_hex, stage_with_record, write_verifier,
            INSTALLER_NAME,
        };
        use crate::commands::authorities::update_handoff::{
            AuditSink, HandoffInvocation, HandoffRunner, LifecycleExit, LifecycleQuiesce,
            ProcessOutput, TrustedSignerPins, UpdateHandoffAuthority, UpdateHandoffConfig,
        };

        let trusted = TrustedSignerPins::new("a".repeat(64), "b".repeat(64)).expect("trusted pins");
        let bytes = b"MZ authority installer fixture\n";
        let mut record = download_record("0.2.0", INSTALLER_NAME, bytes);
        record["signerPins"] = json!({
            "subjectSha256": trusted.subject_sha256,
            "thumbprintSha256": trusted.thumbprint_sha256,
        });
        stage_with_record(root, "0.2.0", INSTALLER_NAME, bytes, record);
        let native = root.join("native");
        std::fs::create_dir_all(&native).expect("native");
        let verifier = b"MZ authority verifier fixture\n";
        write_verifier(&native, verifier, Some(manifest_for(verifier)));
        let runner: HandoffRunner = std::sync::Arc::new(|invocation: &HandoffInvocation| {
            let job: Value = serde_json::from_slice(&invocation.stdin_frame).expect("job");
            let line = json!({
                "verification": {
                    "verdict": "admit",
                    "checks": {
                        "size": "pass", "sha512": "pass", "manifest_binding": "pass",
                        "version_anti_rollback": "pass", "authenticode": "pass",
                    },
                    "signer": { "subject": "CN=Codevalanche Release", "thumbprint": "A".repeat(40) },
                },
                "handoff": {
                    "status": "spawned", "action": invocation.arguments[1],
                    "identity": {
                        "volumeSerialNumber": "0123456789ABCDEF", "fileId": "FEDCBA9876543210",
                        "sizeBytes": job["expectedSizeBytes"], "linkCount": 1, "attributes": 32,
                    },
                    "processId": 4242,
                },
            });
            ProcessOutput {
                exit_code: Some(0),
                stdout: format!("{line}\n").into_bytes(),
            }
        });
        let audit: AuditSink = std::sync::Arc::new(|_, _| Ok(()));
        let quiesce: LifecycleQuiesce = std::sync::Arc::new(|| Ok(()));
        let exit: LifecycleExit = std::sync::Arc::new(|| {});
        let runner = runner_override.unwrap_or(runner);
        let quiesce = quiesce_override.unwrap_or(quiesce);
        let exit = exit_override.unwrap_or(exit);
        let handoff = std::sync::Arc::new(UpdateHandoffAuthority::new(UpdateHandoffConfig {
            user_data_path: root.to_path_buf(),
            packaged_native_dir: Some(native),
            current_version: "0.1.39".to_owned(),
            trusted_signer_pins: Some(trusted),
            verifier_sha256: Some(sha256_hex(verifier)),
            runner,
            audit,
            quiesce,
            exit,
            clock: std::sync::Arc::new(|| "2026-09-01T10:00:00.000Z".to_owned()),
        }));
        let authority = UpdateAuthorityImpl::new(UpdateConfig {
            proxy_origin: "http://127.0.0.1:1".to_owned(),
            user_data_path: root.to_path_buf(),
            current_version: "0.1.39".to_owned(),
            handoff: Some(handoff),
        });
        authority.set_global_idle_observer(std::sync::Arc::new(|| Ok(idle_global_fixture())));
        authority
    }

    #[test]
    fn get_state_projects_the_sidecar_state_into_the_contract_shape() {
        let (origin, server) = serve(
            r#"{"ok":true,"state":{"status":"downloading","currentVersion":"0.1.39","latestVersion":"0.2.0","bytesDownloaded":50,"totalBytes":200,"resumed":false,"failureCode":"","enabled":true}}"#,
            "200 OK",
            1,
        );
        let directory = tempdir().expect("tempdir");
        let state = authority(&origin, directory.path()).invoke("updates.getState", &Value::Null);
        let _ = server.join();

        assert_eq!(state["status"], json!("downloading"));
        assert_eq!(state["currentVersion"], json!("0.1.39"));
        assert_eq!(state["latestVersion"], json!("0.2.0"));
        assert_eq!(state["percent"], json!(25.0));
        assert_eq!(state["enabled"], json!(true));
        // Release metadata the sidecar does not carry stays EMPTY rather than
        // being invented from the version string.
        for key in [
            "releaseNotes",
            "releaseName",
            "releaseDate",
            "minimumSupportedVersion",
        ] {
            assert_eq!(state[key], json!(""), "{key} was invented");
        }
        assert_eq!(state["updateMode"], json!("optional"));
        // Exactly the contract's twelve fields, no passthrough of sidecar
        // counters the renderer has no branch for.
        assert_eq!(state.as_object().map(|object| object.len()), Some(12));
        assert_eq!(state["lastInstall"], Value::Null, "no install attempt in this fixture");
        assert!(state.get("bytesDownloaded").is_none());
    }

    #[test]
    fn a_sidecar_status_outside_the_contract_becomes_error_not_a_passthrough() {
        for (sidecar, expected) in [
            ("paused", "downloading"),
            ("verifying", "downloading"),
            ("failed", "error"),
            ("recovery-required", "error"),
            ("something-new", "error"),
            ("available", "available"),
        ] {
            let directory = tempdir().expect("tempdir");
            let authority = authority("http://127.0.0.1:1", directory.path());
            let projected = authority.project_state(&json!({ "status": sidecar, "enabled": true }));
            assert_eq!(projected["status"], json!(expected), "{sidecar}");
        }
    }

    #[test]
    fn an_unreachable_sidecar_is_a_typed_refusal_not_an_idle_state() {
        let directory = tempdir().expect("tempdir");
        let state = authority("http://127.0.0.1:1", directory.path())
            .invoke("updates.getState", &Value::Null);
        // Reporting "idle" here would tell a user they are up to date when the
        // check never happened.
        assert_eq!(state["ok"], json!(false));
        assert_eq!(state["error"], json!("update_check_transport_failed"));
    }

    #[test]
    fn check_posts_the_action_verb_the_shipped_route_accepts() {
        let (origin, server) = serve(
            r#"{"ok":true,"state":{"status":"up-to-date","currentVersion":"0.1.39","latestVersion":"0.1.39","bytesDownloaded":0,"totalBytes":null,"resumed":false,"failureCode":"","enabled":true}}"#,
            "200 OK",
            1,
        );
        let directory = tempdir().expect("tempdir");
        let outcome = authority(&origin, directory.path()).check().expect("check");
        let request = server.join().expect("server");
        assert!(
            request.contains("{\"action\":\"check\"}"),
            "the check verb was not posted"
        );
        assert!(request.contains(DOWNLOAD_ROUTE));
        assert_eq!(outcome["ok"], json!(true));
        assert_eq!(outcome["state"]["status"], json!("up-to-date"));
    }

    #[test]
    fn the_handoff_operations_refuse_rather_than_claiming_an_install() {
        let directory = tempdir().expect("tempdir");
        let authority = authority("http://127.0.0.1:1", directory.path());
        for path in ["updates.openStagedInstaller", "updates.installAndRestart"] {
            let answer = authority.invoke(path, &json!({ "version": "0.2.0" }));
            assert_eq!(answer["ok"], json!(false), "{path}");
            assert_eq!(answer["error"], json!(HANDOFF_NOT_PACKAGED), "{path}");
        }
    }

    #[test]
    fn configured_open_and_install_delegate_to_the_native_handoff_authority() {
        let directory = tempdir().expect("tempdir");
        let authority = configured_handoff_authority(directory.path());
        authority.set_activity(json!({"activeTaskCount":0,"kinds":[],"owners":[],"claims":[]}));
        let opened = crate::commands::update::dispatch(&idle_policy_tests::ActualUpdateAdapter(&authority),
            "updates.openStagedInstaller",
            &json!({ "version": "0.2.0" }),
        );
        assert_eq!(opened["ok"], json!(true));
        assert_eq!(opened["processId"], json!(4242));
        assert!(opened["updaterVerification"].is_object());
        assert!(opened["handoffIdentity"].is_object());
        assert!(opened.get("audited").is_none());

        let authority = configured_handoff_authority(directory.path());
        authority.set_activity(json!({
            "activeTaskCount": 0, "kinds": [], "owners": [], "claims": [],
        }));
        let installed =
            authority.invoke("updates.installAndRestart", &json!({ "version": "0.2.0" }));
        assert_eq!(installed["ok"], json!(true));
        assert_eq!(installed["audited"], json!(true));
        assert_eq!(installed["processId"], json!(4242));
    }

    #[test]
    fn an_unpackaged_shell_refuses_before_it_can_burn_the_acknowledgement() {
        // An acknowledgement is spent on use. A shell with no native handoff can
        // never install, so it must refuse BEFORE authorization — otherwise the
        // owner acknowledges once, is refused for an unrelated reason, and the
        // same acknowledgement no longer authorizes anything.
        let directory = tempdir().expect("tempdir");
        let authority = authority("http://127.0.0.1:1", directory.path());
        let snapshot = json!({
            "activeTaskCount": 1, "kinds": ["agent_run"], "owners": ["renderer:1"],
            "claims": [{ "ownerId": "renderer:1", "kind": "agent_run", "workId": "run_1" }]
        });
        authority.set_activity(snapshot);
        let observation = authority.invoke(
            "updates.observeRestart",
            &json!({ "version": "0.2.0", "rollback": false }),
        )["observation"]
            .clone();
        assert!(observation.is_object(), "no observation issued");

        let refused = authority.invoke(
            "updates.installAndRestart",
            &json!({ "version": "0.2.0", "acknowledgement": observation.clone() }),
        );
        assert_eq!(refused["ok"], json!(false));
        assert_eq!(refused["error"], json!(HANDOFF_NOT_PACKAGED));

        // Prove the nonce is genuinely UNSPENT rather than merely refused at the
        // same door twice: hand it to the authorization gate itself, which is
        // the code that consumes it. A burned nonce is stale here.
        let normalized = authority.read_activity().expect("normalized snapshot");
        let authorized = authority.authorize_restart(
            &json!({ "acknowledgement": observation }),
            "0.2.0",
            false,
            &normalized,
        );
        assert_eq!(
            authorized["ok"],
            json!(true),
            "the acknowledgement was burned by a refusal that never reached a handoff: {authorized}"
        );
    }

    #[test]
    fn observe_restart_needs_a_readable_activity_snapshot() {
        let directory = tempdir().expect("tempdir");
        let authority = authority("http://127.0.0.1:1", directory.path());
        // No snapshot wired: refused, never assumed quiet.
        assert_eq!(
            authority.invoke(
                "updates.observeRestart",
                &json!({ "version": "0.2.0", "rollback": false })
            )["error"],
            json!("update_activity_unavailable")
        );
        // A snapshot whose claims disagree with its own count is refused too.
        authority.set_activity(json!({
            "activeTaskCount": 2, "kinds": ["agent_run"], "owners": ["renderer:1"],
            "claims": [{ "ownerId": "renderer:1", "kind": "agent_run", "workId": "run_1" }]
        }));
        assert_eq!(
            authority.invoke(
                "updates.observeRestart",
                &json!({ "version": "0.2.0", "rollback": false })
            )["error"],
            json!("update_activity_unavailable")
        );
    }

    #[test]
    fn an_observation_binds_its_version_rollback_and_snapshot() {
        let directory = tempdir().expect("tempdir");
        let authority = authority("http://127.0.0.1:1", directory.path());
        let snapshot = json!({
            "activeTaskCount": 1, "kinds": ["agent_run"], "owners": ["renderer:1"],
            "claims": [{ "ownerId": "renderer:1", "kind": "agent_run", "workId": "run_1" }]
        });
        authority.set_activity(snapshot);

        let observed = authority.invoke(
            "updates.observeRestart",
            &json!({ "version": "0.2.0", "rollback": false }),
        );
        let observation = observed["observation"].clone();
        assert_eq!(
            observation["schema"],
            json!("codevalanche.update-restart-activity@1")
        );
        assert_eq!(observation["version"], json!("0.2.0"));
        assert_eq!(observation["rollback"], json!(false));
        assert_eq!(observation["activeTaskCount"], json!(1));
        let nonce = observation["nonce"].as_str().expect("nonce");
        assert_eq!(nonce.len(), 48, "the nonce is 24 bytes of hex");
        assert_eq!(observation["fingerprint"].as_str().map(str::len), Some(64));

        let live = authority.read_activity().expect("snapshot");
        // The acknowledgement is honoured once, for exactly this binding.
        let acknowledgement =
            json!({ "nonce": nonce, "fingerprint": observation["fingerprint"].clone() });
        assert_eq!(
            authority.authorize_restart(
                &json!({ "acknowledgement": acknowledgement.clone() }),
                "0.2.0",
                false,
                &live
            )["ok"],
            json!(true)
        );
        // Spent on use: replaying it is stale.
        assert_eq!(
            authority.authorize_restart(
                &json!({ "acknowledgement": acknowledgement }),
                "0.2.0",
                false,
                &live
            )["error"],
            json!("update_activity_acknowledgement_stale")
        );
    }

    #[test]
    fn an_acknowledgement_for_another_version_or_direction_is_refused() {
        let directory = tempdir().expect("tempdir");
        let authority = authority("http://127.0.0.1:1", directory.path());
        authority.set_activity(json!({
            "activeTaskCount": 1, "kinds": ["agent_run"], "owners": ["renderer:1"],
            "claims": [{ "ownerId": "renderer:1", "kind": "agent_run", "workId": "run_1" }]
        }));
        let live = authority.read_activity().expect("snapshot");
        let issued = authority.issue_observation("0.2.0", false, &live);
        let acknowledgement = json!({ "nonce": issued["nonce"].clone(), "fingerprint": issued["fingerprint"].clone() });

        // A restart into a DIFFERENT version, or a rollback wearing a forward
        // acknowledgement, must not be authorised.
        for (version, rollback) in [("0.9.9", false), ("0.2.0", true)] {
            let answer = authority.authorize_restart(
                &json!({ "acknowledgement": acknowledgement.clone() }),
                version,
                rollback,
                &live,
            );
            assert_eq!(
                answer["error"],
                json!("update_activity_acknowledgement_stale"),
                "{version} rollback={rollback}"
            );
        }
    }

    #[test]
    fn with_no_work_in_flight_no_acknowledgement_is_required() {
        let directory = tempdir().expect("tempdir");
        let authority = authority("http://127.0.0.1:1", directory.path());
        let quiet = json!({ "activeTaskCount": 0, "kinds": [], "owners": [], "claims": [] });
        assert_eq!(
            authority.authorize_restart(&json!({}), "0.2.0", false, &quiet)["ok"],
            json!(true)
        );
        // With work in flight it IS required, and the refusal carries the
        // observation the caller needs to acknowledge.
        let busy = json!({
            "activeTaskCount": 1, "kinds": ["agent_run"], "owners": ["renderer:1"],
            "claims": [{ "ownerId": "renderer:1", "kind": "agent_run", "workId": "run_1" }]
        });
        let refused = authority.authorize_restart(&json!({}), "0.2.0", false, &busy);
        assert_eq!(
            refused["error"],
            json!("update_activity_acknowledgement_required")
        );
        assert!(refused["observation"]["nonce"].is_string());
    }

    #[test]
    fn a_power_activity_publication_becomes_the_exact_restart_snapshot() {
        let directory = tempdir().expect("tempdir");
        let authority = authority("http://127.0.0.1:1", directory.path());
        authority.record_activity_publication(&json!({
            "claims": [
                { "kind": "automation_run", "workId": "automation:run_2" },
                { "kind": "agent_run", "workId": "run_1" },
            ],
        }));
        assert_eq!(
            authority.read_activity(),
            Some(json!({
                "activeTaskCount": 2,
                "kinds": ["agent_run", "automation_run"],
                "owners": ["renderer:studio"],
                "claims": [
                    { "ownerId": "renderer:studio", "kind": "agent_run", "workId": "run_1" },
                    { "ownerId": "renderer:studio", "kind": "automation_run", "workId": "automation:run_2" },
                ],
            }))
        );
        authority.record_activity_publication(&json!({ "claims": [] }));
        assert_eq!(
            authority.read_activity(),
            Some(json!({ "activeTaskCount": 0, "kinds": [], "owners": [], "claims": [] }))
        );
    }

    #[test]
    fn activity_epoch_change_after_authorization_refuses_before_handoff() {
        let directory = tempdir().expect("tempdir");
        let authority = configured_handoff_authority(directory.path());
        authority.set_activity(json!({
            "activeTaskCount": 0, "kinds": [], "owners": [], "claims": [],
        }));
        let epoch = authority
            .authorize_restart_epoch(&json!({}), "0.2.0", false)
            .expect("quiet authorization");
        authority.record_activity_publication(&json!({
            "claims": [{ "kind": "agent_run", "workId": "run_after_consent" }],
        }));

        let response = authority.install_with_authorized_epoch(
            &json!({ "version": "0.2.0" }),
            "0.2.0",
            false,
            epoch,
        );
        assert_eq!(response["ok"], json!(false));
        assert_eq!(
            response["error"],
            json!("update_activity_acknowledgement_stale")
        );
        assert!(response["observation"]["nonce"].is_string());
        let version_dir = directory.path().join("updates").join("0.2.0");
        let receipts = std::fs::read_dir(version_dir)
            .expect("version dir")
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".codevalanche-handoff-")
            })
            .count();
        assert_eq!(receipts, 0, "native handoff ran after epoch invalidation");
    }

    #[test]
    fn concurrent_power_publish_cannot_linearize_inside_quiescence() {
        let directory = tempdir().expect("tempdir");
        let authority = std::sync::Arc::new(authority("http://127.0.0.1:1", directory.path()));
        let mut gate = authority.activity.lock().expect("activity gate");
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let publish_called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let publish_flag = std::sync::Arc::clone(&publish_called);
        let publishing = std::sync::Arc::clone(&authority);
        let thread = std::thread::spawn(move || {
            started_tx.send(()).expect("started");
            publishing.publish_activity(
                &json!({ "claims": [{ "kind": "agent_run", "workId": "late" }] }),
                || {
                    publish_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    json!({ "ok": true })
                },
            )
        });
        started_rx.recv().expect("publisher started");
        gate.quiescing = true;
        drop(gate);

        let response = thread.join().expect("publisher result");
        assert_eq!(response["error"], json!("update_restart_quiescing"));
        assert!(!publish_called.load(std::sync::atomic::Ordering::SeqCst));
    }

    /// LIVE: a real check round-trip against the REAL published feed.
    ///
    /// `CODEVALANCHE_UPDATE_ROUTE_HARNESS` points at
    /// `scratchpad/claude-fleet-20260830/agent-b/update-route-harness.mjs`,
    /// which hosts the PRODUCTION route module
    /// (`executeCodevalancheDesktopUpdateDownloadPost`) — and therefore the
    /// production update service and feed source — on plain loopback.
    ///
    /// What this proves: the Rust client speaks the route's protocol, the action
    /// verb is the one it accepts, and a real answer from the published feed
    /// projects into the contract shape. What it does NOT prove: the Next
    /// wrapper, its tenant-session guard, or the shell proxy's credential
    /// injection — this host has none of those, and the test does not claim
    /// them.
    ///
    /// Without the harness it asserts the transport refusal instead of skipping.
    #[test]
    fn a_real_check_round_trip_reaches_the_published_feed() {
        let directory = tempdir().expect("tempdir");
        let Ok(harness) = std::env::var("CODEVALANCHE_UPDATE_ROUTE_HARNESS") else {
            let answer = authority("http://127.0.0.1:1", directory.path())
                .invoke("updates.getState", &Value::Null);
            assert_eq!(answer["error"], json!("update_check_transport_failed"));
            return;
        };

        let mut child = std::process::Command::new("node")
            .args(["--experimental-strip-types", &harness])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn the route harness");
        let stdout = child.stdout.take().expect("harness stdout");
        // BOUNDED. A bare `read_line` on a child's stdout blocks forever if the
        // harness dies before announcing, and a test that can hang forever is a
        // test that wedges the whole suite — including other agents' runs of it.
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            let read = std::io::BufRead::read_line(&mut std::io::BufReader::new(stdout), &mut line);
            let _ = sender.send(read.map(|_| line));
        });
        let announced = receiver.recv_timeout(Duration::from_secs(90));
        let origin = match announced {
            Ok(Ok(line)) => line
                .trim()
                .strip_prefix("ORIGIN ")
                .map(str::to_owned)
                .unwrap_or_default(),
            _ => String::new(),
        };
        if origin.is_empty() {
            let _ = child.kill();
            let _ = child.wait();
            panic!("the route harness did not announce an origin within 90s");
        }

        let authority = authority(&origin, directory.path());
        let outcome = authority.check();
        let state = authority.invoke("updates.getState", &Value::Null);
        let _ = child.kill();
        let _ = child.wait();

        let outcome = outcome.expect("the live check failed");
        let checked = outcome["state"].clone();
        assert_eq!(
            outcome["ok"],
            json!(true),
            "the live check was refused: {outcome}"
        );
        // The published feed answers a real check one of exactly two ways.
        // `idle` is deliberately NOT accepted: it is what the state looks like
        // when the check never reached the feed, and accepting it would let a
        // completely unconfigured run pass as a live round trip.
        let status = checked["status"].as_str().unwrap_or_default();
        assert!(
            ["up-to-date", "available"].contains(&status),
            "the live check never reached the feed: {outcome}"
        );
        // A real candidate answer names a real version on both sides.
        for key in ["currentVersion", "latestVersion"] {
            let version = checked[key].as_str().unwrap_or_default();
            assert!(
                version
                    .chars()
                    .next()
                    .is_some_and(|first| first.is_ascii_digit()),
                "{key} is not a version the feed returned: {checked}"
            );
        }
        // Whatever the feed said, the projection is the contract's shape.
        for key in [
            "status",
            "currentVersion",
            "latestVersion",
            "percent",
            "message",
            "enabled",
            "releaseNotes",
            "releaseName",
            "releaseDate",
            "updateMode",
            "minimumSupportedVersion",
            "lastInstall",
        ] {
            assert!(
                checked.get(key).is_some(),
                "{key} missing from the live projection"
            );
        }
        assert_eq!(checked.as_object().map(|object| object.len()), Some(12));
        // And the GET path agrees with the POST path about the shape.
        assert_eq!(state.as_object().map(|object| object.len()), Some(12));
        assert!(
            state.get("ok").is_none(),
            "getState returned a refusal: {state}"
        );
    }

    #[test]
    fn there_is_no_rollback_door_to_a_previous_version() {
        // Owner, 11 Oct 2026: no revert anywhere.
        let directory = tempdir().expect("tempdir");
        let authority = authority("http://127.0.0.1:1", directory.path());
        for path in ["updates.rollbackInfo", "updates.rollbackInstall"] {
            let answer = authority.invoke(path, &json!({ "version": "0.1.9", "rollback": true }));
            assert_eq!(answer["ok"], json!(false), "{path}");
            assert_eq!(answer["error"], json!("unsupported_update_action"), "{path}");
        }
    }

    #[test]
    fn lifecycle_handoff_callback_can_reenter_gate_and_intact_refusal_thaws() {
        use std::sync::Arc;
        let root = tempdir().unwrap();
        let authority = Arc::new_cyclic(|weak: &std::sync::Weak<UpdateAuthorityImpl>| {
            let weak = weak.clone();
            configured_handoff_authority_with_effects(
                root.path(),
                None,
                Some(Arc::new(move || {
                    let authority = weak.upgrade().unwrap();
                    let gate = authority
                        .activity
                        .try_lock()
                        .expect("handoff retained activity mutex");
                    assert!(gate.quiescing);
                    drop(gate);
                    assert_eq!(
                        authority.publish_activity(&json!({"claims":[]}), || panic!(
                            "publication crossed cut"
                        ))["error"],
                        "update_restart_quiescing"
                    );
                    Err("fixture_pre_destructive_refusal".into())
                })),
                None,
            )
        });
        authority.set_activity(json!({"activeTaskCount":0,"kinds":[],"owners":[],"claims":[]}));
        let epoch = authority
            .authorize_restart_epoch(&json!({}), "0.2.0", false)
            .unwrap();
        let response = authority.install_with_authorized_epoch(&json!({}), "0.2.0", false, epoch);
        assert_eq!(response["ok"], false);
        assert!(!authority.activity.lock().unwrap().quiescing);
    }
    #[test]
    fn lifecycle_native_failure_after_quiescence_and_returning_exit_keeps_cut() {
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc,
        };
        let root = tempdir().unwrap();
        let stopped = Arc::new(AtomicBool::new(false));
        let exits = Arc::new(AtomicUsize::new(0));
        let s = stopped.clone();
        let e = exits.clone();
        let authority = configured_handoff_authority_with_effects(
            root.path(),
            Some(Arc::new(|_| super::super::update_handoff::ProcessOutput {
                exit_code: Some(1),
                stdout: vec![],
            })),
            Some(Arc::new(move || {
                s.store(true, Ordering::SeqCst);
                Ok(())
            })),
            Some(Arc::new(move || {
                e.fetch_add(1, Ordering::SeqCst);
            })),
        );
        authority.set_activity(json!({"activeTaskCount":0,"kinds":[],"owners":[],"claims":[]}));
        let epoch = authority
            .authorize_restart_epoch(&json!({}), "0.2.0", false)
            .unwrap();
        let response = authority.install_with_authorized_epoch(&json!({}), "0.2.0", false, epoch);
        assert_eq!(response["ok"], false);
        assert!(stopped.load(Ordering::SeqCst));
        assert_eq!(exits.load(Ordering::SeqCst), 1);
        assert!(
            authority.activity.lock().unwrap().quiescing,
            "a false response reopened a destructively quiesced runtime"
        );
        assert_eq!(
            authority.publish_activity(&json!({"claims":[]}), || panic!(
                "publication after shutdown"
            ))["error"],
            "update_restart_quiescing"
        );
        assert_eq!(
            authority
                .authorize_restart_epoch(&json!({}), "0.2.0", false)
                .unwrap_err()["error"],
            "update_restart_quiescing"
        );
    }
    #[test]
    fn lifecycle_old_intact_failure_cannot_thaw_new_epoch() {
        use std::sync::Arc;
        let root = tempdir().unwrap();
        let authority = Arc::new_cyclic(|weak: &std::sync::Weak<UpdateAuthorityImpl>| {
            let weak = weak.clone();
            configured_handoff_authority_with_effects(
                root.path(),
                None,
                Some(Arc::new(move || {
                    weak.upgrade()
                        .unwrap()
                        .activity
                        .try_lock()
                        .expect("gate blocked")
                        .epoch += 1;
                    Err("fixture_pre_destructive_refusal".into())
                })),
                None,
            )
        });
        authority.set_activity(json!({"activeTaskCount":0,"kinds":[],"owners":[],"claims":[]}));
        let epoch = authority
            .authorize_restart_epoch(&json!({}), "0.2.0", false)
            .unwrap();
        authority.install_with_authorized_epoch(&json!({}), "0.2.0", false, epoch);
        assert!(authority.activity.lock().unwrap().quiescing);
    }

    #[test]
    fn lifecycle_unknown_quiesce_completion_retains_cut_without_poisoning_gate() {
        let root = tempdir().unwrap();
        let authority = configured_handoff_authority_with_effects(
            root.path(),
            None,
            Some(std::sync::Arc::new(|| {
                panic!("unknown teardown completion")
            })),
            None,
        );
        authority.set_activity(json!({"activeTaskCount":0,"kinds":[],"owners":[],"claims":[]}));
        let epoch = authority
            .authorize_restart_epoch(&json!({}), "0.2.0", false)
            .unwrap();
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(
            || authority.install_with_authorized_epoch(&json!({}), "0.2.0", false, epoch)
        ))
        .is_err());
        assert!(authority.activity.lock().unwrap().quiescing);
    }

    // ------------------------------------------------------------------
    // L2-E round 2: ONE decision about running work.
    //
    // The person decides in the shared restart question ("2 tasks are still
    // running. Restarting now stops them…") and their answer arrives here as
    // the existing single-use `acknowledgement`. Before this, an honoured
    // acknowledgement was followed by a 30 s wait for that very work to drain
    // — which it never does — and a raw `update_backend_drain_incomplete`.
    // ------------------------------------------------------------------

    fn one_running_agent() -> Value {
        json!({
            "activeTaskCount": 1, "kinds": ["agent_run"], "owners": ["renderer:studio"],
            "claims": [{ "ownerId": "renderer:studio", "kind": "agent_run", "workId": "run_open_chat" }]
        })
    }

    /// A configured authority whose handoff counts how often it reached the
    /// controlled shutdown — the step immediately before the native handoff.
    fn counting_handoff_authority(
        root: &std::path::Path,
    ) -> (UpdateAuthorityImpl, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let reached = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = reached.clone();
        let authority = configured_handoff_authority_with_effects(
            root,
            None,
            Some(std::sync::Arc::new(move || {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            })),
            None,
        );
        (authority, reached)
    }

    fn handoffs(reached: &std::sync::atomic::AtomicUsize) -> usize {
        reached.load(std::sync::atomic::Ordering::SeqCst)
    }

    #[test]
    fn r2_acknowledged_interruption_is_refused_without_waiting_or_handoff() {
        let directory = tempdir().expect("tempdir");
        let (authority, reached) = counting_handoff_authority(directory.path());
        authority.set_activity(one_running_agent());
        let observation = authority.invoke(
            "updates.observeRestart",
            &json!({ "operation": "observe", "version": "0.2.0", "rollback": false }),
        )["observation"]
            .clone();
        assert_eq!(observation["activeTaskCount"], json!(1));

        let started = std::time::Instant::now();
        let installed = authority.invoke(
            "updates.installAndRestart",
            &json!({ "version": "0.2.0", "acknowledgement": observation }),
        );
        assert_eq!(installed["ok"], json!(false), "active work must survive: {installed}");
        assert_eq!(installed["error"], json!(idle::BUSY));
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the refusal waited {:?} for active work",
            started.elapsed()
        );
        assert_eq!(handoffs(&reached), 0);
    }

    #[test]
    fn without_the_persons_acknowledgement_running_work_still_blocks_the_restart() {
        let directory = tempdir().expect("tempdir");
        let (authority, reached) = counting_handoff_authority(directory.path());
        authority.set_activity(one_running_agent());
        let refused =
            authority.invoke("updates.installAndRestart", &json!({ "version": "0.2.0" }));
        assert_eq!(refused["ok"], json!(false));
        assert_eq!(refused["error"], json!(idle::BUSY));
        assert!(refused["observation"]["nonce"].is_string());
        assert_eq!(handoffs(&reached), 0, "the handoff ran without the person's decision");
        assert!(!authority.activity.lock().unwrap().quiescing);

        // A forged acknowledgement is not a decision either.
        let forged = authority.invoke(
            "updates.installAndRestart",
            &json!({ "version": "0.2.0", "acknowledgement": {
                "schema": "codevalanche.update-restart-activity@1",
                "nonce": "c".repeat(48), "fingerprint": "d".repeat(64),
                "version": "0.2.0", "rollback": false, "activeTaskCount": 1, "observedAtMs": 1
            } }),
        );
        assert_eq!(forged["error"], json!(idle::BUSY));
        assert_eq!(handoffs(&reached), 0);
    }

    #[test]
    fn nothing_running_keeps_the_drained_cut_and_its_safety() {
        // The acknowledgement changes nothing when there is no work to
        // interrupt: the old rule — an epoch that moved after the cut is never
        // reopened — still holds on that path (see
        // `lifecycle_old_intact_failure_cannot_thaw_new_epoch`).
        let directory = tempdir().expect("tempdir");
        let authority = configured_handoff_authority(directory.path());
        authority.set_activity(json!({"activeTaskCount":0,"kinds":[],"owners":[],"claims":[]}));
        let (_, consent) = authority
            .authorize_restart_consent(&json!({}), "0.2.0", false)
            .expect("quiet authorization");
        assert_eq!(consent, RestartConsent::NothingRunning);

        authority.set_activity(one_running_agent());
        let observation = authority.invoke(
            "updates.observeRestart",
            &json!({ "operation": "observe", "version": "0.2.0", "rollback": false }),
        )["observation"]
            .clone();
        let refused = authority
            .authorize_restart_consent(&json!({ "acknowledgement": observation }), "0.2.0", false)
            .expect_err("acknowledgement cannot interrupt");
        assert_eq!(refused["error"], json!(idle::BUSY));
    }

    #[test]
    fn r2_busy_acknowledgement_never_enters_handoff_and_leaves_admission_open() {
        use std::sync::Arc;
        let root = tempdir().unwrap();
        // The handoff refuses BEFORE anything destructive, while the running
        // work keeps moving (its operations advance the epoch). The runs were
        // never interrupted, so the app must go on admitting work.
        let authority = Arc::new_cyclic(|weak: &std::sync::Weak<UpdateAuthorityImpl>| {
            let weak = weak.clone();
            configured_handoff_authority_with_effects(
                root.path(),
                None,
                Some(Arc::new(move || {
                    weak.upgrade()
                        .unwrap()
                        .activity
                        .try_lock()
                        .expect("gate blocked")
                        .epoch += 1;
                    Err("fixture_pre_destructive_refusal".into())
                })),
                None,
            )
        });
        authority.set_activity(one_running_agent());
        let observation = authority.invoke(
            "updates.observeRestart",
            &json!({ "operation": "observe", "version": "0.2.0", "rollback": false }),
        )["observation"]
            .clone();
        let refused = authority.invoke(
            "updates.installAndRestart",
            &json!({ "version": "0.2.0", "acknowledgement": observation.clone() }),
        );
        assert_eq!(refused["ok"], json!(false));
        assert_ne!(refused["error"], json!("update_backend_drain_incomplete"));
        assert!(
            !authority.activity.lock().unwrap().quiescing,
            "a refused handoff left the app unable to start work"
        );

        // Single use: the same answer cannot authorise a second restart.
        let replayed = authority.invoke(
            "updates.installAndRestart",
            &json!({ "version": "0.2.0", "acknowledgement": observation }),
        );
        assert_eq!(replayed["error"], json!(idle::BUSY));
        assert!(replayed["observation"]["nonce"].is_string());
    }
}

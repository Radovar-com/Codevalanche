//! Production authority for the `power` group.
//!
//! Ports the Electron `windows-power.cjs` (deleted with the shell) plus the activity registry in
//! `lib/desktop/codevalancheDesktopPowerActivity.cjs` and the reconcile loop in
//! `main.cjs`. Four methods: read the status, publish a renderer's qualifying
//! work, open the Windows page, and subscribe to sleep interruptions.
//!
//! ## What this surface is allowed to do, and what it must never do
//!
//! It can ask Windows for a `system_required` request while real work is
//! running, and it can OPEN `ms-settings:powersleep`. It cannot write a power
//! plan, cannot prevent a manual sleep, a lid close, a shutdown, a policy or a
//! low battery, and nothing executes while the machine is suspended. Those are
//! not comments — `honest_scope_claims` checks each one as a VALUE on every
//! frame, and a host frame claiming otherwise is refused rather than displayed.
//!
//! ## The lease, which is why a dead publisher cannot keep a PC awake forever
//!
//! Native operation records own migrated agent activity. Renderer claims remain
//! leased coverage for other producers, and cannot withdraw or duplicate a
//! native run. The incumbent authority reconciles on native activity changes
//! and periodically, even when no window is publishing or reading status.
//! Legacy claims retain their independent expiry protections:
//!
//! 1. a claim is a LEASE that expires after 90s without a refresh, so a silent
//!    publisher expires on its own and nothing has to notice it died;
//! 2. claims are keyed by owner, so an owner that goes away loses them at once;
//! 3. the OS request belongs to the host PROCESS, so even a bug here cannot
//!    outlive the app.
//!
//! ## The protocol
//!
//! One resident host, line-delimited JSON, exactly one frame per request after
//! its opening `ready`. Every wait is bounded: a host that stops answering fails
//! its caller instead of stalling a quit. The host is spawned with the same
//! six-name allow-list the `.cjs` uses, read case-insensitively.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::host_process::{HostProcess, HostProcessError};
use super::update_backend_operations::BackendPowerActivity;

type BackendActivityReader = Arc<dyn Fn() -> BackendPowerActivity + Send + Sync>;

pub const PATHS: &[&str] = &[
    "power.getStatus",
    "power.onEvent",
    "power.openWindowsPowerSettings",
    "power.publishActivity",
];

/// The exact Windows Settings page. A URI, not a registry write, not powercfg.
/// A CONSTANT here, never anything the renderer sends: there must be no path
/// from a compromised window to an arbitrary protocol handler.
pub const WINDOWS_POWER_SETTINGS_URI: &str = "ms-settings:powersleep";

pub const HOST_PATH_ENV: &str = "CODEVALANCHE_DESKTOP_WINDOWS_POWER_HOST_PATH";

// PROTOCOL_VERSION, SCOPE: owned by codevalanche-windows-power (generate-wire-constants.mjs).
include!("power_wire_constants.generated.rs");

#[path = "../../platform/power_authority.rs"]
mod native_callbacks;
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a published claim is believed without a refresh.
const LEASE_TTL_MS: u64 = 90_000;
/// A single publisher cannot inflate the count into something that looks stuck.
const MAX_CLAIMS_PER_OWNER: usize = 256;
/// Closed on purpose: adding a kind is a deliberate decision about somebody's
/// battery, not an incidental import.
const QUALIFYING_KINDS: &[&str] = &["agent_run", "automation_run"];

const IDLE_SECONDS: u64 = 300;
const LOW_BATTERY_PERCENT: f64 = 20.0;

const LID_CLOSE_ACTIONS: &[&str] = &[
    "do_nothing",
    "sleep",
    "hibernate",
    "shut_down",
    "unreadable",
];
const POWER_SOURCES: &[&str] = &["ac", "dc", "unknown"];

const SCOPE_CLAIM_KEYS: &[&str] = &[
    "scope",
    "preventsIdleSleep",
    "preventsDisplaySleep",
    "overridesManualSleep",
    "overridesLidClose",
    "overridesShutdown",
    "overridesLowBattery",
    "overridesPolicy",
    "executesWhileSuspended",
];

const HOST_ENV_ALLOW_LIST: &[&str] = &["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"];

const REQUEST_INVALID: &str = "power_request_invalid";

pub fn executable_name() -> &'static str {
    codevalanche_platform::executable!("codevalanche-windows-power-host")
}

// ---------------------------------------------------------------------------
// Frame reading
// ---------------------------------------------------------------------------

fn has_exact_keys(frame: &serde_json::Map<String, Value>, expected: &[&str]) -> bool {
    frame.len() == expected.len() && expected.iter().all(|key| frame.contains_key(*key))
}

fn is_count(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_i64)
        .is_some_and(|count| count >= 0)
}

/// The disclaimers, checked as VALUES. A frame that claims it can override a
/// manual sleep, a lid close, a shutdown, a policy or a low battery — or that
/// anything executed while the machine was suspended — is refused, not shown.
fn honest_scope_claims(frame: &serde_json::Map<String, Value>) -> bool {
    let is = |key: &str, expected: bool| frame.get(key).and_then(Value::as_bool) == Some(expected);
    frame.get("scope").and_then(Value::as_str) == Some(SCOPE)
        && is("preventsIdleSleep", true)
        && is("preventsDisplaySleep", false)
        && is("overridesManualSleep", false)
        && is("overridesLidClose", false)
        && is("overridesShutdown", false)
        && is("overridesLowBattery", false)
        && is("overridesPolicy", false)
        && is("executesWhileSuspended", false)
}

fn has_capabilities(value: Option<&Value>) -> bool {
    let Some(record) = value.and_then(Value::as_object) else {
        return false;
    };
    has_exact_keys(record, &["systemRequiredRequest", "lidPolicyRead"])
        && record.values().all(|capability| capability.is_boolean())
}

/// The `hold` and `status` frames both carry every scope disclaimer alongside
/// their own keys.
fn with_scope_keys<'a>(base: &[&'a str]) -> Vec<&'a str> {
    let mut keys = base.to_vec();
    keys.extend_from_slice(SCOPE_CLAIM_KEYS);
    keys
}

/// `readPowerFrame`. Returns the frame only if it is one of the six shapes,
/// with EXACTLY its keys and honest values.
pub fn read_power_frame(value: &Value) -> Option<&Value> {
    let frame = value.as_object()?;
    let accepted = match frame.get("type").and_then(Value::as_str)? {
        "ready" => {
            has_exact_keys(
                frame,
                &["type", "protocolVersion", "pid", "platform", "capabilities"],
            ) && frame.get("protocolVersion").and_then(Value::as_i64) == Some(PROTOCOL_VERSION)
                && frame
                    .get("pid")
                    .and_then(Value::as_i64)
                    .is_some_and(|pid| pid > 0)
                && frame
                    .get("platform")
                    .and_then(Value::as_str)
                    .is_some_and(|platform| !platform.trim().is_empty())
                && has_capabilities(frame.get("capabilities"))
        }
        "hold" => {
            has_exact_keys(
                frame,
                &with_scope_keys(&["type", "held", "activeTaskCount"]),
            ) && frame.get("held").and_then(Value::as_bool) == Some(true)
                && frame
                    .get("activeTaskCount")
                    .and_then(Value::as_i64)
                    .is_some_and(|count| count >= 1)
                && honest_scope_claims(frame)
        }
        "released" => {
            has_exact_keys(frame, &["type", "held", "reason"])
                && frame.get("held").and_then(Value::as_bool) == Some(false)
                && frame
                    .get("reason")
                    .and_then(Value::as_str)
                    .is_some_and(|reason| !reason.trim().is_empty())
        }
        "status" => {
            has_exact_keys(
                frame,
                &with_scope_keys(&[
                    "type",
                    "held",
                    "activeTaskCount",
                    "lidCloseAction",
                    "powerSource",
                    "capabilities",
                ]),
            ) && frame.get("held").is_some_and(Value::is_boolean)
                && is_count(frame.get("activeTaskCount"))
                && frame
                    .get("lidCloseAction")
                    .and_then(Value::as_str)
                    .is_some_and(|action| LID_CLOSE_ACTIONS.contains(&action))
                && frame
                    .get("powerSource")
                    .and_then(Value::as_str)
                    .is_some_and(|source| POWER_SOURCES.contains(&source))
                // A hold with no work behind it is the exact defect this whole
                // surface exists to prevent.
                && !(frame.get("held").and_then(Value::as_bool) == Some(true)
                    && frame.get("activeTaskCount").and_then(Value::as_i64).unwrap_or(0) < 1)
                && has_capabilities(frame.get("capabilities"))
                && honest_scope_claims(frame)
        }
        "sleepInterruption" => {
            has_exact_keys(
                frame,
                &[
                    "type",
                    "suspendedAtMs",
                    "resumedAtMs",
                    "activeTaskCountAtSuspend",
                    "executedWhileSuspended",
                    "reconciled",
                ],
            ) && frame
                .get("suspendedAtMs")
                .and_then(Value::as_i64)
                .is_some_and(|at| at > 0)
                && (frame.get("resumedAtMs") == Some(&Value::Null)
                    || is_count(frame.get("resumedAtMs")))
                && is_count(frame.get("activeTaskCountAtSuspend"))
                // Nothing ran while the machine was suspended, and a frame that
                // says it did is refused rather than shown.
                && frame.get("executedWhileSuspended").and_then(Value::as_bool) == Some(false)
                && frame.get("reconciled").is_some_and(Value::is_boolean)
        }
        "refusal" => {
            has_exact_keys(frame, &["type", "code"])
                && frame
                    .get("code")
                    .and_then(Value::as_str)
                    .is_some_and(|code| !code.trim().is_empty())
        }
        _ => false,
    };
    accepted.then_some(value)
}

// ---------------------------------------------------------------------------
// The activity registry
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct Claim {
    kind: String,
    work_id: String,
    claimed_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ActivitySnapshot {
    pub active_task_count: usize,
    pub kinds: Vec<String>,
    pub owners: Vec<String>,
}

/// Leased claims, keyed by owner.
pub struct ActivityRegistry {
    lease_ttl_ms: u64,
    by_owner: Mutex<BTreeMap<String, Vec<Claim>>>,
}

impl Default for ActivityRegistry {
    fn default() -> Self {
        Self::new(LEASE_TTL_MS)
    }
}

impl ActivityRegistry {
    pub fn new(lease_ttl_ms: u64) -> Self {
        Self {
            lease_ttl_ms,
            by_owner: Mutex::new(BTreeMap::new()),
        }
    }

    /// Drops expired claims, then describes what is left. Expiry happens on
    /// READ, so a stale count cannot be observed even if no timer ran.
    pub fn snapshot(&self, now_ms: u64) -> ActivitySnapshot {
        self.snapshot_with_backend(now_ms, &BackendPowerActivity::default())
    }

    fn snapshot_with_backend(&self, now_ms: u64, backend: &BackendPowerActivity) -> ActivitySnapshot {
        let mut owners = self.by_owner.lock().unwrap_or_else(|poisoned| {
            // A poisoned registry is emptied rather than trusted: believing a
            // half-written claim set is how a machine stays awake forever.
            let mut guard = poisoned.into_inner();
            guard.clear();
            guard
        });
        owners.retain(|_, claims| {
            claims.retain(|claim| now_ms.saturating_sub(claim.claimed_at_ms) < self.lease_ttl_ms);
            !claims.is_empty()
        });
        let projected: BTreeMap<String, Vec<Claim>> = owners.iter().filter_map(|(owner, claims)| {
            let claims: Vec<_> = claims.iter().filter(|claim|
                claim.kind != "agent_run" || !backend.owned_run_ids.contains(&claim.work_id)).cloned().collect();
            (!claims.is_empty()).then(|| (owner.clone(), claims))
        }).collect();
        let mut snapshot = Self::describe(&projected);
        snapshot.active_task_count += backend.active_task_count;
        if backend.active_task_count > 0 {
            snapshot.owners.push("backend:native".to_owned());
            snapshot.owners.sort();
            if !snapshot.kinds.iter().any(|kind| kind == "agent_run") {
                snapshot.kinds.push("agent_run".to_owned()); snapshot.kinds.sort();
            }
        }
        snapshot
    }

    fn describe(owners: &BTreeMap<String, Vec<Claim>>) -> ActivitySnapshot {
        let mut kinds: Vec<String> = owners
            .values()
            .flatten()
            .map(|claim| claim.kind.clone())
            .collect();
        kinds.sort();
        kinds.dedup();
        ActivitySnapshot {
            active_task_count: owners.values().map(Vec::len).sum(),
            kinds,
            // BTreeMap keeps the owners sorted, which is what `describe` did.
            owners: owners.keys().cloned().collect(),
        }
    }

    /// A publisher is authoritative for its OWN claim set and replaces it
    /// wholesale. An unknown kind is DROPPED, never coerced into a known one: a
    /// renderer must not be able to invent a reason to keep the machine awake.
    pub fn publish(&self, owner_id: &str, claims: &[Value], now_ms: u64) -> ActivitySnapshot {
        let owner_id = owner_id.trim();
        if owner_id.is_empty() {
            return self.snapshot(now_ms);
        }
        let mut accepted: Vec<Claim> = Vec::new();
        for candidate in claims {
            let Some(kind) = candidate.get("kind").and_then(Value::as_str) else {
                continue;
            };
            if !QUALIFYING_KINDS.contains(&kind) {
                continue;
            }
            let work_id = candidate
                .get("workId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            if work_id.is_empty() || accepted.iter().any(|claim| claim.work_id == work_id) {
                continue;
            }
            accepted.push(Claim {
                kind: kind.to_owned(),
                work_id: work_id.to_owned(),
                claimed_at_ms: now_ms,
            });
            if accepted.len() >= MAX_CLAIMS_PER_OWNER {
                break;
            }
        }
        {
            let mut owners = self
                .by_owner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if accepted.is_empty() {
                owners.remove(owner_id);
            } else {
                owners.insert(owner_id.to_owned(), accepted);
            }
        }
        self.snapshot(now_ms)
    }

    /// A renderer that goes away loses its claims immediately, rather than
    /// merely eventually.
    pub fn drop_owner(&self, owner_id: &str, now_ms: u64) -> ActivitySnapshot {
        self.by_owner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(owner_id.trim());
        self.snapshot(now_ms)
    }
}

// ---------------------------------------------------------------------------
// The hold decision and the machine's activity state
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HoldDecision {
    pub should_hold: bool,
    pub active_task_count: usize,
    pub reason: &'static str,
}

/// The single place that decides whether the request is held.
///
/// All three conditions are required, and the ORDER of the refusals is
/// deliberate: the setting is checked first, so a user who turned it off is
/// never told the reason was something else.
pub fn decide_hold(
    keep_awake_during_active_tasks: bool,
    active_task_count: usize,
    authority_available: bool,
) -> HoldDecision {
    if !keep_awake_during_active_tasks {
        return HoldDecision {
            should_hold: false,
            active_task_count,
            reason: "setting_off",
        };
    }
    if active_task_count == 0 {
        return HoldDecision {
            should_hold: false,
            active_task_count,
            reason: "no_qualifying_work",
        };
    }
    if !authority_available {
        return HoldDecision {
            should_hold: false,
            active_task_count,
            reason: "authority_unavailable",
        };
    }
    HoldDecision {
        should_hold: true,
        active_task_count,
        reason: "holding",
    }
}

/// What the machine is doing, as OBSERVED. `battery_percent: None` means
/// unknown, and unknown never becomes `low_power` — a guess here would let the
/// app claim a state it never measured.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct MachineObservation {
    pub window_focused: bool,
    pub system_idle_seconds: u64,
    pub session_locked: bool,
    pub on_battery: bool,
    pub battery_percent: Option<f64>,
}

pub fn activity_state(observation: &MachineObservation) -> &'static str {
    if observation.session_locked {
        return "locked";
    }
    if observation.on_battery
        && observation
            .battery_percent
            .is_some_and(|percent| percent <= LOW_BATTERY_PERCENT)
    {
        return "low_power";
    }
    if observation.window_focused {
        return "active";
    }
    if observation.system_idle_seconds >= IDLE_SECONDS {
        "idle"
    } else {
        "active"
    }
}

// ---------------------------------------------------------------------------
// The preference, read from the settings file the shell already pins
// ---------------------------------------------------------------------------

/// `readCodevalancheDesktopKeepAwakePreference`: absent, unreadable or
/// malformed all mean FALSE. Keeping a machine awake is opt-in, so every
/// uncertain answer is the one that lets it sleep.
pub fn read_keep_awake_preference(settings_path: &Path) -> bool {
    use codevalanche_desktop_domain_api::settings::{SettingsEnvironment, SettingsStore};

    SettingsStore::new(SettingsEnvironment::explicit(settings_path)).keeps_awake_during_activity()
}

/// Resolve Power settings through the same authority as the rest of the app.
/// Keep the installed-profile fallback when no explicit document is selected.
pub fn resolve_settings_path(user_data_path: &Path, env: &BTreeMap<String, String>) -> PathBuf {
    use codevalanche_desktop_domain_api::settings::SettingsEnvironment;

    let profile =
        std::path::absolute(user_data_path).unwrap_or_else(|_| user_data_path.to_path_buf());
    let mut environment = SettingsEnvironment::user_data(&profile);
    let explicit = env
        .get("CODEVALANCHE_DESKTOP_SETTINGS_PATH")
        .filter(|value| !value.trim().is_empty());
    if let Some(path) = explicit {
        environment
            .values
            .insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), path.clone());
    }
    let primary = environment.settings_path().unwrap_or(profile);
    // Rehearsal never reads the installed product's legacy profile.
    if explicit.is_some() || primary.exists() || crate::install_identity::REHEARSAL {
        return primary;
    }
    env.get("LOCALAPPDATA")
        .and_then(|local| {
            SettingsEnvironment {
                values: BTreeMap::from([("LOCALAPPDATA".into(), local.clone())]),
                ..Default::default()
            }
            .settings_path()
        })
        .filter(|legacy| legacy.exists())
        .unwrap_or(primary)
}

/// The allow-listed environment, looked up case-insensitively (Git Bash spells
/// it `SYSTEMROOT`, PowerShell `SystemRoot`).
pub fn build_host_env(source: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    if !cfg!(windows) {
        return BTreeMap::new();
    }
    let mut env = BTreeMap::new();
    for name in HOST_ENV_ALLOW_LIST {
        let found = source
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.clone());
        if let Some(value) = found.filter(|value| !value.is_empty()) {
            env.insert((*name).to_owned(), value);
        }
    }
    env
}

// ---------------------------------------------------------------------------
// The resident host
// ---------------------------------------------------------------------------

struct PowerHost {
    exe_path: Option<PathBuf>,
    state_path: Option<PathBuf>,
    timeout: Duration,
    process: Option<HostProcess>,
    stopped: bool,
}

impl PowerHost {
    fn ensure_started(&mut self, sink: &EventSink) -> Result<(), &'static str> {
        if self.stopped {
            return Err("authority_stopped");
        }
        if self.process.is_some() {
            return Ok(());
        }
        let exe = self
            .exe_path
            .as_deref()
            .and_then(verify_executable)
            .ok_or("host_unavailable")?;
        let args = match self.state_path.as_deref() {
            Some(state) if state.is_absolute() => {
                vec!["--state".to_owned(), state.to_string_lossy().into_owned()]
            }
            _ => Vec::new(),
        };
        let env = build_host_env(&std::env::vars().collect());
        let process =
            HostProcess::spawn_with_env(&exe, &args, Some(&env)).map_err(|error| error.code())?;
        self.process = Some(process);

        // The opening `ready` frame is consumed here so every later frame is an
        // answer to a request. A host whose first word is not a valid `ready` is
        // not this protocol.
        match self.read_frame(sink) {
            Ok(frame) if frame.get("type") == Some(&json!("ready")) => Ok(()),
            Ok(_) => {
                self.reset();
                Err("host_frame_refused")
            }
            Err(code) => {
                self.reset();
                Err(code)
            }
        }
    }

    fn reset(&mut self) {
        if let Some(mut process) = self.process.take() {
            process.shutdown();
        }
    }

    fn read_frame(&mut self, sink: &EventSink) -> Result<Value, &'static str> {
        let process = self.process.as_ref().ok_or("host_exited")?;
        let frame = process.recv(self.timeout).map_err(|error| match error {
            HostProcessError::Timeout => "host_timeout",
            HostProcessError::Exited => "host_exited",
            other => other.code(),
        })?;
        // A refused frame must not silently satisfy a waiting request with a
        // value the product would not otherwise accept.
        if read_power_frame(&frame).is_none() {
            return Err("host_frame_refused");
        }
        sink(frame.clone());
        Ok(frame)
    }

    /// Exactly one frame per request, bounded. A host that stops answering fails
    /// its caller rather than stalling a quit.
    fn send(&mut self, request: Value, sink: &EventSink) -> Result<Value, &'static str> {
        self.ensure_started(sink)?;
        let written = self
            .process
            .as_mut()
            .ok_or("host_exited")?
            .send(&request)
            .map_err(|error| error.code());
        if let Err(code) = written {
            self.reset();
            return Err(code);
        }
        match self.read_frame(sink) {
            Ok(frame) => Ok(frame),
            Err(code) => {
                // A host that broke mid-request is not reused; the next call
                // starts a fresh one rather than inheriting an unknown position
                // in the frame stream.
                self.reset();
                Err(code)
            }
        }
    }

    fn stop(&mut self, sink: &EventSink) {
        self.stopped = true;
        if self.process.is_some() {
            // Ask, then drop: the host releases on `shutdown` and again on EOF,
            // and Windows releases a third time when the process goes. Three
            // independent releases for one request, on purpose.
            let _ = self.send(json!({ "type": "shutdown" }), sink);
        }
        self.reset();
    }
}

/// The same canonical-regular-file check the `.cjs` performs before spawning.
pub fn verify_executable(candidate: &Path) -> Option<PathBuf> {
    if !candidate.is_absolute() {
        return None;
    }
    if candidate
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case(executable_name())
    {
        let metadata = std::fs::symlink_metadata(candidate).ok()?;
        if metadata.is_file() && !metadata.file_type().is_symlink() {
            return Some(candidate.to_path_buf());
        }
    }
    None
}

// ---------------------------------------------------------------------------
// The authority
// ---------------------------------------------------------------------------

/// Publishes a sleep-interruption event. Agent A's emitter supplies this.
pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;
/// Reads what the machine is doing. Needs window focus and idle time, which are
/// the shell's to observe.
pub type MachineObserver = Arc<dyn Fn() -> MachineObservation + Send + Sync>;
/// Opens a URI. Injected the way the `.cjs` injects `shell.openExternal`, so a
/// test never opens a Settings window on somebody's desktop.
pub type UriOpener = Arc<dyn Fn(&str) -> Result<(), OpenFailed> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OpenFailed;

pub fn null_event_sink() -> EventSink {
    Arc::new(|_frame| {})
}

/// The conservative default: nothing focused, nothing idle, nothing known.
/// Yields `active`, which is the answer that claims the least.
pub fn unknown_machine_observer() -> MachineObserver {
    Arc::new(MachineObservation::default)
}

/// Refuses rather than guessing at a way to open a URI.
pub fn unavailable_uri_opener() -> UriOpener {
    Arc::new(|_uri| Err(OpenFailed))
}

/// Opens a URI through Windows' own shell association.
///
/// `ShellExecuteW` rather than `cmd /c start`: no shell is involved, so there is
/// nothing to quote and nothing to inject. The only URI ever passed is this
/// module's constant.
#[cfg(windows)]
pub fn windows_uri_opener() -> UriOpener {
    Arc::new(|uri| crate::commands::open_uri(uri).map_err(|()| OpenFailed))
}

pub struct PowerConfig {
    pub exe_path: Option<PathBuf>,
    /// `--state <path>`, the host's own ledger.
    pub state_path: Option<PathBuf>,
    pub settings_path: PathBuf,
    /// Who the claims belong to. One Studio window means one owner.
    pub owner_id: String,
    pub timeout: Duration,
    pub observer: MachineObserver,
    pub opener: UriOpener,
    pub event_sink: EventSink,
}

impl PowerConfig {
    /// A configuration with no host and no way to open Settings: reads answer
    /// `authority_unavailable`, which is the honest state before wiring.
    pub fn unavailable(settings_path: PathBuf) -> Self {
        Self {
            exe_path: None,
            state_path: None,
            settings_path,
            owner_id: "renderer:studio".to_owned(),
            timeout: DEFAULT_REQUEST_TIMEOUT,
            observer: unknown_machine_observer(),
            opener: unavailable_uri_opener(),
            event_sink: null_event_sink(),
        }
    }
}

pub struct PowerAuthorityImpl {
    config: PowerConfig,
    registry: ActivityRegistry,
    host: Mutex<PowerHost>,
    held: Mutex<bool>,
    backend_reader: Mutex<Option<BackendActivityReader>>,
    observed_active_tasks: std::sync::atomic::AtomicUsize,
    // (stopped, pending wake). This drives the incumbent authority, not another
    // OS inhibitor or a second source of activity truth.
    reconcile_wake: Arc<(Mutex<(bool, bool)>, Condvar)>,
}

impl PowerAuthorityImpl {
    pub fn new(config: PowerConfig) -> Self {
        let host = PowerHost {
            exe_path: config.exe_path.clone(),
            state_path: config.state_path.clone(),
            timeout: config.timeout,
            process: None,
            stopped: false,
        };
        Self {
            config,
            registry: ActivityRegistry::default(),
            host: Mutex::new(host),
            held: Mutex::new(false),
            backend_reader: Mutex::new(None),
            observed_active_tasks: std::sync::atomic::AtomicUsize::new(0),
            reconcile_wake: Arc::new((Mutex::new((false, false)), Condvar::new())),
        }
    }

    fn authority_available(&self) -> bool {
        self.config
            .exe_path
            .as_deref()
            .and_then(verify_executable)
            .is_some()
    }

    fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or_default()
    }

    /// The reconcile loop: decide, then make the OS request match the decision.
    /// Releasing is idempotent and cheap; a missed release costs a flat battery.
    /// W6-TRAY: the tray hears the count first, before any lock here is taken.
    fn reconcile(&self) -> (HoldDecision, ActivitySnapshot, bool) {
        let snapshot = self.activity_snapshot(Self::now_ms());
        crate::desktop_integration::tray::notify_agent_activity(snapshot.active_task_count);
        let decision = decide_hold(
            read_keep_awake_preference(&self.config.settings_path),
            snapshot.active_task_count,
            self.authority_available(),
        );
        let mut held = self
            .held
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut host = self
            .host
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if decision.should_hold {
            let outcome = host.send(
                json!({ "type": "hold", "activeTaskCount": decision.active_task_count }),
                &self.config.event_sink,
            );
            *held = matches!(&outcome, Ok(frame) if frame.get("type") == Some(&json!("hold")));
        } else if *held || decision.reason != "setting_off" {
            let _ = host.send(json!({ "type": "release" }), &self.config.event_sink);
            *held = false;
        }
        (decision, snapshot, *held)
    }

    fn activity_snapshot(&self, now_ms: u64) -> ActivitySnapshot {
        let reader = self.backend_reader.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        let backend = reader.map(|read| read()).unwrap_or_default();
        let snapshot = self.registry.snapshot_with_backend(now_ms, &backend);
        self.observed_active_tasks.store(snapshot.active_task_count, std::sync::atomic::Ordering::Release);
        snapshot
    }

    pub(crate) fn start_backend_reconciliation(self: &Arc<Self>, reader: BackendActivityReader) {
        let mut installed = self.backend_reader.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if installed.is_some() { return; }
        *installed = Some(reader); drop(installed);
        let weak = Arc::downgrade(self);
        let wake = Arc::clone(&self.reconcile_wake);
        std::thread::spawn(move || loop {
            let (lock, changed) = &*wake;
            let state = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let (mut state, _) = changed.wait_timeout_while(state, Duration::from_secs(15), |state| !state.0 && !state.1)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.0 { break; }
            state.1 = false; drop(state);
            let Some(authority) = weak.upgrade() else { break; };
            let _ = authority.reconcile();
        });
        self.request_reconcile();
    }

    pub(crate) fn request_reconcile(&self) {
        let (lock, changed) = &*self.reconcile_wake;
        let mut state = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.0 { state.1 = true; changed.notify_one(); }
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        match path {
            "power.getStatus" => self.get_status(),
            "power.publishActivity" => self.publish_activity(request),
            "power.openWindowsPowerSettings" => self.open_settings(),
            // The frames themselves travel through the event sink; this only
            // acknowledges that the surface exists and is readable.
            "power.onEvent" => json!({ "ok": true }),
            _ => json!({ "ok": false, "error": REQUEST_INVALID }),
        }
    }

    fn get_status(&self) -> Value {
        let (decision, snapshot, _held) = self.reconcile();
        let status = self
            .host
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .send(json!({ "type": "status" }), &self.config.event_sink);
        let authority_available = self.authority_available();
        match status {
            Ok(frame) if frame.get("type") == Some(&json!("status")) => json!({
                "ok": true,
                "status": frame,
                "authorityAvailable": authority_available,
                "activeTaskCount": snapshot.active_task_count,
                "holdReason": decision.reason,
                "activityState": activity_state(&(self.config.observer)()),
            }),
            Ok(frame) => json!({
                // A `refusal` frame carries the host's own code; anything else
                // that is not a status is not an answer to this question.
                "ok": false,
                "error": frame.get("code").and_then(Value::as_str).unwrap_or("host_frame_refused"),
                "authorityAvailable": authority_available,
                "activeTaskCount": snapshot.active_task_count,
            }),
            Err(code) => json!({
                "ok": false,
                "error": code,
                "authorityAvailable": authority_available,
                "activeTaskCount": snapshot.active_task_count,
            }),
        }
    }

    fn publish_activity(&self, request: &Value) -> Value {
        self.record_renderer_activity(request);
        self.reconcile_published_activity()
    }

    pub(crate) fn record_renderer_activity(&self, request: &Value) -> Value {
        let claims = request
            .get("claims")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        self.registry.publish(&self.config.owner_id, &claims, Self::now_ms());
        json!({"ok":true})
    }

    pub(crate) fn reconcile_published_activity(&self) -> Value {
        let (decision, snapshot, held) = self.reconcile();
        json!({
            "ok": true,
            "activeTaskCount": snapshot.active_task_count,
            "held": held,
            "holdReason": decision.reason,
        })
    }

    fn open_settings(&self) -> Value {
        if !cfg!(windows) {
            return json!({ "ok": false, "error": "unsupported_platform" });
        }
        match (self.config.opener)(WINDOWS_POWER_SETTINGS_URI) {
            // `mutatedPowerPlan` is reported as a fact, and it is always false:
            // Codevalanche opens the page, it does not edit anybody's plan.
            Ok(()) => json!({
                "ok": true,
                "uri": WINDOWS_POWER_SETTINGS_URI,
                "mutatedPowerPlan": false,
            }),
            Err(OpenFailed) => json!({ "ok": false, "error": "open_failed" }),
        }
    }

    /// Drops one owner's claims and reconciles, for a window that went away.
    pub fn drop_owner(&self, owner_id: &str) {
        self.registry.drop_owner(owner_id, Self::now_ms());
        let _ = self.reconcile();
    }

    /// Releases the request and stops the host.
    pub fn shutdown(&self) {
        let (lock, changed) = &*self.reconcile_wake;
        lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner).0 = true;
        changed.notify_all();
        // Same order as reconcile: held -> host. Never invert these locks while
        // the native background observer can be inside a host exchange.
        let mut held = self.held.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.host
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .stop(&self.config.event_sink);
        *held = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_activity_survives_renderer_expiry_and_withdrawal_then_releases_its_stale_mirror() {
        let registry = ActivityRegistry::new(90);
        registry.publish("renderer", &[json!({"kind":"agent_run","workId":"run"})], 0);
        let mut native = BackendPowerActivity { active_task_count: 1, owned_run_ids: ["run".to_owned()].into_iter().collect() };
        assert_eq!(registry.snapshot_with_backend(1, &native).active_task_count, 1);
        assert_eq!(registry.snapshot_with_backend(1000, &native).active_task_count, 1);
        registry.publish("renderer", &[], 1001);
        assert_eq!(registry.snapshot_with_backend(1001, &native).active_task_count, 1);
        registry.publish("renderer", &[json!({"kind":"agent_run","workId":"run"})], 1002);
        native.active_task_count = 0;
        assert_eq!(registry.snapshot_with_backend(1003, &native).active_task_count, 0);
        registry.publish("renderer", &[json!({"kind":"automation_run","workId":"run"})], 1004);
        assert_eq!(registry.snapshot_with_backend(1004, &native).active_task_count, 1);
    }

    #[test]
    fn native_reconcile_wakes_without_a_renderer_and_stops_on_shutdown() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let root = tempfile::tempdir().unwrap();
        let authority = Arc::new(PowerAuthorityImpl::new(PowerConfig::unavailable(root.path().join("settings.json"))));
        let count = Arc::new(AtomicUsize::new(1));
        let observed = Arc::clone(&count);
        let (sender, receiver) = std::sync::mpsc::channel();
        authority.start_backend_reconciliation(Arc::new(move || {
            let value = observed.load(Ordering::Acquire);
            sender.send(value).unwrap();
            BackendPowerActivity { active_task_count: value, owned_run_ids: Default::default() }
        }));
        assert_eq!(receiver.recv_timeout(Duration::from_secs(2)).unwrap(), 1);
        count.store(0, Ordering::Release);
        authority.request_reconcile();
        assert_eq!(receiver.recv_timeout(Duration::from_secs(2)).unwrap(), 0);
        authority.shutdown();
        authority.request_reconcile();
        assert!(receiver.recv_timeout(Duration::from_millis(50)).is_err());
        assert!(!decide_hold(false, 10, true).should_hold, "user setting always wins");
    }
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;

    fn scope_claims() -> serde_json::Map<String, Value> {
        let mut claims = serde_json::Map::new();
        claims.insert("scope".into(), json!(SCOPE));
        claims.insert("preventsIdleSleep".into(), json!(true));
        for key in [
            "preventsDisplaySleep",
            "overridesManualSleep",
            "overridesLidClose",
            "overridesShutdown",
            "overridesLowBattery",
            "overridesPolicy",
            "executesWhileSuspended",
        ] {
            claims.insert(key.into(), json!(false));
        }
        claims
    }

    fn status_frame(held: bool, active: i64) -> Value {
        let mut frame = scope_claims();
        frame.insert("type".into(), json!("status"));
        frame.insert("held".into(), json!(held));
        frame.insert("activeTaskCount".into(), json!(active));
        frame.insert("lidCloseAction".into(), json!("sleep"));
        frame.insert("powerSource".into(), json!("ac"));
        frame.insert(
            "capabilities".into(),
            json!({ "systemRequiredRequest": true, "lidPolicyRead": true }),
        );
        Value::Object(frame)
    }

    fn settings_with(keep_awake: bool) -> (tempfile::TempDir, PathBuf) {
        let directory = tempdir().expect("tempdir");
        let path = directory.path().join("settings.json");
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({ "power": { "keepAwakeDuringActiveTasks": keep_awake } }))
                .expect("json"),
        )
        .expect("write");
        (directory, path)
    }

    #[test]
    fn the_adapter_covers_all_four_power_methods() {
        assert_eq!(PATHS.len(), 4);
    }

    // ── frames ─────────────────────────────────────────────────────────────

    #[test]
    fn a_frame_claiming_powers_the_product_does_not_have_is_refused() {
        assert!(read_power_frame(&status_frame(true, 2)).is_some());
        // Each disclaimer flipped in turn. Every one of these is a frame saying
        // the app can do something it must never claim.
        for key in [
            "overridesManualSleep",
            "overridesLidClose",
            "overridesShutdown",
            "overridesLowBattery",
            "overridesPolicy",
            "executesWhileSuspended",
            "preventsDisplaySleep",
        ] {
            let mut frame = status_frame(true, 2);
            frame[key] = json!(true);
            assert!(
                read_power_frame(&frame).is_none(),
                "accepted a frame claiming {key}"
            );
        }
        // And the inverse: a frame that does not even claim to prevent idle
        // sleep is not the frame this protocol defines.
        let mut frame = status_frame(true, 2);
        frame["preventsIdleSleep"] = json!(false);
        assert!(read_power_frame(&frame).is_none());
        let mut frame = status_frame(true, 2);
        frame["scope"] = json!("everything");
        assert!(read_power_frame(&frame).is_none());
    }

    #[test]
    fn a_hold_with_no_work_behind_it_is_refused() {
        // The exact defect this surface exists to prevent: a request held while
        // nothing is running.
        assert!(read_power_frame(&status_frame(true, 0)).is_none());
        assert!(read_power_frame(&status_frame(false, 0)).is_some());
        let mut negative = status_frame(false, 0);
        negative["activeTaskCount"] = json!(-1);
        assert!(read_power_frame(&negative).is_none());
    }

    #[test]
    fn a_frame_with_an_extra_or_missing_key_is_refused() {
        let mut extra = status_frame(false, 0);
        extra["surprise"] = json!(true);
        assert!(read_power_frame(&extra).is_none());

        let mut missing = status_frame(false, 0);
        missing
            .as_object_mut()
            .expect("object")
            .remove("powerSource");
        assert!(read_power_frame(&missing).is_none());

        assert!(read_power_frame(&json!({ "type": "unknown" })).is_none());
        assert!(read_power_frame(&json!([])).is_none());
    }

    #[test]
    fn the_ready_frame_must_be_this_protocol_version() {
        let ready = json!({
            "type": "ready", "protocolVersion": 1, "pid": 4242, "platform": "win32",
            "capabilities": { "systemRequiredRequest": true, "lidPolicyRead": true }
        });
        assert!(read_power_frame(&ready).is_some());
        let mut older = ready.clone();
        older["protocolVersion"] = json!(0);
        assert!(read_power_frame(&older).is_none());
        let mut no_pid = ready.clone();
        no_pid["pid"] = json!(0);
        assert!(read_power_frame(&no_pid).is_none());
    }

    #[test]
    fn a_sleep_event_claiming_work_continued_while_suspended_is_refused() {
        let honest = json!({
            "type": "sleepInterruption", "suspendedAtMs": 1_700_000_000_000i64,
            "resumedAtMs": 1_700_000_060_000i64, "activeTaskCountAtSuspend": 2,
            "executedWhileSuspended": false, "reconciled": true
        });
        assert!(read_power_frame(&honest).is_some());
        let mut dishonest = honest.clone();
        dishonest["executedWhileSuspended"] = json!(true);
        assert!(read_power_frame(&dishonest).is_none());
        // A machine that has not resumed yet is legitimate.
        let mut unresumed = honest;
        unresumed["resumedAtMs"] = Value::Null;
        assert!(read_power_frame(&unresumed).is_some());
    }

    // ── the lease, which is the whole safety argument ──────────────────────

    #[test]
    fn a_publisher_that_goes_quiet_expires_without_anyone_noticing_it_died() {
        let registry = ActivityRegistry::new(90_000);
        let claims = vec![json!({ "kind": "agent_run", "workId": "run_1" })];
        assert_eq!(
            registry
                .publish("renderer:1", &claims, 1_000)
                .active_task_count,
            1
        );
        // Still believed comfortably inside the TTL.
        assert_eq!(registry.snapshot(60_000).active_task_count, 1);
        // And gone afterwards, with no timer, no death notice and no IPC.
        assert_eq!(registry.snapshot(91_001).active_task_count, 0);
        assert!(registry.snapshot(91_001).owners.is_empty());
    }

    #[test]
    fn a_renderer_cannot_invent_a_reason_to_keep_the_machine_awake() {
        let registry = ActivityRegistry::default();
        let hostile = vec![
            json!({ "kind": "cryptomining", "workId": "run_1" }),
            json!({ "kind": "watching_a_video", "workId": "run_2" }),
            json!({ "kind": "agent_run", "workId": "" }),
            json!({ "kind": "agent_run" }),
            json!({ "workId": "run_3" }),
            json!("agent_run"),
        ];
        assert_eq!(
            registry
                .publish("renderer:1", &hostile, 1_000)
                .active_task_count,
            0
        );
        // Only the closed set qualifies.
        for kind in QUALIFYING_KINDS {
            let claims = vec![json!({ "kind": kind, "workId": "run_1" })];
            assert_eq!(
                registry
                    .publish("renderer:1", &claims, 1_000)
                    .active_task_count,
                1,
                "{kind} did not qualify"
            );
        }
    }

    #[test]
    fn one_publisher_cannot_inflate_the_count_and_duplicates_collapse() {
        let registry = ActivityRegistry::default();
        let many: Vec<Value> = (0..600)
            .map(|index| json!({ "kind": "agent_run", "workId": format!("run_{index}") }))
            .collect();
        assert_eq!(
            registry
                .publish("renderer:1", &many, 1_000)
                .active_task_count,
            MAX_CLAIMS_PER_OWNER
        );
        let duplicated = vec![
            json!({ "kind": "agent_run", "workId": "run_1" }),
            json!({ "kind": "automation_run", "workId": " run_1 " }),
        ];
        assert_eq!(
            registry
                .publish("renderer:1", &duplicated, 1_000)
                .active_task_count,
            1
        );
    }

    #[test]
    fn a_publisher_replaces_its_own_set_and_leaves_other_owners_alone() {
        let registry = ActivityRegistry::default();
        registry.publish(
            "renderer:1",
            &[json!({ "kind": "agent_run", "workId": "a" })],
            1_000,
        );
        registry.publish(
            "renderer:2",
            &[json!({ "kind": "agent_run", "workId": "b" })],
            1_000,
        );
        assert_eq!(registry.snapshot(1_000).active_task_count, 2);
        // An empty publish is "I am doing nothing", not "ignore me".
        let after = registry.publish("renderer:1", &[], 1_000);
        assert_eq!(after.active_task_count, 1);
        assert_eq!(after.owners, vec!["renderer:2"]);
        // And a window that goes away loses its claims at once.
        assert_eq!(
            registry.drop_owner("renderer:2", 1_000).active_task_count,
            0
        );
    }

    // ── the decision ───────────────────────────────────────────────────────

    #[test]
    fn the_setting_is_checked_before_anything_else() {
        // A user who turned it off is never told the reason was something else.
        assert_eq!(decide_hold(false, 0, false).reason, "setting_off");
        assert_eq!(decide_hold(false, 5, true).reason, "setting_off");
        assert_eq!(decide_hold(true, 0, true).reason, "no_qualifying_work");
        assert_eq!(decide_hold(true, 2, false).reason, "authority_unavailable");
        let holding = decide_hold(true, 2, true);
        assert!(holding.should_hold);
        assert_eq!(holding.reason, "holding");
        // Only the last one holds.
        for decision in [
            decide_hold(false, 5, true),
            decide_hold(true, 0, true),
            decide_hold(true, 2, false),
        ] {
            assert!(!decision.should_hold, "{} held", decision.reason);
        }
    }

    #[test]
    fn keeping_the_machine_awake_is_opt_in_and_every_uncertainty_says_no() {
        let (_directory, path) = settings_with(true);
        assert!(read_keep_awake_preference(&path));
        let (_off, off_path) = settings_with(false);
        assert!(!read_keep_awake_preference(&off_path));

        let directory = tempdir().expect("tempdir");
        // Absent, unparseable, and present-but-not-a-boolean all mean false.
        assert!(!read_keep_awake_preference(
            &directory.path().join("settings.json")
        ));
        let broken = directory.path().join("broken.json");
        std::fs::write(&broken, b"{not json").expect("write");
        assert!(!read_keep_awake_preference(&broken));
        let truthy = directory.path().join("truthy.json");
        std::fs::write(
            &truthy,
            br#"{"power":{"keepAwakeDuringActiveTasks":"yes"}}"#,
        )
        .expect("write");
        assert!(!read_keep_awake_preference(&truthy));

        std::fs::write(
            &truthy,
            br#"{"schemaVersion":"9.0.0","power":{"keepAwakeDuringActiveTasks":true}}"#,
        )
        .expect("write");
        assert!(!read_keep_awake_preference(&truthy), "unsupported Settings schema");
    }

    #[test]
    fn an_unknown_battery_never_becomes_a_low_power_claim() {
        let on_battery = MachineObservation {
            on_battery: true,
            battery_percent: None,
            ..MachineObservation::default()
        };
        assert_eq!(activity_state(&on_battery), "active");
        assert_eq!(
            activity_state(&MachineObservation {
                battery_percent: Some(5.0),
                ..on_battery
            }),
            "low_power"
        );
        // Locked wins over everything, including a low battery.
        assert_eq!(
            activity_state(&MachineObservation {
                session_locked: true,
                battery_percent: Some(5.0),
                ..on_battery
            }),
            "locked"
        );
        assert_eq!(
            activity_state(&MachineObservation {
                window_focused: true,
                system_idle_seconds: 9_000,
                ..MachineObservation::default()
            }),
            "active"
        );
        assert_eq!(
            activity_state(&MachineObservation {
                system_idle_seconds: IDLE_SECONDS,
                ..MachineObservation::default()
            }),
            "idle"
        );
        assert_eq!(
            activity_state(&MachineObservation {
                system_idle_seconds: IDLE_SECONDS - 1,
                ..MachineObservation::default()
            }),
            "active"
        );
    }

    #[test]
    fn the_power_setting_reads_the_explicit_settings_document() {
        let root = tempdir().expect("fixture profile");
        let primary = root.path().join("settings.json");
        let selected = root.path().join("selected.json");
        std::fs::write(&primary, br#"{"power":{"keepAwakeDuringActiveTasks":false}}"#).expect("default settings");
        std::fs::write(&selected, br#"{"power":{"keepAwakeDuringActiveTasks":true}}"#).expect("selected settings");
        let environment = BTreeMap::from([(
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
            selected.to_string_lossy().into_owned(),
        )]);
        let path = resolve_settings_path(root.path(), &environment);
        assert_eq!(path, selected);
        assert!(read_keep_awake_preference(&path));
    }

    #[test]
    fn the_settings_path_falls_back_to_the_legacy_file_only_while_there_is_none() {
        let directory = tempdir().expect("tempdir");
        let user_data = directory.path().join("userData");
        let local = directory.path().join("Local");
        std::fs::create_dir_all(&user_data).expect("userData");
        std::fs::create_dir_all(local.join("CodevalancheDesktop")).expect("legacy dir");
        let legacy = local.join("CodevalancheDesktop").join("settings.json");
        std::fs::write(&legacy, b"{}").expect("legacy");
        let env: BTreeMap<String, String> = [(
            "LOCALAPPDATA".to_owned(),
            local.to_string_lossy().into_owned(),
        )]
        .into_iter()
        .collect();

        assert_eq!(resolve_settings_path(&user_data, &env), legacy);

        let primary = user_data.join("settings.json");
        std::fs::write(&primary, b"{}").expect("primary");
        assert_eq!(resolve_settings_path(&user_data, &env), primary);

        // An absolute override wins. A relative path falls back to this profile.
        let explicit = directory.path().join("elsewhere").join("settings.json");
        let mut with_override = env.clone();
        with_override.insert(
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".to_owned(),
            explicit.to_string_lossy().into_owned(),
        );
        assert_eq!(resolve_settings_path(&user_data, &with_override), explicit);
        let mut relative = env;
        relative.insert(
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".to_owned(),
            "elsewhere/selected.json".to_owned(),
        );
        assert_eq!(resolve_settings_path(&user_data, &relative), primary);
    }

    #[test]
    fn the_host_environment_is_an_allow_list_read_case_insensitively() {
        let source: BTreeMap<String, String> = [
            ("SYSTEMROOT", "C:\\Windows"),
            ("ANTHROPIC_API_KEY", "sk-must-not-cross"),
            ("PATH", "C:\\Windows"),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
        let env = build_host_env(&source);
        if cfg!(windows) {
            assert_eq!(
                env.get("SystemRoot").map(String::as_str),
                Some("C:\\Windows")
            );
            assert_eq!(env.len(), 1);
        }
        assert!(!env.contains_key("ANTHROPIC_API_KEY"));
        assert!(!format!("{env:?}").contains("sk-must-not-cross"));
    }

    // ── the authority ──────────────────────────────────────────────────────

    #[test]
    fn without_a_host_the_status_refuses_and_says_the_authority_is_missing() {
        let (_directory, settings) = settings_with(true);
        let authority = PowerAuthorityImpl::new(PowerConfig::unavailable(settings));
        let answer = authority.invoke("power.getStatus", &Value::Null);
        assert_eq!(answer["ok"], json!(false));
        assert_eq!(answer["error"], json!("host_unavailable"));
        assert_eq!(answer["authorityAvailable"], json!(false));
    }

    #[test]
    fn publishing_work_with_no_authority_reports_why_it_is_not_held() {
        let (_directory, settings) = settings_with(true);
        let authority = PowerAuthorityImpl::new(PowerConfig::unavailable(settings));
        let answer = authority.invoke(
            "power.publishActivity",
            &json!({ "claims": [{ "kind": "agent_run", "workId": "run_1" }] }),
        );
        assert_eq!(answer["ok"], json!(true));
        assert_eq!(answer["activeTaskCount"], json!(1));
        assert_eq!(answer["held"], json!(false));
        // The work is real and the setting is on; the missing piece is named.
        assert_eq!(answer["holdReason"], json!("authority_unavailable"));
    }

    #[test]
    fn with_the_setting_off_no_amount_of_work_asks_for_a_hold() {
        let (_directory, settings) = settings_with(false);
        let authority = PowerAuthorityImpl::new(PowerConfig::unavailable(settings));
        let answer = authority.invoke(
            "power.publishActivity",
            &json!({ "claims": [{ "kind": "agent_run", "workId": "run_1" }] }),
        );
        assert_eq!(answer["holdReason"], json!("setting_off"));
        assert_eq!(answer["held"], json!(false));
    }

    #[test]
    fn opening_the_settings_page_passes_the_constant_uri_and_mutates_nothing() {
        let (_directory, settings) = settings_with(true);
        let opened = Arc::new(Mutex::new(Vec::<String>::new()));
        let recorder = opened.clone();
        let authority = PowerAuthorityImpl::new(PowerConfig {
            opener: Arc::new(move |uri: &str| {
                recorder.lock().expect("lock").push(uri.to_owned());
                Ok(())
            }),
            ..PowerConfig::unavailable(settings)
        });
        let answer = authority.invoke("power.openWindowsPowerSettings", &Value::Null);
        if cfg!(windows) {
            assert_eq!(answer["ok"], json!(true));
            assert_eq!(answer["uri"], json!("ms-settings:powersleep"));
            assert_eq!(answer["mutatedPowerPlan"], json!(false));
            // Exactly the constant, and nothing a caller supplied.
            assert_eq!(
                *opened.lock().expect("lock"),
                vec!["ms-settings:powersleep"]
            );
        } else {
            assert_eq!(answer["error"], json!("unsupported_platform"));
        }
    }

    #[test]
    fn an_opener_that_fails_is_a_refusal_not_a_silent_success() {
        let (_directory, settings) = settings_with(true);
        let authority = PowerAuthorityImpl::new(PowerConfig::unavailable(settings));
        let answer = authority.invoke("power.openWindowsPowerSettings", &Value::Null);
        assert_eq!(answer["ok"], json!(false));
        if cfg!(windows) {
            assert_eq!(answer["error"], json!("open_failed"));
        }
    }

    // ── live, against the real host ────────────────────────────────────────

    /// LIVE. Drives the real `codevalanche-windows-power-host.exe`.
    ///
    /// Read-only by nature: it asks for status, publishes one claim, and
    /// releases. The OS request it may take is owned by the host PROCESS, which
    /// this test stops before it returns — so nothing survives the run.
    ///
    /// Point `CODEVALANCHE_POWER_HOST_EXE` at the built binary.
    #[test]
    fn a_real_host_answers_status_and_honours_the_hold_decision() {
        let Ok(exe) = std::env::var("CODEVALANCHE_POWER_HOST_EXE") else {
            return;
        };
        let directory = tempdir().expect("tempdir");
        let settings = directory.path().join("settings.json");
        std::fs::write(
            &settings,
            br#"{"power":{"keepAwakeDuringActiveTasks":true}}"#,
        )
        .expect("settings");
        let events = Arc::new(AtomicUsize::new(0));
        let counter = events.clone();
        let authority = PowerAuthorityImpl::new(PowerConfig {
            exe_path: Some(PathBuf::from(exe)),
            state_path: Some(directory.path().join("power-state.json")),
            event_sink: Arc::new(move |frame: Value| {
                // Every frame the host emits is a frame the reader accepted.
                assert!(read_power_frame(&frame).is_some(), "unvalidated {frame}");
                counter.fetch_add(1, Ordering::SeqCst);
            }),
            ..PowerConfig::unavailable(settings)
        });

        // Nothing is running yet, so the honest answer is that nothing is held.
        let idle = authority.invoke("power.getStatus", &Value::Null);
        assert_eq!(idle["ok"], json!(true), "live status failed: {idle}");
        assert_eq!(idle["holdReason"], json!("no_qualifying_work"));
        assert_eq!(idle["status"]["held"], json!(false));
        assert_eq!(idle["authorityAvailable"], json!(true));
        assert!(
            ["active", "idle", "locked", "low_power"]
                .contains(&idle["activityState"].as_str().unwrap_or_default()),
            "activityState was {}",
            idle["activityState"]
        );

        // Real work: the request is taken, and the status agrees.
        let published = authority.invoke(
            "power.publishActivity",
            &json!({ "claims": [{ "kind": "agent_run", "workId": "run_1" }] }),
        );
        assert_eq!(published["holdReason"], json!("holding"));
        assert_eq!(published["held"], json!(true), "the host refused the hold");
        let holding = authority.invoke("power.getStatus", &Value::Null);
        assert_eq!(holding["status"]["held"], json!(true));
        assert_eq!(holding["status"]["activeTaskCount"], json!(1));

        // The work stops, and so does the request. This is the release that a
        // dead publisher would otherwise never send.
        let released = authority.invoke("power.publishActivity", &json!({ "claims": [] }));
        assert_eq!(released["held"], json!(false));
        assert_eq!(released["holdReason"], json!("no_qualifying_work"));
        let after = authority.invoke("power.getStatus", &Value::Null);
        assert_eq!(after["status"]["held"], json!(false));

        authority.shutdown();
        assert!(events.load(Ordering::SeqCst) > 0, "no frames were observed");

        // And once stopped, it refuses rather than resurrecting a host.
        let stopped = authority.invoke("power.getStatus", &Value::Null);
        assert_eq!(stopped["ok"], json!(false));
        assert_eq!(stopped["error"], json!("authority_stopped"));
    }
}

//! L5b: the managed local engine (`creator-local`) a Claude Code or Codex run
//! executes against: its endpoint and lock (`codevalancheDesktopManagedLocalEngineConfig.ts`,
//! `...Trust.ts`), the endpoint trust probe (`...EndpointTrust.ts`), the
//! runtime status and instance binding (`codevalancheDesktopLocalAiRuntimeLifecycleClient.ts`,
//! `codexCliManagedLocalInstance.ts`), the model-ready wait
//! (`codevalancheDesktopLocalEngineModelReadyWait.ts`), the round lease
//! (`managedLocalRoundLease.ts`, `managedLocalRoundLeaseHttp.ts`) and the death
//! watch (`codevalancheDesktopLocalEngineDeathWatch.ts`).
//!
//! The engine is not owned by a run. A run reads the lock, asks the control
//! plane, holds exactly one round, and releases it when its reservation ends.
//! The engine token and the lease token never enter an error, a trace or a
//! message; they live in the reservation's environment and its known secrets.
use super::env::Env;
use codevalanche_loopback_http::proof;
use codevalanche_ai_connections::{trim_ecma, HttpTransport, TransportError};
mod http;
use http::{auth, get, get_with_headers, post};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub const DRIVER_ID: &str = "creator-local";
pub const DEFAULT_PORT: u16 = 11540;
pub const TOKEN_HEADER: &str = "x-codevalanche-engine-token";
pub const ENGINE_NAME: &str = "node-llama-cpp";
/// `CODEVALANCHE_LOCAL_ENGINE_RUNTIME_STATUS_TIMEOUT_MS`.
pub const STATUS_TIMEOUT_MS: u64 = 4_000;
/// `CODEVALANCHE_LOCAL_ENGINE_RUNTIME_TIMEOUT_MS`.
pub const ACTION_TIMEOUT_MS: u64 = 120_000;
/// `CODEVALANCHE_MANAGED_ENGINE_PROBE_TIMEOUT_MS`.
pub const PROBE_TIMEOUT_MS: u64 = 1_500;
/// `CODEVALANCHE_LOCAL_ENGINE_MODEL_READY_WAIT_TIMEOUT_MS` / `_POLL_INTERVAL_MS`.
pub const READY_TIMEOUT_MS: u64 = 180_000;
pub const READY_POLL_MS: u64 = 1_500;
/// `CODEX_LOCAL_DEATH_PROBE_SETTLE_MS`.
pub const CODEX_DEATH_PROBE_SETTLE_MS: u64 = 3_000;

// ---------------------------------------------------------------------------
// Endpoint, paths, lock.
// ---------------------------------------------------------------------------

/// `readCodevalancheManagedEngineEnv`: the current name, then its `CREATOR_`
/// spelling, each trimmed and non-empty.
pub fn engine_env<'a>(env: &'a Env, name: &str) -> Option<&'a str> {
    let read = |key: &str| env.get(key).map(|s| trim_ecma(s)).filter(|s| !s.is_empty());
    read(name).or_else(|| name.strip_prefix("CODEVALANCHE_").and_then(|rest| read(&format!("CREATOR_{rest}"))))
}

/// `Number(raw)` for the spellings that can yield an integer.
fn js_number(raw: &str) -> Option<f64> {
    let lower = raw.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = lower.strip_prefix(prefix) {
            return u128::from_str_radix(digits, radix).ok().map(|n| n as f64);
        }
    }
    let valid = !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b))
        && raw.bytes().any(|b| b.is_ascii_digit());
    if valid { raw.parse::<f64>().ok() } else { None }
}

/// `resolveCodevalancheManagedLocalEnginePort`.
pub fn port(env: &Env) -> u16 {
    engine_env(env, "CODEVALANCHE_MANAGED_ENGINE_PORT")
        .and_then(js_number)
        .filter(|n| n.fract() == 0.0 && (1.0..=65535.0).contains(n))
        .map_or(DEFAULT_PORT, |n| n as u16)
}

/// `resolveCodevalancheManagedLocalEngineBaseUrl`: the one place the endpoint is composed.
pub fn base_url(env: &Env) -> String {
    format!("http://127.0.0.1:{}", port(env))
}

/// `resolveCodevalancheManagedLocalEnginePaths(...).engineRoot`: the user data
/// root (both spellings, then `%APPDATA%`/`%LOCALAPPDATA%`), `codevalanche-engine`.
/// A runtime with none of them has no engine root (never a guessed home).
pub fn engine_root(env: &Env) -> Option<PathBuf> {
    let root = engine_env(env, "CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .map(PathBuf::from)
        .or_else(|| env.get("APPDATA").filter(|v| !v.is_empty()).map(|v| Path::new(v).join("Codevalanche Desktop")))
        .or_else(|| env.get("LOCALAPPDATA").filter(|v| !v.is_empty()).map(|v| Path::new(v).join("Codevalanche Desktop")))?;
    let root = if root.is_absolute() { root } else { std::env::current_dir().ok()?.join(root) };
    Some(root.join("codevalanche-engine"))
}

fn safe_integer(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
}
fn positive_safe(value: &Value) -> Option<u64> {
    safe_integer(value).filter(|n| *n > 0.0).map(|n| n as u64)
}
/// `CodevalancheManagedEngineLockRecord`: only what a caller compares.
#[derive(Clone, PartialEq)]
pub struct Lock {
    pub pid: f64,
    pub port: f64,
    pub generation: f64,
    pub process_started_at_ms: f64,
    pub token: String,
    pub engine_name: String,
    pub executable: String,
    pub executable_identity: String,
}
/// Never prints the token.
impl std::fmt::Debug for Lock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lock").field("pid", &self.pid).field("port", &self.port).field("generation", &self.generation).finish_non_exhaustive()
    }
}

/// `readCodevalancheManagedLocalEngineLock`: every field present and well
/// typed, or the lock is absent. A half-readable lock grants nothing.
pub fn parse_lock(raw: &str) -> Option<Lock> {
    let record: Value = serde_json::from_str(raw).ok()?;
    if !record.is_object() {
        return None;
    }
    let int = |key: &str| safe_integer(&record[key]);
    let text = |key: &str| record[key].as_str().map(str::to_owned);
    let token = text("token").filter(|t| !t.is_empty())?;
    text("startedAt")?;
    text("script")?;
    Some(Lock {
        pid: int("pid")?,
        port: int("port")?,
        generation: int("generation")?,
        process_started_at_ms: int("processStartedAtMs")?,
        token,
        engine_name: text("engineName")?,
        executable: text("executable")?,
        executable_identity: text("executableIdentity")?,
    })
}
pub fn read_lock(engine_root: &Path) -> Option<Lock> {
    let bytes = std::fs::read(engine_root.join("engine.lock")).ok()?;
    parse_lock(&String::from_utf8(bytes).ok()?)
}
/// `resolveCodevalancheManagedLocalEngineClientToken`, for the engine that has
/// proven its identity (see `proven_token`).
pub fn client_token(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> Option<String> {
    proven_token(transport, base, engine_root)
}

/// `isCodevalancheManagedLocalEngineHealthIdentityMatch` over
/// `readCodevalancheManagedLocalEngineHealthDocument`.
pub fn health_identity_matches(lock: &Lock, health: &Value) -> bool {
    let positive = |key: &str| safe_integer(&health[key]).filter(|n| *n > 0.0);
    let blank = |key: &str| health[key].as_str().is_none_or(|s| trim_ecma(s).is_empty());
    if health["ok"] != true || health["engineName"] != ENGINE_NAME || blank("executable") || blank("executableIdentity") {
        return false;
    }
    let (Some(pid), Some(generation), Some(started)) = (positive("pid"), positive("generation"), positive("processStartedAtMs")) else {
        return false;
    };
    lock.engine_name == ENGINE_NAME
        && lock.pid == pid
        && lock.generation == generation
        && lock.process_started_at_ms == started
        && health["executable"] == lock.executable
        && health["executableIdentity"] == lock.executable_identity
}

fn base_port(base: &str) -> Option<u16> {
    url::Url::parse(base.trim_end_matches('/')).ok().and_then(|url| url.port_or_known_default())
}

/// A fresh challenge: 256 random bits.
fn random_challenge() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The identity proof (`codevalanche_loopback_http::proof`): an unauthenticated
/// health read carrying a fresh random challenge must be refused exactly as
/// before (401 `engine_unauthorized`) AND carry the HMAC only the engine this
/// app started can compute, with the per-launch key the app gave it at spawn.
/// No credential is sent. A port nobody here started an engine on (no key) or
/// whose occupant cannot answer is not the engine, whatever else it says.
pub fn identity_proven(transport: &dyn HttpTransport, base: &str) -> bool {
    let base = base.trim_end_matches('/');
    let Some(key) = base_port(base).and_then(proof::key_for) else { return false };
    let challenge = random_challenge();
    let headers: BTreeMap<String, String> = [(proof::CHALLENGE_HEADER.to_owned(), challenge.clone())].into_iter().collect();
    match get_with_headers(transport, &format!("{base}/api/health"), headers, PROBE_TIMEOUT_MS) {
        Ok((401, Some(body), response)) if body["error"] == "engine_unauthorized" => {
            let presented = response.iter().find(|(name, _)| name.eq_ignore_ascii_case(proof::PROOF_HEADER)).map(|(_, value)| value.as_str());
            proof::answered(&key, &challenge, presented)
        }
        _ => false,
    }
}

/// The lock's token, for the engine on `base` only once it has proven it is the
/// one this app started. Every sender of the engine token goes through here.
pub fn proven_token(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> Option<String> {
    proven_lock(transport, base, engine_root).map(|lock| lock.token)
}

fn proven_lock(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> Option<Lock> {
    let lock = read_lock(engine_root)?;
    if base_port(base).map(f64::from) != Some(lock.port) || !identity_proven(transport, base) {
        return None;
    }
    Some(lock)
}

/// `isCodevalancheManagedLocalEngineEndpointTrusted`: the lock names this
/// port, the occupant proves it holds the key this app gave its engine
/// (before any secret is sent), and the authenticated health document is the
/// lock's own process.
pub fn endpoint_trusted(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> bool {
    let base = base.trim_end_matches('/');
    let Some(lock) = proven_lock(transport, base, engine_root) else { return false };
    match get(transport, &format!("{base}/api/health"), auth(&lock.token), PROBE_TIMEOUT_MS) {
        Ok((status, Some(body))) if (200..300).contains(&status) => health_identity_matches(&lock, &body),
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Runtime status and instance binding.
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StatusRead {
    Answered,
    TimedOut,
    Unavailable,
}
impl StatusRead {
    pub fn text(self) -> &'static str {
        match self {
            Self::Answered => "answered",
            Self::TimedOut => "timed_out",
            Self::Unavailable => "unavailable",
        }
    }
}

/// `CodevalancheDesktopLocalAiRuntimeState`: the fields a run reads.
#[derive(Clone, Debug, PartialEq)]
pub struct RuntimeState {
    pub status: String,
    pub tag: Option<String>,
    pub model_ready: bool,
    pub generation: f64,
    pub model_generation: Option<u64>,
    pub plan_version: Option<String>,
    pub plan_inputs_current: Option<bool>,
    pub context_window_tokens: Option<u64>,
    pub error: Option<(String, String)>,
    pub engine_reachable: bool,
    pub status_read: StatusRead,
    /// Rounds the engine holds now (`activeRounds`): runs on the loaded model.
    /// The engine does not switch models while any is held.
    pub active_rounds: u64,
}
impl RuntimeState {
    /// `CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STOPPED` with the given reachability.
    pub fn stopped(engine_reachable: bool, status_read: StatusRead) -> Self {
        Self {
            status: "installed_stopped".into(),
            tag: None,
            model_ready: false,
            generation: 0.0,
            model_generation: None,
            plan_version: None,
            plan_inputs_current: None,
            context_window_tokens: None,
            error: None,
            engine_reachable,
            status_read,
            active_rounds: 0,
        }
    }
    /// `CODEVALANCHE_DESKTOP_LOCAL_AI_RUNTIME_STATUS_UNKNOWN`.
    pub fn unknown() -> Self {
        Self { status: "unknown".into(), ..Self::stopped(true, StatusRead::TimedOut) }
    }
    /// The vector form the oracle writes (only the fields a run reads).
    pub fn to_json(&self) -> Value {
        // A JavaScript number: integral values print without a fraction.
        let generation = if self.generation.fract() == 0.0 && self.generation.abs() <= 9_007_199_254_740_991.0 {
            json!(self.generation as i64)
        } else {
            json!(self.generation)
        };
        json!({
            "status": self.status, "tag": self.tag, "modelReady": self.model_ready, "generation": generation,
            "modelGeneration": self.model_generation, "planVersion": self.plan_version,
            "planInputsCurrent": self.plan_inputs_current, "contextWindowTokens": self.context_window_tokens,
            "error": self.error.as_ref().map(|(code, message)| json!({"code": code, "message": message})),
            "engineReachable": self.engine_reachable, "statusRead": self.status_read.text(),
        })
    }
}

fn hex64(value: &Value) -> bool {
    value.as_str().is_some_and(|s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// `readLocalExecutionReceipt(...)?.observed.contextPerSlot`: a receipt whose
/// planned, accepted and observed shapes agree, or none.
///
/// Since the engine host runs one fixed llama-server command (4 Nov 2026) its
/// receipt names no separate plan, no version and no observation source: the
/// window it observed (`/props`) is the one it accepted. That receipt is read
/// with the launched command as its plan; a stated plan, version or source
/// must still agree. (Check of 1.1.57, 11 Nov 2026: every local run was refused
/// `local_round_lease_binding_unavailable` because this reader wanted the old
/// fields.)
fn receipt_context(value: &Value) -> Option<u64> {
    let version_ok = value.get("version").is_none_or(|v| *v == 1);
    if !value.is_object() || !version_ok || !hex64(&value["planId"]) || !hex64(&value["artifactSha256"]) || !hex64(&value["runtimeDescriptorSha256"]) {
        return None;
    }
    let shape = |v: &Value| -> Option<(u64, Option<u64>, Option<String>, Option<u64>)> {
        if !v.is_object() {
            return None;
        }
        Some((
            positive_safe(&v["contextPerSlot"])?,
            safe_integer(&v["gpuLayers"]).filter(|n| *n >= 0.0).map(|n| n as u64),
            v["kvCacheType"].as_str().filter(|t| matches!(*t, "f16" | "q8_0" | "q4_0")).map(str::to_owned),
            positive_safe(&v["batchSize"]),
        ))
    };
    let (accepted, observed) = (shape(&value["accepted"])?, shape(&value["observed"])?);
    let planned = if value.get("planned").is_some() { shape(&value["planned"])? } else { accepted.clone() };
    let source_ok = value["observed"].get("source").is_none_or(|s| s == "llama_startup_stderr");
    if !source_ok || observed.0 != accepted.0 || accepted.0 != planned.0 {
        return None;
    }
    if observed.1.is_some() && observed.1 != accepted.1 || observed.2.is_some() && observed.2 != accepted.2 || observed.3.is_some() && observed.3 != accepted.3 {
        return None;
    }
    Some(observed.0)
}

/// `normalizeCodevalancheDesktopLocalAiRuntimeState`.
pub fn normalize(value: Option<&Value>, engine_reachable: bool, status_read: StatusRead) -> RuntimeState {
    let Some(record) = value.filter(|v| v.is_object()) else {
        return RuntimeState::stopped(engine_reachable, status_read);
    };
    let status = match record["status"].as_str() {
        Some(s @ ("starting" | "ready" | "busy" | "stopping" | "error" | "recovery_required")) => s.to_owned(),
        _ => "installed_stopped".to_owned(),
    };
    let model_ready = record["modelReady"] == true;
    let loaded = engine_reachable && model_ready && (status == "ready" || status == "busy");
    let receipt = if loaded { receipt_context(&record["executionReceipt"]) } else { None };
    let has_receipt = !record["executionReceipt"].is_null();
    let error = match (record["error"]["code"].as_str(), record["error"]["message"].as_str()) {
        (Some(code), Some(message)) if record["error"].is_object() => Some((code.to_owned(), message.to_owned())),
        _ => None,
    };
    RuntimeState {
        tag: record["tag"].as_str().map(str::to_owned),
        model_ready: engine_reachable && model_ready,
        context_window_tokens: receipt.or_else(|| (!has_receipt && loaded).then(|| positive_safe(&record["contextWindowTokens"])).flatten()),
        generation: record["generation"].as_f64().unwrap_or(0.0),
        model_generation: loaded.then(|| positive_safe(&record["modelGeneration"])).flatten(),
        plan_inputs_current: loaded.then(|| record["planInputsCurrent"].as_bool()).flatten(),
        plan_version: loaded.then(|| record["planVersion"].as_str().filter(|_| hex64(&record["planVersion"])).map(str::to_owned)).flatten(),
        status,
        error,
        engine_reachable,
        status_read,
        active_rounds: record["activeRounds"].as_u64().unwrap_or(0),
    }
}

/// `readCodevalancheDesktopLocalAiRuntimeState`: no lock is an unreachable
/// engine; a read past its deadline is "timed out", never "stopped".
pub fn read_state(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> RuntimeState {
    let Some(token) = client_token(transport, base, engine_root) else {
        return RuntimeState::stopped(false, StatusRead::Unavailable);
    };
    match get(transport, &format!("{base}/api/runtime/status"), auth(&token), STATUS_TIMEOUT_MS) {
        Ok((status, payload)) if (200..300).contains(&status) => {
            normalize(payload.as_ref().map(|p| &p["runtime"]).filter(|r| !r.is_null()), true, StatusRead::Answered)
        }
        Ok(_) => RuntimeState::stopped(false, StatusRead::Unavailable),
        Err(TransportError::Timeout) => RuntimeState::unknown(),
        Err(_) => RuntimeState::stopped(false, StatusRead::Unavailable),
    }
}

/// `ManagedLocalInstanceBinding`: an observation revalidated under the round lease.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub engine_generation: u64,
    pub model_generation: u64,
    pub plan_version: String,
    pub context_window_tokens: u64,
}
impl Binding {
    /// `JSON.stringify(binding)`: the header and request form, field order fixed.
    pub fn to_json(&self) -> Value {
        json!({"engineGeneration": self.engine_generation, "modelGeneration": self.model_generation,
            "planVersion": self.plan_version, "contextWindowTokens": self.context_window_tokens})
    }
    /// The reply side's `nativeBinding` check.
    pub fn from_reply(value: &Value) -> Option<Self> {
        if !value.is_object() || !hex64(&value["planVersion"]) {
            return None;
        }
        Some(Self {
            engine_generation: positive_safe(&value["engineGeneration"])?,
            model_generation: positive_safe(&value["modelGeneration"])?,
            plan_version: value["planVersion"].as_str()?.to_owned(),
            context_window_tokens: positive_safe(&value["contextWindowTokens"])?,
        })
    }
}

/// `readManagedLocalInstanceBinding`.
pub fn read_binding(runtime: &RuntimeState) -> Option<Binding> {
    if runtime.status_read != StatusRead::Answered || !runtime.model_ready || !runtime.engine_reachable || (runtime.status != "ready" && runtime.status != "busy") {
        return None;
    }
    let generation = Some(runtime.generation).filter(|n| n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0)? as u64;
    Some(Binding {
        engine_generation: generation,
        model_generation: runtime.model_generation?,
        plan_version: runtime.plan_version.clone()?,
        context_window_tokens: runtime.context_window_tokens?,
    })
}

/// `managedLocalInstanceMatches`.
pub fn instance_matches(expected: &Binding, runtime: &RuntimeState, model_tag: &str) -> bool {
    runtime.tag.as_deref() == Some(model_tag) && read_binding(runtime).as_ref() == Some(expected)
}

// ---------------------------------------------------------------------------
// The model-ready wait.
// ---------------------------------------------------------------------------

/// `CodevalancheDesktopLocalAiRuntimeLifecycleResult`, as the wait reads it.
pub struct StartOutcome {
    pub ok: bool,
    pub error: Option<String>,
    pub message: Option<String>,
    pub runtime: RuntimeState,
}

/// The wait's dependencies (`CodevalancheLocalEngineModelReadyWaitDependencies`).
pub trait ReadyDeps {
    fn read(&self) -> RuntimeState;
    fn start(&self, model_id: &str, replan: bool) -> StartOutcome;
    fn sleep(&self, ms: u64);
    fn now_ms(&self) -> u64;
    fn cancelled(&self) -> bool;
}

#[derive(Clone, Debug, PartialEq)]
pub enum Ready {
    Ok { context_window_tokens: Option<u64>, binding: Option<Binding> },
    Failed { code: String, message: String },
}
impl Ready {
    pub fn to_json(&self) -> Value {
        match self {
            Self::Ok { context_window_tokens, binding } => {
                let mut out = json!({"ok": true});
                if let Some(tokens) = context_window_tokens {
                    out["contextWindowTokens"] = json!(tokens);
                }
                if let Some(binding) = binding {
                    out["instanceBinding"] = binding.to_json();
                }
                out
            }
            Self::Failed { code, message } => json!({"ok": false, "code": code, "message": message}),
        }
    }
}

fn is_ready(runtime: &RuntimeState, tag: &str) -> bool {
    runtime.tag.as_deref() == Some(tag) && runtime.status == "ready" && runtime.model_ready
}
fn ready_outcome(runtime: &RuntimeState) -> Ready {
    Ready::Ok { context_window_tokens: runtime.context_window_tokens, binding: read_binding(runtime) }
}

pub struct ReadyInput<'a> {
    pub model_id: &'a str,
    pub model_tag: &'a str,
    pub model_label: &'a str,
    pub replan_if_stale: bool,
    pub timeout_ms: u64,
    pub poll_ms: u64,
}

/// `waitForCodevalancheLocalEngineModelReady` (one requester): read, retry a
/// timed-out read twice, start (replanning a stale held model at a new run),
/// then poll until ready, failed, gone or out of time.
/// Consecutive "stopped" reads after a start that mean the load was refused.
pub const LOAD_STOPPED_READS: u32 = 3;
pub fn load_stopped_message(label: &str) -> String {
    format!("{label} could not be loaded: the local engine stopped while preparing it. Close other apps that use the graphics card, or check in Settings that the model download is complete, then try again.")
}

/// Another model is loaded and a turn holds it: this run waits for it.
pub fn other_model_answering(runtime: &RuntimeState, tag: &str) -> bool {
    runtime.status_read == StatusRead::Answered
        && runtime.active_rounds > 0
        && runtime.tag.as_deref().is_some_and(|loaded| loaded != tag)
        && matches!(runtime.status.as_str(), "starting" | "ready" | "busy")
}

pub fn wait_model_ready(input: &ReadyInput<'_>, deps: &dyn ReadyDeps) -> Ready {
    let label = input.model_label;
    let aborted = || Ready::Failed {
        code: "local_engine_model_wait_aborted".into(),
        message: format!("The run was cancelled while {label} was loading."),
    };
    let timed_out = || Ready::Failed {
        code: "local_engine_model_load_timeout".into(),
        message: format!("{label} did not finish loading within {}s.", (input.timeout_ms as f64 / 1000.0).round() as u64),
    };
    if deps.cancelled() {
        return aborted();
    }
    let opened = deps.now_ms();
    let deadline = opened + input.timeout_ms;
    let tag = input.model_tag;
    let mut runtime = deps.read();
    if deps.cancelled() {
        return aborted();
    }
    if deps.now_ms() >= deadline {
        return timed_out();
    }
    let mut attempt = 0;
    while attempt < 2 && runtime.status_read == StatusRead::TimedOut {
        deps.sleep(input.poll_ms);
        if deps.cancelled() {
            return aborted();
        }
        runtime = deps.read();
        if deps.now_ms() >= deadline {
            return timed_out();
        }
        attempt += 1;
    }
    let replan_stale = input.replan_if_stale && is_ready(&runtime, tag) && runtime.plan_inputs_current == Some(false);
    if is_ready(&runtime, tag) && !replan_stale {
        return ready_outcome(&runtime);
    }
    if runtime.status_read == StatusRead::Unavailable {
        return Ready::Failed {
            code: "local_engine_unavailable".into(),
            message: format!("Codevalanche Local AI Engine is not running, so {label} could not be loaded."),
        };
    }
    // Check of 1.1.58: a turn on another model still answering cannot be
    // switched out, and the run said "did not finish loading within 180s". The
    // run now waits its turn (never interrupting the other one) and loads its
    // model once the engine is free; the loading clock starts then.
    let mut deadline = deadline;
    let mut asked_start = false;
    let mut stopped_reads = 0;
    while other_model_answering(&runtime, tag) {
        deps.sleep(input.poll_ms);
        if deps.cancelled() {
            return aborted();
        }
        runtime = deps.read();
        deadline = deps.now_ms() + input.timeout_ms;
    }
    if runtime.status_read == StatusRead::Answered
        && (replan_stale || runtime.tag.as_deref() != Some(tag) || (runtime.status != "starting" && runtime.status != "ready"))
    {
        let started = deps.start(input.model_id, replan_stale);
        asked_start = true;
        runtime = started.runtime;
        if deps.cancelled() {
            return aborted();
        }
        if deps.now_ms() >= deadline {
            return timed_out();
        }
        if !started.ok && !is_ready(&runtime, tag) && runtime.status != "starting" {
            return Ready::Failed {
                code: started.error.unwrap_or_else(|| "local_engine_model_start_failed".into()),
                message: started.message.unwrap_or_default(),
            };
        }
    }
    loop {
        if deps.now_ms() >= deadline {
            return timed_out();
        }
        if is_ready(&runtime, tag) {
            return ready_outcome(&runtime);
        }
        if runtime.status == "error" {
            return match &runtime.error {
                Some((code, message)) => Ready::Failed { code: code.clone(), message: message.clone() },
                None => Ready::Failed { code: "local_engine_model_load_failed".into(), message: format!("{label} failed to load.") },
            };
        }
        if runtime.status_read == StatusRead::Unavailable {
            return Ready::Failed {
                code: "local_engine_unavailable".into(),
                message: format!("Codevalanche Local AI Engine stopped answering while {label} was loading."),
            };
        }
        // Check of 1.1.58: after a start, an engine that answers "stopped"
        // (its preparation refused the model) is not loading anything: say so
        // after a few reads instead of waiting out the three minutes.
        stopped_reads = if asked_start && runtime.status_read == StatusRead::Answered && runtime.status == "installed_stopped" { stopped_reads + 1 } else { 0 };
        if stopped_reads >= LOAD_STOPPED_READS {
            return Ready::Failed { code: "local_engine_model_load_failed".into(), message: load_stopped_message(label) };
        }
        deps.sleep(input.poll_ms);
        if deps.cancelled() {
            return aborted();
        }
        runtime = deps.read();
    }
}

/// `sendCodevalancheDesktopLocalAiRuntimeAction`: one authenticated runtime
/// action (`/api/runtime/<action>`, or `/shutdown`), its status, code,
/// sentence and runtime snapshot; nothing answering is `503 unreachable`.
pub fn send_action(transport: &dyn HttpTransport, base: &str, engine_root: &Path, action: &str, body: &Value) -> lifecycle::ActionOutcome {
    let Some(token) = client_token(transport, base, engine_root) else {
        return lifecycle::unreachable_outcome("Codevalanche Local AI Engine is not running.");
    };
    let route = if action == "shutdown" { "/shutdown".to_owned() } else { format!("/api/runtime/{action}") };
    match post(transport, &format!("{base}{route}"), auth(&token), body, ACTION_TIMEOUT_MS) {
        Ok((status, payload, _)) => {
            let payload = payload.unwrap_or(Value::Null);
            lifecycle::ActionOutcome {
                ok: (200..300).contains(&status),
                status,
                code: payload["code"].as_str().map(str::to_owned),
                message: payload["error"].as_str().map(str::to_owned),
                runtime: normalize(Some(&payload["runtime"]).filter(|r| !r.is_null()), true, StatusRead::Answered),
            }
        }
        // OUR clock ran out on a Start: the engine proved its identity, was
        // reached and is still loading. Not a failure and not an unreachable
        // engine (which would send a healthy process to crash recovery); the
        // status door says the rest. Only a Start can be pending.
        Err(TransportError::Timeout) if action == "start" => lifecycle::start_pending_outcome(),
        Err(_) => lifecycle::unreachable_outcome("The Codevalanche local engine is not reachable."),
    }
}
/// The start request's body: the model tag, and `replan` only when set.
pub fn start_body(tag: &str, replan: bool) -> Value {
    let mut body = json!({"model": tag});
    if replan {
        body["replan"] = json!(true);
    }
    body
}

/// The engine as a run's wait sees it: the live engine, a monotonic clock,
/// real sleeps, the run's cancellation, and the Start with its checks.
pub struct LiveReady<'a> {
    pub transport: &'a dyn HttpTransport,
    pub base: &'a str,
    pub engine_root: &'a Path,
    pub lifecycle: &'a dyn lifecycle::LifecycleDeps,
    pub started: Instant,
    pub cancelled: &'a dyn Fn() -> bool,
}
impl ReadyDeps for LiveReady<'_> {
    fn read(&self) -> RuntimeState {
        read_state(self.transport, self.base, self.engine_root)
    }
    fn start(&self, model_id: &str, replan: bool) -> StartOutcome {
        lifecycle::start_model(model_id, replan, self.lifecycle).into_start_outcome()
    }
    fn sleep(&self, ms: u64) {
        let until = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < until && !(self.cancelled)() {
            std::thread::sleep(Duration::from_millis(50).min(until.saturating_duration_since(Instant::now())));
        }
    }
    fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
    fn cancelled(&self) -> bool {
        (self.cancelled)()
    }
}


mod round;
pub mod acquire;
pub mod turns;
pub mod control;
pub mod lifecycle;
pub mod one_engine;
pub mod projects;
pub use round::{is_uuid, new_acquisition_id, opaque_id, retain, AcquireRequest, Claim, HttpRoundTransport, Release, RoundLease, RoundTransport};

// ---------------------------------------------------------------------------
// The death watch.
// ---------------------------------------------------------------------------

/// `buildCodevalancheLocalEngineDeathMessage`.
pub fn death_message(harness_label: &str, attempt: Option<u64>, reason: &str) -> String {
    let attempt = attempt.filter(|n| *n > 0).map(|n| format!(" on retry attempt {n}")).unwrap_or_default();
    format!(
        "The Codevalanche Local AI Engine stopped answering while this run was executing, so {harness_label} could not continue. \
The engine was confirmed gone{attempt}, so the run was ended instead of waiting out the harness's retries. Harness reason: {reason}"
    )
}

/// The first verdict that ends a managed-engine run: `(code, message)`.
pub type Ended = Arc<Mutex<Option<(String, String)>>>;

/// `createCodevalancheLocalEngineDeathWatch`: one probe in flight at a time, at
/// most one verdict; a probe that cannot answer (`None`) is not a verdict, and
/// a run already ended by another verdict keeps that one.
pub struct DeathWatch {
    harness_label: &'static str,
    probe: Arc<dyn Fn() -> Option<bool> + Send + Sync>,
    in_flight: AtomicBool,
    delivered: AtomicBool,
    ended: Ended,
}
impl DeathWatch {
    pub fn new(harness_label: &'static str, probe: Arc<dyn Fn() -> Option<bool> + Send + Sync>, ended: Ended) -> Arc<Self> {
        Arc::new(Self { harness_label, probe, in_flight: AtomicBool::new(false), delivered: AtomicBool::new(false), ended })
    }
    /// A transport retry the harness could not describe: ask the engine.
    pub fn observe_retry(self: &Arc<Self>, attempt: Option<u64>, reason: String) {
        if self.settled() || self.in_flight.swap(true, Ordering::AcqRel) {
            return;
        }
        let watch = self.clone();
        std::thread::spawn(move || {
            if (watch.probe)() == Some(false) && !watch.delivered.swap(true, Ordering::AcqRel) {
                let mut ended = watch.ended.lock().unwrap_or_else(|e| e.into_inner());
                if ended.is_none() {
                    *ended = Some(("local_engine_unavailable".into(), death_message(watch.harness_label, attempt, &reason)));
                }
            }
            watch.in_flight.store(false, Ordering::Release);
        });
    }
    pub fn settled(&self) -> bool {
        self.delivered.load(Ordering::Acquire)
    }
    /// Waits for a probe in flight (tests and the terminal path).
    pub fn idle(&self, budget: Duration) {
        let until = Instant::now() + budget;
        while self.in_flight.load(Ordering::Acquire) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// F-7 (Claude Code on the local route): the first permanent transport frame
/// ends the run, worded as Node words it.
pub fn non_retryable_refusal(code: Option<&str>, reason: &str) -> (String, String) {
    if code == Some("slot_queue_full") {
        return (
            "slot_queue_full".into(),
            "The local model is already serving another request. Wait for it to finish, then retry. (slot_queue_full)".into(),
        );
    }
    (
        "claude_cli_local_engine_refused".into(),
        format!("The Codevalanche Local AI Engine refused this run and retrying cannot change that: {reason}"),
    )
}

/// What a managed-engine run holds for its whole life: the round, the binding
/// it was admitted under, and the verdict slot its watchers write.
pub struct EngineHold {
    pub lease: Option<RoundLease>,
    pub binding: Binding,
    pub tag: String,
    pub base: String,
    pub engine_root: PathBuf,
    pub token: String,
    pub transport: Arc<dyn HttpTransport>,
    pub watch: Arc<DeathWatch>,
    pub ended: Ended,
    /// Codex's `localPreparation.assertCurrent()` before the spawn (L2); the
    /// Claude Code route does not revalidate the instance in Node.
    pub revalidate_before_spawn: bool,
    pub claude: bool,
    refused: AtomicBool,
    /// L5f, Codex only: this operation's native thread config (the round's
    /// headers) and the secrets it carries.
    pub codex_round: Option<crate::ports::CodexRound>,
    pub(super) write_home: Option<super::codex_managed::GeneratedWriteHome>,
    /// L5h: the window this run was admitted under.
    pub context: Option<crate::ports::LocalEngineContext>,
    /// L5h (`lastLocalTransportFailure`): the transport failure the harness
    /// reported last, which a terminal failure is classified from.
    pub(super) last_failure: Mutex<Option<super::codex_budget::TransportFailure>>,
    /// L5h: the opaque id the engine journals this run under (the progress poll's key).
    pub round_id: Option<String>,
    /// L5h: the raw run id the run trace is keyed by.
    pub trace_run_id: Option<String>,
    /// Check of 1.1.58: this turn's place on the engine, given up with the round.
    pub turn: Option<turns::TurnTicket>,
}
/// Never prints a token.
impl std::fmt::Debug for EngineHold {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EngineHold").field("tag", &self.tag).field("binding", &self.binding).field("base", &self.base).finish_non_exhaustive()
    }
}
impl EngineHold {
    #[allow(clippy::too_many_arguments)]
    pub fn new(lease: Option<RoundLease>, binding: Binding, tag: String, grant: Grant, transport: Arc<dyn HttpTransport>, claude: bool, revalidate_before_spawn: bool) -> Self {
        let ended: Ended = Arc::new(Mutex::new(None));
        let probe_transport = transport.clone();
        let (base, root) = (grant.base.clone(), grant.engine_root.clone());
        let probe: Arc<dyn Fn() -> Option<bool> + Send + Sync> = Arc::new(move || Some(endpoint_trusted(probe_transport.as_ref(), &base, &root)));
        Self {
            lease,
            binding,
            tag,
            watch: DeathWatch::new(harness_label(claude), probe, ended.clone()),
            ended,
            base: grant.base,
            engine_root: grant.engine_root,
            token: grant.token,
            transport,
            revalidate_before_spawn,
            claude,
            refused: AtomicBool::new(false),
            codex_round: None,
            write_home: None,
            context: None,
            last_failure: Mutex::new(None),
            round_id: None,
            trace_run_id: None,
            turn: None,
        }
    }
    /// A harness transport frame (`onNonRetryableTransportError`, `onTransportRetryFrame`).
    /// A Codex `error` notification arrives as `{"codexError": params}` and is
    /// read as `codexCliTransportErrorFrame.ts` reads it on the managed route:
    /// the slot refusal is the run's verdict, and only a frame that is not the
    /// engine's own typed verdict (or that will be retried) asks the engine.
    pub fn observe(&self, frame: &Value) {
        if let Some(params) = frame.get("codexError") {
            let secrets = self.secrets();
            let redact = |text: &str| {
                use codevalanche_agent_process::redaction::{diagnostic, owner};
                owner(&owner(&diagnostic(text), &[]), &secrets)
            };
            let read = super::codex_frame::read(params, super::codex_frame::CredentialRoute::LocalEngine, "OpenAI", &redact);
            *self.last_failure.lock().unwrap_or_else(|e| e.into_inner()) = Some(super::codex_budget::TransportFailure {
                status: read.observed_status,
                code: read.observed_code.clone(),
                reason: read.redacted_message.clone(),
            });
            if read.local_slot_queue_full && !self.refused.swap(true, Ordering::AcqRel) {
                let mut ended = self.ended.lock().unwrap_or_else(|e| e.into_inner());
                ended.get_or_insert_with(|| non_retryable_refusal(Some("slot_queue_full"), ""));
            }
            if read.probe_local_engine {
                self.watch.observe_retry(None, read.redacted_message);
            }
            return;
        }
        let reason = frame["reason"].as_str().unwrap_or("").to_owned();
        if self.claude && frame["permanent"] == true && !self.refused.swap(true, Ordering::AcqRel) {
            let mut ended = self.ended.lock().unwrap_or_else(|e| e.into_inner());
            if ended.is_none() {
                *ended = Some(non_retryable_refusal(frame["code"].as_str(), &reason));
            }
        }
        self.watch.observe_retry(frame["attempt"].as_u64(), reason);
    }
    /// `settleWithin(deathWatch.idle(), CODEX_LOCAL_DEATH_PROBE_SETTLE_MS)`: a
    /// terminal failure waits a bounded moment for a probe still in flight,
    /// so a crashed engine reads as the crash.
    pub fn settle(&self) {
        self.watch.idle(Duration::from_millis(CODEX_DEATH_PROBE_SETTLE_MS));
    }
    pub fn verdict(&self) -> Option<(String, String)> {
        self.ended.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    /// Zero-I/O in-memory revocation check while a retained CLI is silent.
    pub fn idle_revocation(&self) -> crate::error::AgentResult<()> {
        match self.verdict() {
            Some((code, message)) => Err(crate::error::AgentError::new(409, &code, &message)),
            None => Ok(()),
        }
    }
    /// The engine died, or refused for good, while the run was executing.
    pub fn assert_alive(&self) -> crate::error::AgentResult<()> {
        if let Some(home) = &self.write_home {
            home.assert_current().map_err(|code| crate::error::AgentError::new(409, code, code))?;
        }
        self.idle_revocation()
    }
    /// `localPreparation.assertCurrent()`: the engine still holds this exact
    /// instance of this model (`local_engine_instance_changed`).
    pub fn assert_instance(&self) -> Result<(), &'static str> {
        if !self.revalidate_before_spawn {
            return Ok(());
        }
        let current = read_state(self.transport.as_ref(), &self.base, &self.engine_root);
        if instance_matches(&self.binding, &current, &self.tag) { Ok(()) } else { Err("local_engine_instance_changed") }
    }
    /// The engine grant and the lease token: redacted from everything the run publishes.
    pub fn secrets(&self) -> Vec<String> {
        let mut out = vec![self.token.clone()];
        out.extend(self.lease.as_ref().and_then(|l| l.token()).map(str::to_owned));
        out
    }
    /// The Codex round's thread config, for the plan's `thread/start`.
    pub fn codex_round(&self) -> Option<crate::ports::CodexRound> {
        self.codex_round.clone()
    }
    /// Gives the held round back to the engine now (once; the lease's drop
    /// then releases nothing again).
    pub fn release_round(&self) {
        if let Some(lease) = &self.lease {
            lease.release();
        }
        if let Some(turn) = &self.turn {
            turn.leave();
        }
    }
}

// ---------------------------------------------------------------------------
// Admission.
// ---------------------------------------------------------------------------

/// `normalizeCodevalancheServedLocalHarnessModelTag` (Claude Code also serves
/// `grok-build:`) and `normalizeCodevalancheServedLocalCodexModelTag`.
pub fn served_model_tag(selected: &str, claude: bool) -> Option<String> {
    let trimmed = trim_ecma(selected);
    let prefixes: &[&str] = if claude { &["creator-local:", "grok-build:"] } else { &["creator-local:"] };
    prefixes.iter().find_map(|prefix| trimmed.strip_prefix(prefix)).map(trim_ecma).filter(|tag| !tag.is_empty()).map(str::to_owned)
}

/// The harness label Node words the engine refusals with.
pub fn harness_label(claude: bool) -> &'static str {
    if claude { "Claude Code" } else { "Codex" }
}

/// `local_harness_engine_only`, worded per harness.
pub fn engine_only_message(claude: bool) -> &'static str {
    if claude {
        "Claude Code over the loopback facade executes only Codevalanche-served local models (creator-local / grok-build ids), byte-for-byte."
    } else {
        "Codex over the loopback facade executes only Codevalanche-served local models (creator-local ids), byte-for-byte."
    }
}

/// `mintLocalEngineGrantForRun` / `resolveLocalEngineLaunch`'s refusal.
pub fn unavailable_message(claude: bool) -> String {
    format!("Codevalanche Local AI Engine is not running, so {} cannot execute this local model.", harness_label(claude))
}

/// Starting the engine for a run. Its failure is ignored: the lock read after
/// it is the authoritative start verdict (`ensureLocalEngineStartedForRun`).
pub trait EngineStarter: Send + Sync {
    fn ensure_started(&self, base: &str, engine_root: &Path);
    /// `recoverCodevalancheManagedLocalEngineAfterCrash`. A runtime that only
    /// adopts has no process to replace: nothing answers, nothing is reclaimed.
    fn recover_after_crash(&self) -> control::Recovery {
        control::Recovery {
            recovered: false,
            reclamation: control::Reclamation { ownership: control::Ownership::Absent, reclaimed: false, spawnable: false, removal_error: None, next_generation: None },
            message: "The Codevalanche local engine is not reachable.".into(),
            error: Some("codevalanche_local_engine_unreachable"),
            status: 503,
        }
    }
    /// `restartCodevalancheManagedLocalEngineForInferenceRuntime`.
    fn restart_for_inference_runtime(&self) -> Result<(), String> {
        Err("The Codevalanche local engine is not reachable.".into())
    }
}
/// The starter of a runtime that only adopts an engine already running (the
/// control plane is started by its own owner): nothing to do.
pub struct AdoptOnly;
impl EngineStarter for AdoptOnly {
    fn ensure_started(&self, _: &str, _: &Path) {}
}

/// The per-run grant: the endpoint and the current token, or Node's refusal.
pub struct Grant {
    pub base: String,
    pub engine_root: PathBuf,
    pub token: String,
}
pub fn grant(env: &Env, starter: &dyn EngineStarter, transport: &dyn HttpTransport, claude: bool) -> Result<Grant, (String, String)> {
    let base = base_url(env);
    let refuse = || ("local_engine_unavailable".to_owned(), unavailable_message(claude));
    let engine_root = engine_root(env).ok_or_else(refuse)?;
    starter.ensure_started(&base, &engine_root);
    let token = client_token(transport, &base, &engine_root).ok_or_else(refuse)?;
    Ok(Grant { base, engine_root, token })
}

#[cfg(test)]
mod contract_tests;

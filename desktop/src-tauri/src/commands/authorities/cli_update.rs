//! Production authority for the `cliUpdates` group.
//!
//! Ports `installCodevalancheDesktopCliUpdateIpc` and
//! `runCodevalancheDesktopCliUpdateHost` from the Electron `cli-update.cjs`
//! (deleted with the shell).
//! Four methods: read progress state, subscribe, install and update. There is
//! no revert (owner, 11 Oct 2026: no revert anywhere), and nothing is installed
//! through npm: Claude Code updates through its own native installer, Codex
//! through Codevalanche's release, and Gemini CLI and Kimi are the person's own.
//!
//! ## What makes this surface safe is the RECHECK, not the run
//!
//! Anyone can spawn an updater and report success when it exits zero. This one
//! re-resolves the route afterwards and refuses unless:
//!
//! * the route is still the SAME route — same kind, same `routeId`, same
//!   selected executable path (a route that moved mid-update means the thing
//!   that got updated is not the thing that will run); and
//! * the version observed ON DISK is at least what the host claimed AND at least
//!   the latest version that motivated the update.
//!
//! Without those two guards "updated" means "a process exited zero", which is
//! how a CLI silently stays on the old version while the UI says otherwise.
//!
//! ## The environment is chosen by operation
//!
//! A native self-update needs the user's `PATH`, home and config directories.
//! The Codex release download is given NEITHER: it writes only the program the
//! request names.
//!
//! ## One operation per CLI, and a second caller joins rather than starting one
//!
//! A concurrent `update` for the same CLI returns the outcome of the operation
//! already running. Two updaters rewriting one executable is not a race worth
//! having.

mod admission;
mod snapshot;
#[cfg(test)]
mod test_support;
mod transport;

use admission::CliUpdateLease;
pub use admission::{
    configured_authority, sidecar_cli_lease_acquirer, sidecar_cli_lease_releaser,
    CliLeaseAcquire, CliLeaseRelease, ACTIVE_CLI_ROUTE,
};
pub use snapshot::{normalize_route_snapshot, RouteSnapshot};
pub use transport::{build_host_env, run_update_host, HostOutcome, HostRequest};

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

pub const PATHS: &[&str] = &[
    "cliUpdates.getState",
    "cliUpdates.install",
    "cliUpdates.onProgress",
    "cliUpdates.update",
];

pub use crate::commands::cli_update::wire::{PROGRESS_SCHEMA, ROUTE_SCHEMA};
include!("cli_update_wire_constants.generated.rs");

const CLI_IDS: &[&str] = &["claude", "gemini", "kimi", "codex"];
// Only Claude Code has an official native installer to run; Gemini CLI and Kimi are the user's own.
const INSTALLABLE_CLI_IDS: &[&str] = &["claude"];
const RUNNABLE_ROUTE_KINDS: &[&str] = &[
    "claude_native_self_update",
    "codevalanche_release",
    "codex_release_update",
];
const PHASES: &[&str] = &["validating", "updating", "rechecking", "complete", "failed"];

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MAX_STDOUT_BYTES: usize = 64 * 1024;
const MAX_ERROR_LEN: usize = 160;
/// The host cuts a failed step's stderr to this many characters; this side
/// cuts it again rather than trust that.
const MAX_DIAGNOSTIC_TAIL_CHARS: usize = 1000;

const NOT_RUNNABLE: &str = "cli_update_not_runnable";
const FAILED: &str = "cli_update_failed";
const RECHECK_ROUTE_CHANGED: &str = "cli_update_recheck_route_changed";
const RECHECK_VERSION_STALE: &str = "cli_update_recheck_version_stale";
const HOST_RESPONSE_INVALID: &str = "cli_update_host_response_invalid";
const HOST_UNAVAILABLE: &str = "cli_update_host_unavailable";
const HOST_SPAWN_FAILED: &str = "cli_update_host_spawn_failed";
const HOST_WRITE_FAILED: &str = "cli_update_host_write_failed";
const HOST_TIMEOUT: &str = "cli_update_host_timeout";
const REQUEST_INVALID: &str = "cli_update_request_invalid";
const APPLICATION_UPDATE_FAILED: &str = "codevalanche_update_failed";
const CLI_IN_USE: &str = "cli_update_cli_in_use";
const CLI_STATE_UNAVAILABLE: &str = "cli_update_cli_state_unavailable";
const CLI_BUSY: &str = "cli_update_busy";

/// Shared by both operations.
const SHARED_ENV: &[&str] = &[
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
];
/// A native self-update also needs to find and rewrite the user's own install.
/// The Codex release download gets none of these on purpose.
const NATIVE_ONLY_ENV: &[&str] = &[
    "PATH",
    "Path",
    "USERPROFILE",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "CLAUDE_CONFIG_DIR",
];

/// What Anthropic's installer needs on Windows beyond a native self-update.
const INSTALLER_ENV: &[&str] = &["PROCESSOR_ARCHITECTURE", "PSModulePath", "ProgramData"];

pub fn executable_name() -> &'static str {
    if cfg!(windows) {
        "codevalanche-cli-update-host.exe"
    } else {
        "codevalanche-cli-update-host"
    }
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

/// `isVersionToken`: at least two dotted numeric parts, optional prerelease and
/// build metadata.
pub use crate::commands::cli_update::wire::is_version_token;

/// `compareVersions`. `None` means "not comparable", which is treated as a
/// refusal everywhere it is used — an unparseable version must never satisfy a
/// "the update took effect" check by accident.
pub fn compare_versions(left: &str, right: &str) -> Option<Ordering> {
    let parse = |value: &str| -> Option<(Vec<u64>, Option<String>)> {
        if !is_version_token(value) {
            return None;
        }
        let without_build = value.split('+').next()?;
        let (core, prerelease) = match without_build.split_once('-') {
            None => (without_build, None),
            Some((core, prerelease)) => (core, Some(prerelease.to_owned())),
        };
        let numeric = core
            .split('.')
            .map(|part| part.parse::<u64>().ok())
            .collect::<Option<Vec<u64>>>()?;
        Some((numeric, prerelease))
    };
    let (left_numeric, left_pre) = parse(left)?;
    let (right_numeric, right_pre) = parse(right)?;
    for index in 0..left_numeric.len().max(right_numeric.len()) {
        let order = left_numeric
            .get(index)
            .copied()
            .unwrap_or(0)
            .cmp(&right_numeric.get(index).copied().unwrap_or(0));
        if order != Ordering::Equal {
            return Some(order);
        }
    }
    Some(match (&left_pre, &right_pre) {
        (left, right) if left == right => Ordering::Equal,
        // A release outranks any prerelease of the same numbers.
        (None, _) => Ordering::Greater,
        (_, None) => Ordering::Less,
        (Some(left), Some(right)) => left.cmp(right),
    })
}

/// `safeError`: a code, or the fallback. Never free text from a subprocess.
fn safe_error(value: Option<&str>, fallback: &str) -> String {
    match value {
        Some(code)
            if !code.is_empty()
                && code.len() <= MAX_ERROR_LEN
                && code.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric()
                        || byte == b'_'
                        || byte == b'.'
                        || byte == b':'
                        || byte == b'-'
                }) =>
        {
            code.to_owned()
        }
        _ => fallback.to_owned(),
    }
}

/// The host's diagnostic for a failed step, re-bounded before it reaches
/// `main.log`: only a known step name, an exit code that fits an `i32`, and a
/// stderr tail with control characters dropped and the host's own bound
/// applied again. Anything else in the object is ignored. It never reaches the
/// renderer: the progress frame keeps carrying the code alone.
pub fn bounded_host_diagnostic(response: &Value) -> Option<Value> {
    let diagnostic = response.get("diagnostic")?.as_object()?;
    let step = diagnostic
        .get("step")
        .and_then(Value::as_str)
        .filter(|step| *step == "update")?;
    let exit_code = diagnostic
        .get("exitCode")
        .and_then(Value::as_i64)
        .filter(|code| i32::try_from(*code).is_ok());
    let mut tail: String = diagnostic
        .get("stderrTail")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .chars()
        .filter(|character| *character == '\n' || !character.is_control())
        .collect();
    let count = tail.chars().count();
    if count > MAX_DIAGNOSTIC_TAIL_CHARS {
        tail = tail
            .chars()
            .skip(count - MAX_DIAGNOSTIC_TAIL_CHARS)
            .collect();
    }
    Some(json!({ "step": step, "exitCode": exit_code, "stderrTail": tail }))
}

fn path_identity(value: &str) -> String {
    let text = value.replace('/', "\\");
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn same_selected_path(left: &str, right: &str) -> bool {
    path_identity(left) == path_identity(right)
}

// ---------------------------------------------------------------------------
// The route snapshot
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The update host client
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The seams
// ---------------------------------------------------------------------------

/// Resolves the current route for a CLI. Read-only.
pub type RouteResolver = Arc<dyn Fn(&str) -> Option<Value> + Send + Sync>;
/// Runs one host invocation. Injected exactly as `input.runner` is.
pub type UpdateRunner = Arc<dyn Fn(&HostRequest) -> HostOutcome + Send + Sync>;
/// Stages a Codevalanche application update, for the `codex` release route.
pub type ApplicationUpdater = Arc<dyn Fn() -> Value + Send + Sync>;
/// Publishes a progress frame to the webview.
pub type ProgressSink = Arc<dyn Fn(Value) + Send + Sync>;
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;
pub fn unavailable_route_resolver() -> RouteResolver {
    Arc::new(|_cli_id| None)
}

/// `CODEVALANCHE_DESKTOP_RUNTIME_INVENTORY_PATH`.
pub const INVENTORY_ROUTE: &str = "/api/codevalanche-desktop/providers/inventory?fresh=1";

/// Reads the sidecar's provider inventory through the shell's own proxy.
///
/// **No credentials are sent.** `/api/codevalanche-desktop` is a protected
/// prefix, so the proxy authors `x-codevalanche-desktop-launch-token` and the
/// session cookie itself — and strips any `x-codevalanche-*` header a caller
/// supplies. A client that sent its own token would be building the second door
/// the proxy exists to prevent, and the proxy would drop it anyway.
///
/// Any failure is `None`, which the caller turns into `cli_update_not_runnable`:
/// an inventory that cannot be read is not evidence that an update is safe.
pub fn sidecar_route_resolver(proxy_origin: String, timeout: Duration) -> RouteResolver {
    Arc::new(move |cli_id: &str| {
        let response =
            super::sidecar_http::request_json(&proxy_origin, INVENTORY_ROUTE, None, Some(timeout))
                .ok()?;
        let body = response.body?;
        if body.get("ok") != Some(&json!(true)) {
            return None;
        }
        let provider = body
            .get("inventory")?
            .get("providers")?
            .as_array()?
            .iter()
            .find(|candidate| {
                candidate
                    .get("cli")
                    .and_then(|cli| cli.get("cliId"))
                    .and_then(Value::as_str)
                    == Some(cli_id)
            })?;
        let cli = provider.get("cli")?;
        // Composed into the shape `normalize_route_snapshot` validates. The
        // inventory's own field names are not the contract's, so the mapping is
        // explicit rather than a passthrough.
        Some(json!({
            "cliId": cli_id,
            "route": cli.get("updateRoute").cloned().unwrap_or(Value::Null),
            "availability": cli.get("update").cloned().unwrap_or(Value::Null),
            "qualifiedTarget": cli.get("qualifiedTarget").cloned().unwrap_or(Value::Null),
        }))
    })
}

/// The default runner refuses. Nothing self-updates until the shell wires a
/// host path — a runner that silently did nothing and reported success would be
/// the worst possible default here.
pub fn unavailable_update_runner() -> UpdateRunner {
    Arc::new(|_request| HostOutcome::Refused(HOST_UNAVAILABLE.to_owned()))
}

/// Builds a runner over the real host binary.
pub fn host_update_runner(host_path: Option<PathBuf>, timeout: Duration) -> UpdateRunner {
    Arc::new(move |request: &HostRequest| run_update_host(host_path.as_deref(), request, timeout))
}

pub fn unavailable_application_updater() -> ApplicationUpdater {
    Arc::new(|| json!({ "ok": false, "error": APPLICATION_UPDATE_FAILED }))
}

pub fn null_progress_sink() -> ProgressSink {
    Arc::new(|_frame| {})
}

pub fn system_clock() -> Clock {
    Arc::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or_default()
    })
}

pub struct CliUpdateConfig {
    /// Where Claude Code's official native installer puts it (`~/.local/bin/claude.exe`).
    pub claude_native_install_path: Option<PathBuf>,
    pub resolve_route: RouteResolver,
    pub runner: UpdateRunner,
    pub application_updater: ApplicationUpdater,
    pub progress_sink: ProgressSink,
    pub now_ms: Clock,
    /// Shell-owned identity; neither comes from a renderer/sidecar request.
    pub user_data_path: Option<PathBuf>,
    pub app_version: String,
    pub acquire_cli_lease: CliLeaseAcquire,
    pub release_cli_lease: CliLeaseRelease,
}

impl Default for CliUpdateConfig {
    /// Everything unavailable: reads answer `null`, updates refuse. The honest
    /// state before the shell wires the route resolver and the host.
    fn default() -> Self {
        Self {
            claude_native_install_path: None,
            resolve_route: unavailable_route_resolver(),
            runner: unavailable_update_runner(),
            application_updater: unavailable_application_updater(),
            progress_sink: null_progress_sink(),
            now_ms: system_clock(),
            user_data_path: None,
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
            acquire_cli_lease: Arc::new(|_| Err(CLI_STATE_UNAVAILABLE.to_owned())),
            release_cli_lease: Arc::new(|_, _| false),
        }
    }
}

// ---------------------------------------------------------------------------
// The authority
// ---------------------------------------------------------------------------

/// One operation other callers can join instead of starting a second.
struct InFlight {
    operation: &'static str,
    outcome: Mutex<Option<Value>>,
    settled: Condvar,
}

/// Publishes the operation's result exactly once, even on unwind.
///
/// Without this, a panic mid-update would leave every joined caller waiting on a
/// condvar that is never signalled — a hang, which is worse than a failure.
struct InFlightGuard {
    entry: Arc<InFlight>,
    cli_id: String,
    registry: Arc<Mutex<BTreeMap<String, Arc<InFlight>>>>,
}

impl InFlightGuard {
    fn settle(&self, outcome: Value) {
        let mut slot = self
            .entry
            .outcome
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if slot.is_none() {
            *slot = Some(outcome);
        }
        self.entry.settled.notify_all();
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.settle(json!({ "ok": false, "error": FAILED }));
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if registry
            .get(&self.cli_id)
            .is_some_and(|current| Arc::ptr_eq(current, &self.entry))
        {
            registry.remove(&self.cli_id);
        }
    }
}

pub struct CliUpdateAuthorityImpl {
    config: CliUpdateConfig,
    states: Mutex<BTreeMap<String, Value>>,
    sequences: Mutex<BTreeMap<String, u64>>,
    in_flight: Arc<Mutex<BTreeMap<String, Arc<InFlight>>>>,
    /// One operation at a time across every CLI, as `tail` does.
    execution: Mutex<()>,
    operations: Mutex<u64>,
}

impl CliUpdateAuthorityImpl {
    pub fn new(config: CliUpdateConfig) -> Self {
        Self {
            config,
            states: Mutex::new(BTreeMap::new()),
            sequences: Mutex::new(BTreeMap::new()),
            in_flight: Arc::new(Mutex::new(BTreeMap::new())),
            execution: Mutex::new(()),
            operations: Mutex::new(0),
        }
    }

    fn begin_operation(&self, cli_id: &str) -> String {
        let mut counter = self
            .operations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *counter += 1;
        format!("codevalanche.cli-update/{cli_id}/{counter}")
    }

    /// Publishes one progress frame and keeps it as the CLI's current state.
    ///
    /// The sequence is per CLI and strictly increasing, so a renderer that
    /// receives frames out of order can tell.
    fn publish(&self, cli_id: &str, operation_id: &str, phase: &str, patch: &Value) -> Value {
        debug_assert!(PHASES.contains(&phase));
        let sequence = {
            let mut sequences = self
                .sequences
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let next = sequences.get(cli_id).copied().unwrap_or(0) + 1;
            sequences.insert(cli_id.to_owned(), next);
            next
        };
        let text = |key: &str| match patch.get(key).and_then(Value::as_str) {
            Some(value) => json!(value),
            None => Value::Null,
        };
        let state = json!({
            "schema": PROGRESS_SCHEMA,
            "cliId": cli_id,
            "operationId": operation_id,
            "sequence": sequence,
            "phase": phase,
            "routeKind": text("routeKind"),
            "beforeVersion": text("beforeVersion"),
            "afterVersion": text("afterVersion"),
            "pendingRestart": patch.get("pendingRestart") == Some(&json!(true)),
            "error": match patch.get("error").and_then(Value::as_str) {
                // Bounded, because it reaches the UI.
                Some(error) => json!(error.chars().take(MAX_ERROR_LEN).collect::<String>()),
                None => Value::Null,
            },
            "updatedAt": (self.config.now_ms)(),
        });
        // Every operation ends in exactly one of these two phases, so this is
        // the one place its outcome reaches main.log. A failed CLI update used
        // to leave no line at all.
        match phase {
            "complete" => crate::logging::info("cli update complete", Some(state.clone())),
            "failed" => crate::logging::warn("cli update failed", Some(state.clone())),
            _ => {}
        }
        self.states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(cli_id.to_owned(), state.clone());
        (self.config.progress_sink)(state.clone());
        state
    }

    fn fail(
        &self,
        cli_id: &str,
        operation_id: &str,
        error: &str,
        route_kind: Option<&str>,
    ) -> Value {
        let safe = safe_error(Some(error), FAILED);
        self.publish(
            cli_id,
            operation_id,
            "failed",
            &json!({ "error": safe, "routeKind": route_kind }),
        );
        json!({ "ok": false, "error": safe })
    }

    fn resolve(&self, cli_id: &str) -> Option<RouteSnapshot> {
        let answer = (self.config.resolve_route)(cli_id)?;
        normalize_route_snapshot(&answer, cli_id)
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        let cli_id = request.get("cliId").and_then(Value::as_str);
        match path {
            "cliUpdates.onProgress" => json!({ "ok": true }),
            "cliUpdates.getState" => match cli_id {
                Some(cli_id) if CLI_IDS.contains(&cli_id) => self.get_state(cli_id),
                // An unknown CLI has no state, and never had one.
                _ => Value::Null,
            },
            "cliUpdates.update" => match cli_id {
                Some(cli_id) if CLI_IDS.contains(&cli_id) => self.update(cli_id),
                _ => json!({ "ok": false, "error": NOT_RUNNABLE }),
            },
            "cliUpdates.install" => match cli_id {
                Some(cli_id) if INSTALLABLE_CLI_IDS.contains(&cli_id) => self.install(cli_id),
                _ => json!({ "ok": false, "error": NOT_RUNNABLE }),
            },
            _ => json!({ "ok": false, "error": NOT_RUNNABLE }),
        }
    }

    fn get_state(&self, cli_id: &str) -> Value {
        self.states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(cli_id)
            .cloned()
            .unwrap_or(Value::Null)
    }

    /// Runs one update, or joins the one already running for this CLI.
    fn update(&self, cli_id: &str) -> Value {
        self.run_operation(cli_id, "update")
    }

    fn install(&self, cli_id: &str) -> Value {
        self.run_operation(cli_id, "install")
    }

    fn run_operation(&self, cli_id: &str, operation: &'static str) -> Value {
        let joined = {
            let mut registry = self
                .in_flight
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match registry.get(cli_id) {
                Some(existing) if existing.operation != operation => {
                    return json!({ "ok": false, "error": CLI_BUSY })
                }
                Some(existing) => Err(existing.clone()),
                None => {
                    let entry = Arc::new(InFlight {
                        operation,
                        outcome: Mutex::new(None),
                        settled: Condvar::new(),
                    });
                    registry.insert(cli_id.to_owned(), entry.clone());
                    Ok(entry)
                }
            }
        };
        let entry = match joined {
            // Two updaters rewriting one executable is not a race worth having,
            // so a second caller waits for the first rather than starting one.
            Err(existing) => {
                let mut outcome = existing
                    .outcome
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                while outcome.is_none() {
                    let (guard, timeout) = existing
                        .settled
                        .wait_timeout(outcome, DEFAULT_TIMEOUT)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    outcome = guard;
                    if timeout.timed_out() && outcome.is_none() {
                        // Bounded: a joined caller never waits forever, whatever
                        // happens to the operation it joined.
                        return json!({ "ok": false, "error": HOST_TIMEOUT });
                    }
                }
                return outcome
                    .clone()
                    .unwrap_or(json!({ "ok": false, "error": FAILED }));
            }
            Ok(entry) => entry,
        };
        let guard = InFlightGuard {
            entry,
            cli_id: cli_id.to_owned(),
            registry: self.in_flight.clone(),
        };

        let operation_id = self.begin_operation(cli_id);
        let outcome = {
            let _serialized = self
                .execution
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if operation == "install" {
                self.execute_install(cli_id, &operation_id)
            } else {
                self.execute(cli_id, &operation_id)
            }
        };
        guard.settle(outcome.clone());
        // `guard` drops here, publishing nothing further and clearing the entry.
        outcome
    }

    fn execute(&self, cli_id: &str, operation_id: &str) -> Value {
        self.publish(cli_id, operation_id, "validating", &json!({}));
        let Some(before) = self.resolve(cli_id) else {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, None);
        };
        // Nothing to do is a refusal, not a no-op success: the UI must not show
        // "updated" for a CLI that was already current.
        if !RUNNABLE_ROUTE_KINDS.contains(&before.kind.as_str())
            || before.availability_kind != "update_available"
        {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, None);
        }

        if before.kind == "codevalanche_release" {
            return self.stage_application_update(cli_id, operation_id, &before);
        }
        // Codex from its official GitHub release replaces the program itself (not the app), so it
        // runs through the host like a native update, with the state root and lease the host's
        // operation guard asks for.
        let codex_release = before.kind == "codex_release_update" && cli_id == "codex";
        if cli_id != "claude" && !codex_release {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, Some(&before.kind));
        }
        if codex_release && self.config.user_data_path.is_none() {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, Some(&before.kind));
        }

        let mut request = HostRequest {
            operation: before.kind.clone(),
            cli_id: cli_id.to_owned(),
            executable_path: before.selected_path.clone(),
            state_root: None,
            lease_id: None,
        };
        // Held until the recheck is over: a turn started meanwhile waits for the new version
        // instead of launching a program being replaced. Claude Code's own updater works beside
        // running sessions, so for it a hold that cannot be taken stops nothing.
        let lease = match (self.config.acquire_cli_lease)(cli_id) {
            Ok(lease_id) => Some(CliUpdateLease {
                cli_id: cli_id.to_owned(),
                lease_id,
                release: self.config.release_cli_lease.clone(),
            }),
            Err(code) if codex_release => return self.fail(cli_id, operation_id, &code, Some(&before.kind)),
            Err(_) => None,
        };
        if codex_release {
            request.state_root = self
                .config
                .user_data_path
                .as_ref()
                .map(|root| root.to_string_lossy().into_owned());
            request.lease_id = lease.as_ref().map(|lease| lease.lease_id.clone());
        }

        self.publish(
            cli_id,
            operation_id,
            "updating",
            &json!({ "routeKind": before.kind, "beforeVersion": before.selected_version }),
        );
        let host_outcome = (self.config.runner)(&request);
        let (host_before, host_after) = match host_outcome {
            HostOutcome::Updated {
                before_version,
                after_version,
            } => (before_version, after_version),
            HostOutcome::Refused(code) => {
                return self.fail(cli_id, operation_id, &code, Some(&before.kind))
            }
        };

        self.publish(
            cli_id,
            operation_id,
            "rechecking",
            &json!({
                "routeKind": before.kind,
                "beforeVersion": host_before,
                "afterVersion": host_after,
            }),
        );

        // THE RECHECK. The route must not have moved, and the version must be
        // observed on disk rather than taken from the updater's own word.
        let Some(after) = self.resolve(cli_id) else {
            return self.fail(
                cli_id,
                operation_id,
                RECHECK_ROUTE_CHANGED,
                Some(&before.kind),
            );
        };
        if after.kind != before.kind
            || after.route_id != before.route_id
            || !same_selected_path(&after.selected_path, &before.selected_path)
        {
            return self.fail(
                cli_id,
                operation_id,
                RECHECK_ROUTE_CHANGED,
                Some(&before.kind),
            );
        }
        let observed = after.selected_version;
        // The disk must show exactly what the host says it installed: an
        // updater may legitimately land behind the registry's `latestVersion`,
        // so "observed < latest" is not staleness — "observed != host" is.
        let matches_host = compare_versions(&observed, &host_after) == Some(Ordering::Equal);
        if !matches_host {
            return self.fail(
                cli_id,
                operation_id,
                RECHECK_VERSION_STALE,
                Some(&before.kind),
            );
        }

        self.publish(
            cli_id,
            operation_id,
            "complete",
            &json!({
                "routeKind": before.kind,
                "beforeVersion": host_before,
                "afterVersion": observed,
            }),
        );
        json!({
            "ok": true,
            "outcome": "updated",
            "cliId": cli_id,
            "routeKind": before.kind,
            "beforeVersion": host_before,
            "afterVersion": observed,
            "pendingRestart": false,
        })
    }

    /// Claude Code's first install: Anthropic's own installer, run by the update host at the
    /// official native location, then checked on the disk through the route like any update.
    /// Gemini CLI and Kimi are the user's own installs, so there is nothing here to run for them.
    fn execute_install(&self, cli_id: &str, operation_id: &str) -> Value {
        self.publish(cli_id, operation_id, "validating", &json!({}));
        if cli_id != "claude" {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, None);
        }
        const ROUTE: &str = "claude_native_self_update";
        let Some(before) = self.resolve(cli_id) else {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, None);
        };
        if before.kind != "unavailable"
            || before.unavailable_reason.as_deref() != Some("not_installed")
        {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, None);
        }
        let Some(target) = self
            .config
            .claude_native_install_path
            .as_ref()
            .filter(|path| path.is_absolute())
        else {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, Some(ROUTE));
        };
        let target = target.to_string_lossy().into_owned();
        let request = HostRequest {
            operation: "claude_native_install".to_owned(),
            cli_id: cli_id.to_owned(),
            executable_path: target.clone(),
            state_root: None,
            lease_id: None,
        };
        self.publish(cli_id, operation_id, "updating", &json!({ "routeKind": ROUTE }));
        let host_after = match (self.config.runner)(&request) {
            HostOutcome::Updated { after_version, .. } => after_version,
            HostOutcome::Refused(code) => {
                return self.fail(cli_id, operation_id, &code, Some(ROUTE))
            }
        };
        self.publish(
            cli_id,
            operation_id,
            "rechecking",
            &json!({ "routeKind": ROUTE, "afterVersion": host_after }),
        );
        let Some(after) = self.resolve(cli_id) else {
            return self.fail(cli_id, operation_id, RECHECK_ROUTE_CHANGED, Some(ROUTE));
        };
        if !after.has_native_claude() || !same_selected_path(&after.selected_path, &target) {
            return self.fail(cli_id, operation_id, RECHECK_ROUTE_CHANGED, Some(ROUTE));
        }
        // The disk must show exactly what the host says it installed.
        if compare_versions(&after.selected_version, &host_after) != Some(Ordering::Equal) {
            return self.fail(cli_id, operation_id, RECHECK_VERSION_STALE, Some(ROUTE));
        }
        self.publish(
            cli_id,
            operation_id,
            "complete",
            &json!({ "routeKind": ROUTE, "afterVersion": after.selected_version }),
        );
        json!({
            "ok": true,
            "outcome": "installed",
            "cliId": cli_id,
            "routeKind": ROUTE,
            "beforeVersion": Value::Null,
            "afterVersion": after.selected_version,
            "pendingRestart": false,
        })
    }

    /// The `codex` route: Codevalanche stages its own release and restarts. The
    /// CLI is replaced by that restart, never underneath a running app.
    fn stage_application_update(
        &self,
        cli_id: &str,
        operation_id: &str,
        route: &RouteSnapshot,
    ) -> Value {
        if cli_id != "codex" {
            return self.fail(cli_id, operation_id, NOT_RUNNABLE, Some(&route.kind));
        }
        self.publish(
            cli_id,
            operation_id,
            "updating",
            &json!({ "routeKind": route.kind }),
        );
        let result = (self.config.application_updater)();
        self.publish(
            cli_id,
            operation_id,
            "rechecking",
            &json!({ "routeKind": route.kind }),
        );
        let staged = result.get("stagedVersion").and_then(Value::as_str);
        if result.get("ok") != Some(&json!(true))
            || result.get("pendingRestart") != Some(&json!(true))
            || !staged.is_some_and(is_version_token)
        {
            let code = safe_error(
                result.get("error").and_then(Value::as_str),
                APPLICATION_UPDATE_FAILED,
            );
            return self.fail(cli_id, operation_id, &code, Some(&route.kind));
        }
        self.publish(
            cli_id,
            operation_id,
            "complete",
            &json!({ "routeKind": route.kind, "pendingRestart": true }),
        );
        json!({
            "ok": true,
            "outcome": "pending_restart",
            "cliId": "codex",
            "routeKind": route.kind,
            "pendingRestart": true,
            "stagedVersion": staged,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

    #[test]
    fn the_adapter_covers_all_four_cli_update_methods() {
        // Owner, 11 Oct 2026: no revert anywhere.
        assert_eq!(PATHS.len(), 4);
        assert!(!PATHS.contains(&"cliUpdates.revert"));
    }

    // ── versions ───────────────────────────────────────────────────────────

    #[test]
    fn a_version_that_cannot_be_compared_never_satisfies_a_check() {
        assert_eq!(compare_versions("1.2.3", "1.2.3"), Some(Ordering::Equal));
        assert_eq!(compare_versions("1.10.0", "1.9.0"), Some(Ordering::Greater));
        assert_eq!(compare_versions("2.0", "2.0.0"), Some(Ordering::Equal));
        // A release outranks a prerelease of the same numbers.
        assert_eq!(
            compare_versions("1.2.3", "1.2.3-beta.1"),
            Some(Ordering::Greater)
        );
        assert_eq!(
            compare_versions("1.2.3+build9", "1.2.3"),
            Some(Ordering::Equal)
        );
        // Not comparable, which every caller treats as a refusal.
        for (left, right) in [
            ("latest", "1.2.3"),
            ("1", "1.0"),
            ("", "1.0.0"),
            ("v1.2.3", "1.2.3"),
        ] {
            assert_eq!(compare_versions(left, right), None, "{left} vs {right}");
        }
    }

    #[test]
    fn a_version_token_needs_at_least_two_numeric_parts() {
        for good in ["1.0", "1.2.3", "10.20.30", "1.2.3-beta.1", "1.2.3+build.4"] {
            assert!(is_version_token(good), "{good} rejected");
        }
        for bad in [
            "1",
            "",
            "x.y",
            "1.",
            ".1",
            "1.2.3-",
            "1.2.3+",
            &"1.2.".repeat(60),
        ] {
            assert!(!is_version_token(bad), "{bad} accepted");
        }
    }

    // ── the route snapshot ─────────────────────────────────────────────────

    #[test]
    fn a_route_that_does_not_belong_to_its_cli_is_refused() {
        // A claude route claimed for codex would aim an updater at the wrong
        // executable.
        let mut mismatched = claude_route("claude_native_self_update", "1.0.0", "1.1.0");
        mismatched["cliId"] = json!("codex");
        mismatched["route"]["cliId"] = json!("codex");
        assert!(normalize_route_snapshot(&mismatched, "codex").is_none());

        let mut codex_as_claude = codex_route("2.0.0");
        codex_as_claude["cliId"] = json!("claude");
        codex_as_claude["route"]["cliId"] = json!("claude");
        assert!(normalize_route_snapshot(&codex_as_claude, "claude").is_none());
    }

    #[test]
    fn an_npm_route_is_not_a_route_any_more() {
        for kind in ["claude_npm_global", "gemini_npm_global", "kimi_npm_global"] {
            let route = claude_route(kind, "1.0.0", "1.1.0");
            assert!(normalize_route_snapshot(&route, "claude").is_none(), "{kind}");
        }
    }

    #[test]
    fn a_malformed_or_foreign_route_is_refused() {
        let honest = claude_route("claude_native_self_update", "1.0.0", "1.1.0");
        assert!(normalize_route_snapshot(&honest, "claude").is_some());
        let mut wrong_schema = honest.clone();
        wrong_schema["route"]["schema"] = json!("codevalanche.desktop.cli-update-route@1");
        assert!(normalize_route_snapshot(&wrong_schema, "claude").is_none());
        let mut relative = honest.clone();
        relative["route"]["selectedExecutable"]["path"] = json!("claude.exe");
        assert!(normalize_route_snapshot(&relative, "claude").is_none());
        let mut unknown_kind = honest.clone();
        unknown_kind["route"]["kind"] = json!("curl_pipe_bash");
        assert!(normalize_route_snapshot(&unknown_kind, "claude").is_none());
        // An `unavailable` route is complete and honest: nothing to update.
        let unavailable = missing_route("claude");
        let snapshot = normalize_route_snapshot(&unavailable, "claude").expect("unavailable");
        assert_eq!(snapshot.kind, "unavailable");
    }

    #[test]
    fn a_release_route_that_replaces_the_cli_immediately_is_refused() {
        // This path stages and restarts; a route claiming immediate replacement
        // is a different flow that must not run through it.
        let mut immediate = codex_route("2.0.0");
        immediate["route"]["evidence"]["immediateCliReplacement"] = json!(true);
        assert!(normalize_route_snapshot(&immediate, "codex").is_none());
        assert!(normalize_route_snapshot(&codex_route("2.0.0"), "codex").is_some());
    }

    // ── the environment ────────────────────────────────────────────────────

    #[test]
    fn a_codex_release_is_given_neither_path_nor_a_home_directory() {
        let source: BTreeMap<String, String> = [
            ("PATH", "C:\\tools"),
            ("HOME", "C:\\Users\\owner"),
            ("APPDATA", "C:\\Users\\owner\\AppData\\Roaming"),
            ("CLAUDE_CONFIG_DIR", "C:\\claude"),
            ("SystemRoot", "C:\\Windows"),
            ("HTTPS_PROXY", "http://proxy:8080"),
            ("ANTHROPIC_API_KEY", "sk-must-not-cross"),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();

        // The release download writes only the program the request names.
        let npm = build_host_env(&source, "codex_release_update");
        assert!(!npm.contains_key("PATH"));
        assert!(!npm.contains_key("HOME"));
        assert!(!npm.contains_key("APPDATA"));
        assert!(!npm.contains_key("CLAUDE_CONFIG_DIR"));
        assert_eq!(
            npm.get("SystemRoot").map(String::as_str),
            Some("C:\\Windows")
        );
        assert_eq!(
            npm.get("HTTPS_PROXY").map(String::as_str),
            Some("http://proxy:8080")
        );

        // A native self-update legitimately needs to find the user's install.
        let native = build_host_env(&source, "claude_native_self_update");
        assert_eq!(native.get("PATH").map(String::as_str), Some("C:\\tools"));
        assert_eq!(
            native.get("HOME").map(String::as_str),
            Some("C:\\Users\\owner")
        );

        // Neither gets a credential.
        for env in [&npm, &native] {
            assert!(!env.contains_key("ANTHROPIC_API_KEY"));
            assert!(!format!("{env:?}").contains("sk-must-not-cross"));
        }
    }

    // ── the update state machine ───────────────────────────────────────────

    #[test]
    fn an_unknown_cli_has_no_state_and_cannot_be_updated() {
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig::default());
        for hostile in [
            json!({ "cliId": "gemini" }),
            json!({}),
            json!({ "cliId": 7 }),
        ] {
            assert_eq!(
                authority.invoke("cliUpdates.getState", &hostile),
                Value::Null
            );
            assert_eq!(
                authority.invoke("cliUpdates.update", &hostile)["error"],
                json!(NOT_RUNNABLE)
            );
        }
        // A known CLI with nothing resolved yet is simply null, not an error.
        assert_eq!(
            authority.invoke("cliUpdates.getState", &json!({ "cliId": "claude" })),
            Value::Null
        );
    }

    #[test]
    fn a_cli_that_is_already_current_is_refused_rather_than_reported_updated() {
        let (authority, _queue) = authority_updating_to(
            vec![claude_route("claude_native_self_update", "1.1.0", "1.1.0")],
            HostOutcome::Updated {
                before_version: "1.1.0".to_owned(),
                after_version: "1.1.0".to_owned(),
            },
        );
        let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
        assert_eq!(answer["ok"], json!(false));
        assert_eq!(answer["error"], json!(NOT_RUNNABLE));
    }

    #[test]
    fn a_successful_update_walks_every_phase_in_order_with_rising_sequences() {
        let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink = frames.clone();
        let queue = Arc::new(Mutex::new(vec![
            claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
            claude_route("claude_native_self_update", "1.1.0", "1.1.0"),
        ]));
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(queue),
            runner: Arc::new(|_request| HostOutcome::Updated {
                before_version: "1.0.0".to_owned(),
                after_version: "1.1.0".to_owned(),
            }),
            progress_sink: Arc::new(move |frame| sink.lock().expect("lock").push(frame)),
            ..fixture_cli_update_config()
        });

        let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
        assert_eq!(answer["ok"], json!(true), "update failed: {answer}");
        assert_eq!(answer["outcome"], json!("updated"));
        // The reported version is the one OBSERVED on disk, not the updater's.
        assert_eq!(answer["afterVersion"], json!("1.1.0"));
        assert_eq!(answer["pendingRestart"], json!(false));

        let published = frames.lock().expect("lock").clone();
        let phases: Vec<&str> = published
            .iter()
            .map(|frame| frame["phase"].as_str().unwrap_or_default())
            .collect();
        assert_eq!(
            phases,
            vec!["validating", "updating", "rechecking", "complete"]
        );
        let sequences: Vec<i64> = published
            .iter()
            .map(|frame| frame["sequence"].as_i64().unwrap_or_default())
            .collect();
        assert_eq!(sequences, vec![1, 2, 3, 4]);
        assert!(published
            .iter()
            .all(|frame| frame["schema"] == json!(PROGRESS_SCHEMA)));
        // And the last frame is what a later read returns.
        assert_eq!(
            authority.invoke("cliUpdates.getState", &json!({ "cliId": "claude" }))["phase"],
            json!("complete")
        );
    }

    #[test]
    fn an_update_whose_route_moved_underneath_it_is_refused() {
        // The thing that got updated is then not the thing that will run.
        let mut moved = claude_route("claude_native_self_update", "1.1.0", "1.1.0");
        moved["route"]["routeId"] = json!("route-2");
        let (authority, _queue) = authority_updating_to(
            vec![
                claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
                moved,
            ],
            HostOutcome::Updated {
                before_version: "1.0.0".to_owned(),
                after_version: "1.1.0".to_owned(),
            },
        );
        let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
        assert_eq!(answer["error"], json!(RECHECK_ROUTE_CHANGED));

        // Same route id, different executable path: also a moved route.
        let mut relocated = claude_route("claude_native_self_update", "1.1.0", "1.1.0");
        relocated["route"]["selectedExecutable"]["path"] = json!(fixture_path("C:\\other\\claude.exe"));
        let (relocated_authority, _queue) = authority_updating_to(
            vec![
                claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
                relocated,
            ],
            HostOutcome::Updated {
                before_version: "1.0.0".to_owned(),
                after_version: "1.1.0".to_owned(),
            },
        );
        assert_eq!(
            relocated_authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }))["error"],
            json!(RECHECK_ROUTE_CHANGED)
        );
    }

    #[test]
    fn an_updater_that_reports_success_without_changing_the_disk_is_refused() {
        // The defect this whole recheck exists to catch: the host says 1.1.0,
        // the disk still says 1.0.0.
        let (authority, _queue) = authority_updating_to(
            vec![
                claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
                claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
            ],
            HostOutcome::Updated {
                before_version: "1.0.0".to_owned(),
                after_version: "1.1.0".to_owned(),
            },
        );
        let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
        assert_eq!(answer["error"], json!(RECHECK_VERSION_STALE));

        // And a version that cannot be compared is stale, not "probably fine".
        let mut unparseable = claude_route("claude_native_self_update", "1.1.0", "1.1.0");
        unparseable["route"]["selectedExecutable"]["version"] = json!("latest");
        let (unparseable_authority, _queue) = authority_updating_to(
            vec![
                claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
                unparseable,
            ],
            HostOutcome::Updated {
                before_version: "1.0.0".to_owned(),
                after_version: "1.1.0".to_owned(),
            },
        );
        assert_eq!(
            unparseable_authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }))
                ["error"],
            json!(RECHECK_VERSION_STALE)
        );
    }

    #[test]
    fn a_qualified_pin_behind_the_registry_latest_is_accepted_when_host_and_disk_agree() {
        // The hosts install the qualified pin (qualified-cli-pins.json), which
        // may legitimately sit behind the registry's latest. When the disk
        // shows exactly what the host installed, that is success, not staleness.
        let (authority, _queue) = authority_updating_to(
            vec![
                claude_route("claude_native_self_update", "1.0.0", "1.2.0"),
                claude_route("claude_native_self_update", "1.1.0", "1.2.0"),
            ],
            HostOutcome::Updated {
                before_version: "1.0.0".to_owned(),
                after_version: "1.1.0".to_owned(),
            },
        );
        let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
        assert_eq!(answer["ok"], json!(true), "{answer}");
    }

    #[test]
    fn an_observed_version_higher_than_the_host_result_is_a_verification_mismatch() {
        let (authority, _queue) = authority_updating_to(
            vec![
                claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
                claude_route("claude_native_self_update", "1.2.0", "1.2.0"),
            ],
            HostOutcome::Updated {
                before_version: "1.0.0".to_owned(),
                after_version: "1.1.0".to_owned(),
            },
        );
        assert_eq!(
            authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }))["error"],
            json!(RECHECK_VERSION_STALE)
        );
    }

    #[test]
    fn a_native_update_carries_only_the_executable_it_updates() {
        let seen = Arc::new(Mutex::new(Vec::<HostRequest>::new()));
        let recorder = seen.clone();
        let queue = Arc::new(Mutex::new(vec![
            claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
            claude_route("claude_native_self_update", "1.1.0", "1.1.0"),
        ]));
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(queue),
            runner: Arc::new(move |request: &HostRequest| {
                recorder.lock().expect("lock").push(request.clone());
                HostOutcome::Updated {
                    before_version: "1.0.0".to_owned(),
                    after_version: "1.1.0".to_owned(),
                }
            }),
            ..fixture_cli_update_config()
        });
        assert_eq!(
            authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }))["ok"],
            json!(true)
        );
        let requests = seen.lock().expect("lock").clone();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].operation, "claude_native_self_update");
        assert!(requests[0].state_root.is_none() && requests[0].lease_id.is_none());
        let wire = requests[0].to_wire();
        assert_eq!(wire["schema"], json!("codevalanche.cli-update.request@6"));
        assert_eq!(wire["cliId"], json!("claude"));
    }

    #[test]
    fn gemini_and_kimi_are_never_updated_here() {
        let attempts = Arc::new(AtomicUsize::new(0));
        for cli_id in ["gemini", "kimi"] {
            let counter = attempts.clone();
            let queue = Arc::new(Mutex::new(vec![missing_route(cli_id)]));
            let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
                resolve_route: scripted_resolver(queue),
                runner: Arc::new(move |_request| {
                    counter.fetch_add(1, AtomicOrdering::SeqCst);
                    HostOutcome::Refused(FAILED.to_owned())
                }),
                ..fixture_cli_update_config()
            });
            let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": cli_id }));
            assert_eq!(answer["error"], json!(NOT_RUNNABLE), "{cli_id}");
            assert_eq!(
                authority.invoke("cliUpdates.getState", &json!({ "cliId": cli_id }))["phase"],
                json!("failed")
            );
        }
        assert_eq!(attempts.load(AtomicOrdering::SeqCst), 0, "the host ran anyway");
    }

    #[test]
    fn a_codex_release_stages_and_asks_for_a_restart() {
        let queue = Arc::new(Mutex::new(vec![codex_route("2.0.0")]));
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(queue.clone()),
            application_updater: Arc::new(
                || json!({ "ok": true, "pendingRestart": true, "stagedVersion": "2.0.0" }),
            ),
            ..fixture_cli_update_config()
        });
        let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "codex" }));
        assert_eq!(answer["ok"], json!(true), "{answer}");
        assert_eq!(answer["outcome"], json!("pending_restart"));
        assert_eq!(answer["stagedVersion"], json!("2.0.0"));
        assert_eq!(answer["pendingRestart"], json!(true));

        // A staged update that does NOT ask for a restart has not staged
        // anything the restart would pick up.
        let no_restart = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(queue.clone()),
            application_updater: Arc::new(
                || json!({ "ok": true, "pendingRestart": false, "stagedVersion": "2.0.0" }),
            ),
            ..fixture_cli_update_config()
        });
        assert_eq!(
            no_restart.invoke("cliUpdates.update", &json!({ "cliId": "codex" }))["error"],
            json!(APPLICATION_UPDATE_FAILED)
        );
        // As has one with no version to stage.
        let no_version = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(queue),
            application_updater: Arc::new(
                || json!({ "ok": true, "pendingRestart": true, "stagedVersion": "latest" }),
            ),
            ..fixture_cli_update_config()
        });
        assert_eq!(
            no_version.invoke("cliUpdates.update", &json!({ "cliId": "codex" }))["error"],
            json!(APPLICATION_UPDATE_FAILED)
        );
    }

    #[test]
    fn a_host_refusal_is_forwarded_as_its_own_code() {
        let (authority, _queue) = authority_updating_to(
            vec![claude_route("claude_native_self_update", "1.0.0", "1.1.0")],
            HostOutcome::Refused("claude_update_permission_denied".to_owned()),
        );
        let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
        assert_eq!(answer["error"], json!("claude_update_permission_denied"));
        // And it is the state a later read returns.
        let state = authority.invoke("cliUpdates.getState", &json!({ "cliId": "claude" }));
        assert_eq!(state["phase"], json!("failed"));
        assert_eq!(state["routeKind"], json!("claude_native_self_update"));
    }

    #[test]
    fn a_second_update_joins_the_one_already_running() {
        // Two updaters rewriting one executable is not a race worth having.
        let runs = Arc::new(AtomicUsize::new(0));
        let counter = runs.clone();
        let queue = Arc::new(Mutex::new(vec![
            claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
            claude_route("claude_native_self_update", "1.1.0", "1.1.0"),
        ]));
        let authority = Arc::new(CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(queue),
            runner: Arc::new(move |_request| {
                counter.fetch_add(1, AtomicOrdering::SeqCst);
                // Long enough for the second caller to arrive while this runs.
                std::thread::sleep(Duration::from_millis(250));
                HostOutcome::Updated {
                    before_version: "1.0.0".to_owned(),
                    after_version: "1.1.0".to_owned(),
                }
            }),
            ..fixture_cli_update_config()
        }));

        let first = authority.clone();
        let handle = std::thread::spawn(move || {
            first.invoke("cliUpdates.update", &json!({ "cliId": "claude" }))
        });
        std::thread::sleep(Duration::from_millis(60));
        let joined = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
        let started = handle.join().expect("first update");

        assert_eq!(started["ok"], json!(true), "{started}");
        // The joiner got the SAME outcome, and the host ran once.
        assert_eq!(joined, started);
        assert_eq!(runs.load(AtomicOrdering::SeqCst), 1);
    }

    // ── the host client ────────────────────────────────────────────────────
}

#[cfg(test)]
mod end_to_end_tests;

#[cfg(test)]
mod s9_wire_tests {
    use super::*;
    use super::test_support::claude_route;
    #[test]
    fn s9_route_document_refuses_missing_and_unknown_wire_fields() {
        let valid = claude_route("claude_native_self_update", "1.2.3", "1.3.0");
        for key in ["fingerprint", "evidence", "selectedExecutable", "routeId"] {
            let mut bad = valid.clone();
            bad["route"].as_object_mut().unwrap().remove(key);
            assert!(normalize_route_snapshot(&bad, "claude").is_none(), "accepted missing {key}");
        }
        let mut bad = valid;
        bad["route"]["extra"] = json!(true);
        assert!(normalize_route_snapshot(&bad, "claude").is_none());
    }

    #[test]
    fn s9_real_publisher_frames_conform_to_the_adapter_and_bound_channel() {
        let authority = CliUpdateAuthorityImpl::new(super::test_support::fixture_cli_update_config());
        for phase in ["validating", "updating", "rechecking", "complete", "failed"] {
            let frame = authority.publish("claude", "operation/fixture", phase, &json!({"routeKind":"claude_native_self_update", "beforeVersion":"1.2.3"}));
            assert!(crate::commands::cli_update::validate_progress_frame(&frame).is_ok());
            assert_eq!(authority.invoke("cliUpdates.getState", &json!({"cliId":"claude"})), frame);
        }
        assert_eq!(crate::host_bridge::subscription_channel("cliUpdates.onProgress"), Some("codevalanche-desktop:cli-update-event"));
    }
}

//! Client for the safe-reset host.
//!
//! Ports the invocation half of the Electron `safe-reset.cjs` (deleted with the shell)
//! (`runCodevalancheDesktopSafeResetHost` + `installCodevalancheDesktopSafeResetIpc`).
//! The DELETION logic is the host's and stays there — this is a thin client, and
//! it is thin on purpose because `safeReset.apply` removes a user's data.
//!
//! ## Who supplies what
//!
//! The renderer sends **only the project selection** (and, for apply, the
//! confirmed plan id). Every root the host is allowed to touch —
//! `stateRoot`, `workspaceStorageRoot`, `allowedExternalRoots` and the optional
//! legacy settings pair — is fixed by the SHELL at install time and is not
//! addressable from the renderer. That asymmetry is the containment: a renderer
//! can propose which of its own projects to include, never where to delete.
//! `SafeResetRoots` is therefore built once by the shell, and `compose_request`
//! joins it with the request rather than reading roots out of the request.
//!
//! ## The two-phase shape, and what this adapter must never do
//!
//! `preview` returns a plan carrying a `planId`. `apply` must be given that id
//! as `confirmedPlanId`, and **the HOST enforces the binding** — it recomputes
//! the plan for the same request and refuses if the id does not match. This
//! adapter passes the id through UNTOUCHED and never derives, recomputes or
//! defaults one. Synthesizing a plan id here would silently turn a two-phase
//! confirmation into a one-phase delete.
//!
//! ## The wire, measured
//!
//! Product path is **stdin JSON, no argv** (the argv mode in the host's
//! `main.rs` exists but the `.cjs` never uses it):
//!
//! ```text
//! {"operation":"preview"|"apply","request":{...},"confirmedPlanId":"<64 hex>"?}
//! ```
//!
//! Both `HostRequest` and `ResetRequest` in the host carry
//! `#[serde(rename_all = "camelCase", deny_unknown_fields)]`, so every key is
//! camelCase and one stray field fails the whole request. The envelope is built
//! key by key here rather than serialized from a struct that could quietly grow
//! a field.
//!
//! ## The environment is an allow-list, and its lookup is case-insensitive
//!
//! The host is spawned with only `SystemRoot`, `WINDIR`, `ComSpec`, `PATHEXT`,
//! `TEMP`, `TMP`. The lookup is case-INSENSITIVE because Windows environment
//! names are: a process started from Git Bash carries `SYSTEMROOT` while one
//! from PowerShell carries `SystemRoot`, and a case-sensitive read finds neither
//! reliably. Getting this wrong spawns a host with no `SystemRoot`, which fails
//! in a way that looks like a broken binary rather than a broken environment.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

pub const PATHS: &[&str] = &["safeReset.apply", "safeReset.preview"];

/// `DEFAULT_HOST_TIMEOUT_MS`.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// `MAXIMUM_HOST_STDOUT_BYTES`.
const MAX_STDOUT_BYTES: usize = 4 * 1024 * 1024;
/// `normalizeAbsolutePathList` refuses a longer list outright.
const MAX_PATH_LIST: usize = 500;

/// The only environment the host receives. Everything else is withheld.
const HOST_ENV_ALLOW_LIST: &[&str] = &["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"];

/// Renderer-visible refusals, matching the `.cjs` IPC handlers exactly.
const INVALID_SELECTION: &str = "invalid_selected_projects";
const INVALID_CONFIRMATION: &str = "invalid_reset_confirmation";
const SHUTDOWN_FAILED: &str = "reset_shutdown_failed";
/// Runner refusals, forwarded from `outcome.code`.
const HOST_UNAVAILABLE: &str = "host_unavailable";
const HOST_SPAWN_FAILED: &str = "host_spawn_failed";
const HOST_WRITE_FAILED: &str = "host_write_failed";
const HOST_TIMEOUT: &str = "host_timeout";
const HOST_RESPONSE_INVALID: &str = "host_response_invalid";
const INVALID_RESET_REQUEST: &str = "invalid_reset_request";

pub fn executable_name() -> &'static str {
    codevalanche_platform::executable!("codevalanche-safe-reset-host")
}

fn is_plan_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

/// `isAbsolutePath`: a string that is already trimmed and already absolute.
/// Untrimmed input is REFUSED rather than trimmed — a path the caller did not
/// quite send is not a path to delete against.
fn is_absolute_path(candidate: &str) -> bool {
    candidate.trim() == candidate
        && !candidate.is_empty()
        && !candidate.contains('\0')
        && Path::new(candidate).is_absolute()
}

/// `path.resolve` for an already-absolute path: collapses `.` and `..`.
fn resolve_absolute(candidate: &str) -> Option<PathBuf> {
    if !is_absolute_path(candidate) {
        return None;
    }
    let mut normalized = PathBuf::new();
    for component in Path::new(candidate).components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Some(normalized)
}

/// `normalizePathIdentity`: Windows path comparison is case-insensitive, so the
/// same directory named two ways is one target.
fn path_identity(path: &Path) -> String {
    let text = path.to_string_lossy().replace('/', "\\");
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

/// `normalizeAbsolutePathList`. Absolute, de-duplicated, bounded. `None` refuses
/// the whole list — one bad entry is not silently dropped, because a caller who
/// sent a path this cannot read is a caller who miscounted what it is about to
/// delete.
fn normalize_path_list(values: &[Value]) -> Option<Vec<PathBuf>> {
    if values.len() > MAX_PATH_LIST {
        return None;
    }
    let mut paths = Vec::with_capacity(values.len());
    let mut seen: Vec<String> = Vec::with_capacity(values.len());
    for candidate in values {
        let resolved = resolve_absolute(candidate.as_str()?)?;
        let identity = path_identity(&resolved);
        if !seen.contains(&identity) {
            seen.push(identity);
            paths.push(resolved);
        }
    }
    Some(paths)
}

/// The roots the host may act on. Fixed by the shell, never by the renderer.
#[derive(Debug, Clone)]
pub struct SafeResetRoots {
    /// `app.getPath('userData')`.
    pub state_root: PathBuf,
    /// `CODEVALANCHE_WORKSPACE_ROOT`, else `<userData>/.creator-workspaces`.
    pub workspace_storage_root: PathBuf,
    /// `[app.getPath('home')]`.
    pub allowed_external_roots: Vec<PathBuf>,
    /// `(legacySettingsPath, legacySettingsAllowedRoot)`, both or neither.
    pub legacy_settings: Option<(PathBuf, PathBuf)>,
}

/// The composed host envelope, already validated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostRequest {
    operation: &'static str,
    state_root: PathBuf,
    workspace_storage_root: PathBuf,
    selected_project_paths: Vec<PathBuf>,
    allowed_external_roots: Vec<PathBuf>,
    legacy_settings: Option<(PathBuf, PathBuf)>,
    confirmed_plan_id: Option<String>,
}

impl HostRequest {
    pub fn to_wire(&self) -> Value {
        let list = |paths: &[PathBuf]| {
            Value::Array(
                paths
                    .iter()
                    .map(|path| json!(path.to_string_lossy()))
                    .collect(),
            )
        };
        let mut request = serde_json::Map::new();
        request.insert("stateRoot".into(), json!(self.state_root.to_string_lossy()));
        request.insert(
            "workspaceStorageRoot".into(),
            json!(self.workspace_storage_root.to_string_lossy()),
        );
        request.insert(
            "selectedProjectPaths".into(),
            list(&self.selected_project_paths),
        );
        request.insert(
            "allowedExternalRoots".into(),
            list(&self.allowed_external_roots),
        );
        // Both keys or neither: the host defaults them away when missing, but a
        // path with no allowed root would be an unbounded delete target.
        if let Some((settings_path, allowed_root)) = &self.legacy_settings {
            request.insert(
                "legacySettingsPath".into(),
                json!(settings_path.to_string_lossy()),
            );
            request.insert(
                "legacySettingsAllowedRoot".into(),
                json!(allowed_root.to_string_lossy()),
            );
        }
        let mut envelope = serde_json::Map::new();
        envelope.insert("operation".into(), json!(self.operation));
        envelope.insert("request".into(), Value::Object(request));
        if let Some(plan_id) = &self.confirmed_plan_id {
            // Passed through untouched. The host enforces the binding.
            envelope.insert("confirmedPlanId".into(), json!(plan_id));
        }
        Value::Object(envelope)
    }
}

/// Composes the renderer's selection with the shell's roots.
///
/// `Err` carries the renderer-visible refusal: a bad selection and a bad
/// confirmation are DIFFERENT failures, because "you sent me a path I cannot
/// read" and "you are applying a plan nobody previewed" need different answers
/// in the UI.
pub fn compose_request(
    path: &str,
    request: &Value,
    roots: &SafeResetRoots,
) -> Result<HostRequest, &'static str> {
    let operation = match path {
        "safeReset.preview" => "preview",
        "safeReset.apply" => "apply",
        _ => return Err(INVALID_RESET_REQUEST),
    };
    // The `.cjs` apply handler answers `invalid_reset_confirmation` for a bad
    // SELECTION too — one refusal covers the whole confirmed request.
    let selection_refusal = if operation == "apply" {
        INVALID_CONFIRMATION
    } else {
        INVALID_SELECTION
    };
    let selected_project_paths = request
        .get("selectedProjectPaths")
        .and_then(Value::as_array)
        .and_then(|entries| normalize_path_list(entries))
        .ok_or(selection_refusal)?;

    let confirmed_plan_id = if operation == "apply" {
        let plan_id = request
            .get("confirmedPlanId")
            .and_then(Value::as_str)
            .filter(|candidate| is_plan_id(candidate))
            .ok_or(INVALID_CONFIRMATION)?;
        Some(plan_id.to_owned())
    } else {
        None
    };

    // The shell's own roots are validated too. They are not renderer input, but
    // a misconfigured shell must refuse rather than hand the host something it
    // would interpret loosely.
    let state_root = resolve_root(&roots.state_root)?;
    let workspace_storage_root = resolve_root(&roots.workspace_storage_root)?;
    let allowed_external_roots = roots
        .allowed_external_roots
        .iter()
        .map(|root| resolve_root(root))
        .collect::<Result<Vec<_>, _>>()?;
    let legacy_settings = match &roots.legacy_settings {
        None => None,
        Some((settings_path, allowed_root)) => {
            Some((resolve_root(settings_path)?, resolve_root(allowed_root)?))
        }
    };

    Ok(HostRequest {
        operation,
        state_root,
        workspace_storage_root,
        selected_project_paths,
        allowed_external_roots,
        legacy_settings,
        confirmed_plan_id,
    })
}

fn resolve_root(root: &Path) -> Result<PathBuf, &'static str> {
    root.to_str()
        .and_then(resolve_absolute)
        .ok_or(INVALID_RESET_REQUEST)
}

/// `verifyCanonicalRegularFile`. A canonical regular file with the expected
/// basename, reached without following a link.
///
/// The realpath identity must equal the resolved candidate: a symlink or
/// junction that lands on a real binary is still not the path the shell was
/// configured with, and this machine has junctions pointing into this repo. Runs
/// before anything is spawned.
pub fn verify_executable(candidate: &Path) -> Option<PathBuf> {
    let resolved = resolve_absolute(candidate.to_str()?)?;
    if !resolved
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case(executable_name())
    {
        return None;
    }
    let metadata = std::fs::symlink_metadata(&resolved).ok()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return None;
    }
    let physical = dunce::canonicalize(&resolved).ok()?;
    (path_identity(&physical) == path_identity(&resolved)).then_some(resolved)
}

/// The allow-listed environment, looked up case-insensitively.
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

fn refusal(code: &str) -> Value {
    json!({ "ok": false, "error": code })
}

/// `isResetPlan`.
fn is_reset_plan(value: &Value) -> bool {
    value.get("schemaVersion") == Some(&json!(1))
        && value
            .get("planId")
            .and_then(Value::as_str)
            .is_some_and(is_plan_id)
        && ["targets", "preserved", "refused"]
            .iter()
            .all(|key| value.get(*key).is_some_and(Value::is_array))
}

/// `isResetReport`.
fn is_reset_report(value: &Value) -> bool {
    value.get("schemaVersion") == Some(&json!(1))
        && value
            .get("planId")
            .and_then(Value::as_str)
            .is_some_and(is_plan_id)
        && value.get("completed").is_some_and(Value::is_boolean)
        && ["removed", "preserved", "refused"]
            .iter()
            .all(|key| value.get(*key).is_some_and(Value::is_array))
}

/// Runs before an apply: stops the sidecar, the PTYs, the mobile bridge and the
/// automation daemon. A failure here refuses the apply, because deleting state
/// out from under live processes is how a reset becomes a corruption.
pub type ShutdownHook = Arc<dyn Fn() -> Result<(), ShutdownRefused> + Send + Sync>;
/// Runs after a COMPLETED apply. In the product this quits the app.
pub type AppliedHook = Arc<dyn Fn(&Value) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShutdownRefused;

pub fn no_shutdown_hook() -> ShutdownHook {
    Arc::new(|| Ok(()))
}

pub fn no_applied_hook() -> AppliedHook {
    Arc::new(|_report: &Value| {})
}

pub struct SafeResetConfig {
    /// The staged host, or `None` when there is none — which refuses.
    pub exe_path: Option<PathBuf>,
    pub roots: SafeResetRoots,
    pub timeout: Duration,
    pub before_apply: ShutdownHook,
    pub on_applied: AppliedHook,
}

impl SafeResetConfig {
    /// A configuration whose host is not staged: every call refuses with
    /// `host_unavailable`. The honest default.
    pub fn unavailable(roots: SafeResetRoots) -> Self {
        Self {
            exe_path: None,
            roots,
            timeout: DEFAULT_TIMEOUT,
            before_apply: no_shutdown_hook(),
            on_applied: no_applied_hook(),
        }
    }
}

pub struct SafeResetAuthorityImpl {
    config: SafeResetConfig,
    /// `mutationTail` in the `.cjs`: applies run one at a time. Two concurrent
    /// deletes over the same roots is not a race worth having.
    apply_lock: Mutex<()>,
}

impl SafeResetAuthorityImpl {
    pub fn new(config: SafeResetConfig) -> Self {
        Self {
            config,
            apply_lock: Mutex::new(()),
        }
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        // Refusals first, and before any process exists: a malformed request
        // must never reach a host that deletes things.
        let host_request = match compose_request(path, request, &self.config.roots) {
            Ok(composed) => composed,
            Err(code) => return refusal(code),
        };
        let Some(exe) = self.config.exe_path.as_deref().and_then(verify_executable) else {
            return refusal(HOST_UNAVAILABLE);
        };

        if host_request.operation == "apply" {
            // A poisoned lock means a previous apply panicked mid-flight. The
            // roots are then in an unknown state, so the next apply is refused
            // rather than run on top of it.
            let Ok(_serialized) = self.apply_lock.lock() else {
                return refusal(SHUTDOWN_FAILED);
            };
            if (self.config.before_apply)().is_err() {
                return refusal(SHUTDOWN_FAILED);
            }
            let answer = self.run_and_read(&exe, &host_request);
            if answer["ok"] == json!(true) && answer["report"]["completed"] == json!(true) {
                (self.config.on_applied)(&answer["report"]);
            }
            return answer;
        }
        self.run_and_read(&exe, &host_request)
    }

    fn run_and_read(&self, exe: &Path, request: &HostRequest) -> Value {
        match self.run_host(exe, request) {
            Ok(envelope) => Self::read_envelope(request.operation, &envelope),
            Err(code) => refusal(&code),
        }
    }

    /// Spawns with NO argv and drives the host over stdin, matching the product
    /// path. Bounded stdout and a hard timeout: an unbounded read from a process
    /// that deletes files is not something to leave open-ended.
    fn run_host(&self, exe: &Path, request: &HostRequest) -> Result<Value, String> {
        let payload = request.to_wire().to_string();
        let env = build_host_env(&std::env::vars().collect());

        let mut command = Command::new(exe);
        command
            .env_clear()
            .envs(&env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = codevalanche_platform::spawn_background(&mut command)
            .map_err(|_| HOST_SPAWN_FAILED.to_owned())?;

        let written = child.stdin.take().and_then(|mut stdin| {
            // Dropping stdin closes it, which is what tells the host the request
            // is complete — it reads to EOF before it does anything.
            stdin.write_all(payload.as_bytes()).ok()
        });
        if written.is_none() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(HOST_WRITE_FAILED.to_owned());
        }

        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(HOST_RESPONSE_INVALID.to_owned());
        };
        let (sender, receiver) = std::sync::mpsc::channel();
        // Bounded at one byte past the cap so an oversized answer is DETECTED
        // rather than truncated into something that happens to parse.
        std::thread::spawn(move || {
            let mut buffer = Vec::new();
            let outcome = stdout
                .take(MAX_STDOUT_BYTES as u64 + 1)
                .read_to_end(&mut buffer);
            let _ = sender.send(outcome.map(|_| buffer));
        });

        let collected = match receiver.recv_timeout(self.config.timeout) {
            Ok(Ok(buffer)) if buffer.len() <= MAX_STDOUT_BYTES => buffer,
            Ok(Ok(_)) | Ok(Err(_)) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(HOST_RESPONSE_INVALID.to_owned());
            }
            Err(_) => {
                // The reader thread ends on its own once the killed child closes
                // stdout; its send into a dropped receiver is a no-op.
                let _ = child.kill();
                let _ = child.wait();
                return Err(HOST_TIMEOUT.to_owned());
            }
        };

        let status = child.wait().map_err(|_| HOST_RESPONSE_INVALID.to_owned())?;
        // The `.cjs` parses BEFORE it looks at the exit code, so a host that died
        // without printing is `host_response_invalid`, not a spawn failure.
        let envelope: Value = serde_json::from_slice(collected.as_slice().trim_ascii())
            .map_err(|_| HOST_RESPONSE_INVALID.to_owned())?;

        // Exit 2 is the host's own typed refusal; its code is forwarded verbatim
        // rather than flattened into a generic failure, because the reason a
        // reset was refused is the whole value of the answer.
        if status.code() == Some(2) && envelope.get("ok") == Some(&json!(false)) {
            if let Some(code) = envelope.get("code").and_then(Value::as_str) {
                return Err(code.to_owned());
            }
        }
        if status.code() != Some(0) || envelope.get("ok") != Some(&json!(true)) {
            return Err(HOST_RESPONSE_INVALID.to_owned());
        }
        Ok(envelope)
    }

    /// The answer shape per operation. A preview must carry a well-formed plan
    /// and an apply a well-formed report; anything else is an invalid response,
    /// never a partial success.
    fn read_envelope(operation: &str, envelope: &Value) -> Value {
        match operation {
            "preview" => match envelope.get("plan") {
                Some(plan) if is_reset_plan(plan) => json!({ "ok": true, "plan": plan }),
                _ => refusal(HOST_RESPONSE_INVALID),
            },
            "apply" => match envelope.get("report") {
                Some(report) if is_reset_report(report) => json!({ "ok": true, "report": report }),
                _ => refusal(HOST_RESPONSE_INVALID),
            },
            _ => refusal(HOST_RESPONSE_INVALID),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::{tempdir, TempDir};

    fn roots() -> SafeResetRoots {
        SafeResetRoots {
            state_root: PathBuf::from(if cfg!(windows) { "C:\\profile\\state" } else { "/profile/state" }),
            workspace_storage_root: PathBuf::from(if cfg!(windows) { "C:\\profile\\.creator-workspaces" } else { "/profile/.creator-workspaces" }),
            allowed_external_roots: vec![PathBuf::from(if cfg!(windows) { "C:\\Users\\owner" } else { "/external" })],
            legacy_settings: None,
        }
    }

    fn plan_id() -> String {
        "a".repeat(64)
    }

    fn preview_request() -> Value {
        json!({ "selectedProjectPaths": [] })
    }

    fn apply_request() -> Value {
        json!({ "selectedProjectPaths": [], "confirmedPlanId": plan_id() })
    }

    /// A config whose exe path is set but bogus: if a refusal that should have
    /// fired earlier does NOT fire, the call reaches the host check and reports
    /// `host_unavailable` instead, so the test can tell the two apart.
    fn authority_with_missing_host() -> SafeResetAuthorityImpl {
        SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(PathBuf::from("C:\\definitely\\not\\here.exe")),
            ..SafeResetConfig::unavailable(roots())
        })
    }

    /// A real file with the host's name and no valid executable image: enough to
    /// prove ordering (what runs BEFORE a spawn) without any deletion.
    fn staged_stand_in_host(directory: &TempDir) -> PathBuf {
        let staged = directory.path().join(executable_name());
        std::fs::write(&staged, b"not a real executable").expect("write");
        staged
    }

    #[test]
    fn native_root_validation_refuses_each_relative_root_without_weakening_selection_checks() {
        let directory = tempdir().expect("native fixture directory");
        let native = SafeResetRoots {
            state_root: directory.path().join("state"),
            workspace_storage_root: directory.path().join("workspaces"),
            allowed_external_roots: vec![directory.path().join("external")],
            legacy_settings: None,
        };
        assert!(compose_request("safeReset.preview", &preview_request(), &native).is_ok());
        let mut invalid = native.clone();
        invalid.state_root = PathBuf::from("relative-state");
        assert_eq!(compose_request("safeReset.preview", &preview_request(), &invalid), Err(INVALID_RESET_REQUEST));
        let mut invalid = native.clone();
        invalid.workspace_storage_root = PathBuf::from("relative-workspaces");
        assert_eq!(compose_request("safeReset.preview", &preview_request(), &invalid), Err(INVALID_RESET_REQUEST));
        let mut invalid = native.clone();
        invalid.allowed_external_roots = vec![PathBuf::from("relative-external")];
        assert_eq!(compose_request("safeReset.preview", &preview_request(), &invalid), Err(INVALID_RESET_REQUEST));
        assert_eq!(compose_request("safeReset.preview", &json!({"selectedProjectPaths": ["relative-project"]}), &native), Err(INVALID_SELECTION));
        assert_eq!(compose_request("safeReset.apply", &preview_request(), &native), Err(INVALID_CONFIRMATION));
    }

    #[cfg(not(windows))]
    #[test]
    fn native_path_identity_keeps_distinct_case_on_case_sensitive_platforms() {
        let paths = normalize_path_list(&[json!("/work/repo"), json!("/WORK/REPO")])
            .expect("absolute native paths");
        assert_eq!(paths, vec![PathBuf::from("/work/repo"), PathBuf::from("/WORK/REPO")]);
    }

    #[test]
    fn the_adapter_covers_both_safe_reset_methods() {
        assert_eq!(PATHS, ["safeReset.apply", "safeReset.preview"]);
    }

    // ── refusal paths, proven before anything destructive ──────────────────

    #[test]
    fn a_malformed_selection_is_refused_before_any_process_exists() {
        let authority = authority_with_missing_host();
        for hostile in [
            json!({}),
            json!({ "selectedProjectPaths": "C:\\work\\repo" }),
            json!({ "selectedProjectPaths": [12] }),
            json!({ "selectedProjectPaths": [null] }),
            // Relative paths never reach a host that deletes what it is told to.
            json!({ "selectedProjectPaths": ["work\\repo"] }),
            // Untrimmed is refused, not trimmed: a path the caller did not quite
            // send is not a path to delete against.
            json!({ "selectedProjectPaths": [" C:\\work\\repo"] }),
            json!({ "selectedProjectPaths": ["C:\\work\\repo "] }),
            json!({ "selectedProjectPaths":
                (0..501).map(|index| json!(format!("C:\\p{index}"))).collect::<Vec<_>>() }),
        ] {
            assert_eq!(
                authority.invoke("safeReset.preview", &hostile)["error"],
                json!(INVALID_SELECTION),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn apply_without_a_valid_confirmed_plan_id_never_reaches_the_host() {
        // The two-phase shape: apply is refused unless it carries the id a
        // preview produced. This adapter never invents one.
        let authority = authority_with_missing_host();
        let mut hostile = vec![preview_request()];
        for bad_id in [
            json!(""),
            json!("not-hex"),
            json!("A".repeat(64)), // uppercase hex is not the host's format
            json!("a".repeat(63)),
            json!("a".repeat(65)),
            json!(12),
            Value::Null,
        ] {
            hostile.push(json!({ "selectedProjectPaths": [], "confirmedPlanId": bad_id }));
        }
        for request in hostile {
            assert_eq!(
                authority.invoke("safeReset.apply", &request)["error"],
                json!(INVALID_CONFIRMATION),
                "accepted {request}"
            );
        }
    }

    #[test]
    fn a_bad_selection_and_a_bad_confirmation_are_different_refusals() {
        // The UI has to distinguish "I cannot read that path" from "that plan is
        // not the one you previewed"; collapsing them loses the actionable half.
        let authority = authority_with_missing_host();
        assert_eq!(
            authority.invoke(
                "safeReset.preview",
                &json!({ "selectedProjectPaths": ["nope"] })
            )["error"],
            json!(INVALID_SELECTION)
        );
        assert_eq!(
            authority.invoke("safeReset.apply", &preview_request())["error"],
            json!(INVALID_CONFIRMATION)
        );
    }

    #[test]
    fn the_confirmed_plan_id_is_passed_through_untouched() {
        let composed =
            compose_request("safeReset.apply", &apply_request(), &roots()).expect("apply");
        assert_eq!(
            composed.to_wire()["confirmedPlanId"].as_str(),
            Some(plan_id().as_str())
        );
        // Preview never carries one, even when the caller supplies it: an id on
        // a read-only operation is a confirmation nobody asked for.
        let mut request = preview_request();
        request["confirmedPlanId"] = json!(plan_id());
        let previewed = compose_request("safeReset.preview", &request, &roots()).expect("preview");
        assert!(previewed.to_wire().get("confirmedPlanId").is_none());
    }

    #[test]
    fn the_renderer_cannot_name_a_root_it_wants_deleted() {
        // The containment: roots come from the shell. A renderer that sends its
        // own `stateRoot` is ignored and the configured root is used.
        let hostile = json!({
            "selectedProjectPaths": [],
            "stateRoot": "C:\\Windows",
            "workspaceStorageRoot": "C:\\Users",
            "allowedExternalRoots": ["C:\\"],
            "legacySettingsPath": "C:\\Windows\\system.ini",
            "legacySettingsAllowedRoot": "C:\\Windows",
        });
        let wire = compose_request("safeReset.preview", &hostile, &roots())
            .expect("preview")
            .to_wire();
        assert_eq!(wire["request"]["stateRoot"], json!(if cfg!(windows) { "C:\\profile\\state" } else { "/profile/state" }));
        assert_eq!(
            wire["request"]["workspaceStorageRoot"],
            json!(if cfg!(windows) { "C:\\profile\\.creator-workspaces" } else { "/profile/.creator-workspaces" })
        );
        assert_eq!(
            wire["request"]["allowedExternalRoots"],
            json!([if cfg!(windows) { "C:\\Users\\owner" } else { "/external" }])
        );
        assert!(wire["request"].get("legacySettingsPath").is_none());
    }

    #[test]
    fn the_legacy_pair_travels_together_or_not_at_all() {
        let mut with_legacy = roots();
        with_legacy.legacy_settings = Some((
            PathBuf::from(if cfg!(windows) { "C:\\Users\\owner\\AppData\\Local\\CodevalancheDesktop\\settings.json" } else { "/legacy/settings.json" }),
            PathBuf::from(if cfg!(windows) { "C:\\Users\\owner\\AppData\\Local" } else { "/legacy" }),
        ));
        let request = compose_request("safeReset.preview", &preview_request(), &with_legacy)
            .expect("preview")
            .to_wire();
        assert!(request["request"].get("legacySettingsPath").is_some());
        assert!(request["request"]
            .get("legacySettingsAllowedRoot")
            .is_some());

        // Neither key appears when the shell has no legacy file. The type makes
        // the half-configured case unrepresentable, which is the point.
        let without = compose_request("safeReset.preview", &preview_request(), &roots())
            .expect("preview")
            .to_wire();
        assert!(without["request"]
            .get("legacySettingsAllowedRoot")
            .is_none());
    }

    #[test]
    fn a_misconfigured_shell_root_refuses_rather_than_sending_a_loose_path() {
        let mut relative = roots();
        relative.state_root = PathBuf::from("state");
        assert_eq!(
            compose_request("safeReset.preview", &preview_request(), &relative),
            Err(INVALID_RESET_REQUEST)
        );
        let mut relative_external = roots();
        relative_external.allowed_external_roots = vec![PathBuf::from("..\\elsewhere")];
        assert_eq!(
            compose_request("safeReset.preview", &preview_request(), &relative_external),
            Err(INVALID_RESET_REQUEST)
        );
    }

    #[test]
    fn the_wire_envelope_carries_exactly_the_declared_camel_case_keys() {
        // Both host structs use `deny_unknown_fields`, so one stray key fails
        // the whole request. The key SET is the contract: the host parses into
        // structs and its plan id hashes its own parsed fields, never these
        // bytes, so key order on the wire is irrelevant (and follows serde_json
        // `preserve_order`, which the FN lots turn on for the shell).
        fn keys(value: &Value) -> Vec<&str> {
            let mut keys = value.as_object().expect("object").keys().map(String::as_str).collect::<Vec<_>>();
            keys.sort_unstable();
            keys
        }
        let wire = compose_request("safeReset.preview", &preview_request(), &roots())
            .expect("preview")
            .to_wire();
        assert_eq!(keys(&wire), ["operation", "request"]);
        assert_eq!(wire["operation"], json!("preview"));
        assert_eq!(
            keys(&wire["request"]),
            [
                "allowedExternalRoots",
                "selectedProjectPaths",
                "stateRoot",
                "workspaceStorageRoot"
            ]
        );
        let apply = compose_request("safeReset.apply", &apply_request(), &roots())
            .expect("apply")
            .to_wire();
        assert_eq!(keys(&apply), ["confirmedPlanId", "operation", "request"]);
    }

    #[test]
    fn duplicate_paths_collapse_and_traversal_is_resolved_away() {
        let request = if cfg!(windows) {
            json!({ "selectedProjectPaths": [
                "C:\\work\\repo",
                "C:\\work\\other\\..\\repo",
                "C:\\WORK\\REPO",
                "C:\\work\\second",
            ]})
        } else {
            json!({ "selectedProjectPaths": [
                "/work/repo",
                "/work/other/../repo",
                "/work/repo",
                "/work/second",
            ]})
        };
        let paths = compose_request("safeReset.preview", &request, &roots())
            .expect("preview")
            .to_wire()["request"]["selectedProjectPaths"]
            .as_array()
            .expect("paths")
            .clone();
        assert_eq!(paths.len(), 2, "duplicates did not collapse: {paths:?}");
        assert_eq!(paths[0], json!(if cfg!(windows) { "C:\\work\\repo" } else { "/work/repo" }));
    }

    #[test]
    fn an_unstaged_or_wrongly_named_host_is_unavailable_not_spawned() {
        let directory = tempdir().expect("tempdir");
        let unconfigured = SafeResetAuthorityImpl::new(SafeResetConfig::unavailable(roots()));
        assert_eq!(
            unconfigured.invoke("safeReset.preview", &preview_request())["error"],
            json!(HOST_UNAVAILABLE)
        );

        // A real file with the WRONG basename is not the host.
        let impostor = directory.path().join("something-else.exe");
        std::fs::write(&impostor, b"not the host").expect("write");
        assert!(verify_executable(&impostor).is_none());

        // A directory named like the host is not a regular file.
        let masquerade = directory.path().join(executable_name());
        std::fs::create_dir_all(&masquerade).expect("mkdir");
        assert!(verify_executable(&masquerade).is_none());

        // A relative path is refused before the filesystem is touched.
        assert!(verify_executable(Path::new(executable_name())).is_none());
        // And one that does not exist at all.
        assert!(
            verify_executable(&directory.path().join("absent").join(executable_name())).is_none()
        );
    }

    #[test]
    fn a_correctly_named_regular_file_verifies_and_keeps_its_configured_path() {
        let directory = tempdir().expect("tempdir");
        let staged = staged_stand_in_host(&directory);
        let verified = verify_executable(&staged).expect("a regular file verifies");
        assert_eq!(path_identity(&verified), path_identity(&staged));
    }

    #[test]
    fn the_host_environment_is_an_allow_list_read_case_insensitively() {
        let source: BTreeMap<String, String> = [
            // Git Bash spells it SYSTEMROOT; PowerShell spells it SystemRoot.
            ("SYSTEMROOT", "C:\\Windows"),
            ("TEMP", "C:\\Temp"),
            ("ANTHROPIC_API_KEY", "sk-must-not-cross"),
            ("PATH", "C:\\Windows"),
            ("TMP", ""),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
        let env = build_host_env(&source);

        if cfg!(windows) {
            // Found despite the casing, and re-emitted under the canonical name.
            assert_eq!(
                env.get("SystemRoot").map(String::as_str),
                Some("C:\\Windows")
            );
            assert_eq!(env.get("TEMP").map(String::as_str), Some("C:\\Temp"));
            // An empty value is not passed through as a name that exists.
            assert!(!env.contains_key("TMP"));
            assert_eq!(env.len(), 2);
        }
        // Nothing outside the allow-list, credentials least of all.
        assert!(!env.contains_key("ANTHROPIC_API_KEY"));
        assert!(!env.contains_key("PATH"));
        assert!(!format!("{env:?}").contains("sk-must-not-cross"));
    }

    #[test]
    fn a_response_that_is_not_a_well_formed_plan_or_report_is_refused() {
        let good_plan = json!({
            "schemaVersion": 1, "planId": plan_id(),
            "targets": [], "preserved": [], "refused": []
        });
        assert_eq!(
            SafeResetAuthorityImpl::read_envelope("preview", &json!({ "plan": good_plan }))["ok"],
            json!(true)
        );
        for hostile in [
            json!({}),
            json!({ "plan": {} }),
            // A report is not a plan: the preview channel must not return one.
            json!({ "report": { "schemaVersion": 1, "planId": plan_id(), "completed": true,
                                "removed": [], "preserved": [], "refused": [] } }),
            json!({ "plan": { "schemaVersion": 2, "planId": plan_id(),
                              "targets": [], "preserved": [], "refused": [] } }),
            json!({ "plan": { "schemaVersion": 1, "planId": "short",
                              "targets": [], "preserved": [], "refused": [] } }),
            json!({ "plan": { "schemaVersion": 1, "planId": plan_id(),
                              "preserved": [], "refused": [] } }),
        ] {
            assert_eq!(
                SafeResetAuthorityImpl::read_envelope("preview", &hostile)["error"],
                json!(HOST_RESPONSE_INVALID),
                "accepted {hostile}"
            );
        }
        // A report missing `completed` is not a report: without it nobody knows
        // whether the deletion finished.
        assert_eq!(
            SafeResetAuthorityImpl::read_envelope(
                "apply",
                &json!({ "report": { "schemaVersion": 1, "planId": plan_id(),
                                     "removed": [], "preserved": [], "refused": [] } })
            )["error"],
            json!(HOST_RESPONSE_INVALID)
        );
    }

    // ── the shutdown hook, which guards the destructive path ───────────────

    #[test]
    fn a_failed_shutdown_refuses_the_apply_and_never_spawns_the_host() {
        // Deleting state out from under a live sidecar is how a reset becomes a
        // corruption, so a shutdown failure has to stop the apply.
        let directory = tempdir().expect("tempdir");
        let attempts = Arc::new(AtomicUsize::new(0));
        let counter = attempts.clone();
        let authority = SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(staged_stand_in_host(&directory)),
            before_apply: Arc::new(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                Err(ShutdownRefused)
            }),
            ..SafeResetConfig::unavailable(roots())
        });
        assert_eq!(
            authority.invoke("safeReset.apply", &apply_request())["error"],
            json!(SHUTDOWN_FAILED)
        );
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_preview_never_runs_the_shutdown_hook() {
        // Preview is read-only. Stopping the sidecar to answer it would make a
        // harmless question destructive to the session.
        let directory = tempdir().expect("tempdir");
        let attempts = Arc::new(AtomicUsize::new(0));
        let counter = attempts.clone();
        let authority = SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(staged_stand_in_host(&directory)),
            before_apply: Arc::new(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
            ..SafeResetConfig::unavailable(roots())
        });
        let answer = authority.invoke("safeReset.preview", &preview_request());
        assert_eq!(answer["ok"], json!(false), "the stand-in host answered");
        assert_eq!(attempts.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_refused_apply_never_reports_itself_as_applied() {
        // `onApplied` quits the app in the product. Firing it for an apply that
        // did not complete would close the window over a half-done reset.
        let directory = tempdir().expect("tempdir");
        let applied = Arc::new(AtomicUsize::new(0));
        let counter = applied.clone();
        let authority = SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(staged_stand_in_host(&directory)),
            timeout: Duration::from_secs(10),
            on_applied: Arc::new(move |_report| {
                counter.fetch_add(1, Ordering::SeqCst);
            }),
            ..SafeResetConfig::unavailable(roots())
        });
        assert_eq!(
            authority.invoke("safeReset.apply", &apply_request())["ok"],
            json!(false)
        );
        assert_eq!(applied.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_host_that_cannot_run_is_a_typed_refusal_not_a_hang() {
        // The stand-in is a real file with the right name and no valid image, so
        // this exercises the spawn/response failure path end to end.
        let directory = tempdir().expect("tempdir");
        let authority = SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(staged_stand_in_host(&directory)),
            timeout: Duration::from_secs(10),
            ..SafeResetConfig::unavailable(roots())
        });
        let answer = authority.invoke("safeReset.preview", &preview_request());
        assert_eq!(answer["ok"], json!(false));
        let code = answer["error"].as_str().expect("a code");
        assert!(
            [HOST_SPAWN_FAILED, HOST_RESPONSE_INVALID, HOST_WRITE_FAILED].contains(&code),
            "unexpected refusal {code}"
        );
    }

    // ── the happy path, against the REAL host and a disposable directory ────

    /// LIVE. Runs the real `codevalanche-safe-reset-host.exe` against a throwaway
    /// profile built for this test. **Never a real profile on this machine** —
    /// every root is inside a `tempdir` that is removed when the test ends.
    ///
    /// Point `CODEVALANCHE_SAFE_RESET_HOST_EXE` at the staged binary. Without it
    /// this asserts the unavailable refusal rather than silently skipping.
    #[test]
    fn a_real_preview_runs_against_a_disposable_profile() {
        let directory = tempdir().expect("tempdir");
        let state_root = directory.path().join("state");
        // Nested, not adjacent. The live host refuses
        // `workspace_storage_outside_state_root`, and production satisfies that
        // by putting the workspaces at `<userData>/.creator-workspaces`.
        let workspace_root = state_root.join(".creator-workspaces");
        std::fs::create_dir_all(&workspace_root).expect("workspace root");
        // Something recognisable for the plan to find, and for the assertions
        // below to prove was never removed.
        let witness = state_root.join("Preferences");
        std::fs::write(&witness, b"{}").expect("witness");

        let disposable = SafeResetRoots {
            state_root: state_root.clone(),
            workspace_storage_root: workspace_root,
            allowed_external_roots: vec![directory.path().to_path_buf()],
            legacy_settings: None,
        };

        let Ok(exe) = std::env::var("CODEVALANCHE_SAFE_RESET_HOST_EXE") else {
            let authority = SafeResetAuthorityImpl::new(SafeResetConfig::unavailable(disposable));
            assert_eq!(
                authority.invoke("safeReset.preview", &preview_request())["error"],
                json!(HOST_UNAVAILABLE)
            );
            return;
        };
        let authority = SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(PathBuf::from(exe)),
            ..SafeResetConfig::unavailable(disposable)
        });

        let answer = authority.invoke("safeReset.preview", &preview_request());
        assert_eq!(
            answer["ok"],
            json!(true),
            "the live preview failed: {answer}"
        );
        assert!(
            is_reset_plan(&answer["plan"]),
            "the host returned a malformed plan: {}",
            answer["plan"]
        );

        // A preview is read-only by contract.
        assert!(witness.exists(), "preview removed a file");

        // An apply carrying a plan id the host never issued must be refused BY
        // THE HOST. The adapter passes the id through untouched, so this
        // exercises the binding itself rather than the adapter's own validation.
        let forged = json!({ "selectedProjectPaths": [], "confirmedPlanId": "b".repeat(64) });
        let refused = authority.invoke("safeReset.apply", &forged);
        assert_eq!(
            refused["ok"],
            json!(false),
            "the host accepted a plan id it never issued: {refused}"
        );
        // The host's own reason, forwarded verbatim through exit code 2 rather
        // than flattened into a generic failure. `plan_confirmation_mismatch` is
        // the host's word for it, not this adapter's.
        assert_eq!(refused["error"], json!("plan_confirmation_mismatch"));
        assert!(witness.exists(), "a refused apply still deleted a file");
    }

    /// LIVE AND DESTRUCTIVE — deliberately, against a directory this test
    /// creates and destroys. **Never a real profile on this machine**: the host
    /// only ever removes inside `stateRoot`, `workspaceStorageRoot` and
    /// `allowedExternalRoots`, and all three are inside this `tempdir`.
    ///
    /// This is the one proof that the two-phase flow works end to end rather
    /// than merely refusing correctly: preview, carry the host's OWN plan id
    /// back, and watch the named file actually go away.
    #[test]
    fn a_real_apply_completes_the_plan_it_was_given_and_nothing_else() {
        let Ok(exe) = std::env::var("CODEVALANCHE_SAFE_RESET_HOST_EXE") else {
            return;
        };
        let directory = tempdir().expect("tempdir");
        let state_root = directory.path().join("state");
        let workspace_root = state_root.join(".creator-workspaces");
        std::fs::create_dir_all(&workspace_root).expect("workspace root");
        let doomed = state_root.join("Preferences");
        std::fs::write(&doomed, b"{}").expect("doomed");
        // A file OUTSIDE every configured root. Nothing in this plan may touch
        // it, and the assertion below is the point of creating it.
        let bystander = directory.path().join("bystander.txt");
        std::fs::write(&bystander, b"untouched").expect("bystander");

        let shutdowns = Arc::new(AtomicUsize::new(0));
        let applied = Arc::new(AtomicUsize::new(0));
        let shutdown_counter = shutdowns.clone();
        let applied_counter = applied.clone();
        let authority = SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(PathBuf::from(exe)),
            before_apply: Arc::new(move || {
                shutdown_counter.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
            on_applied: Arc::new(move |report: &Value| {
                assert_eq!(report["completed"], json!(true));
                applied_counter.fetch_add(1, Ordering::SeqCst);
            }),
            ..SafeResetConfig::unavailable(SafeResetRoots {
                state_root: state_root.clone(),
                workspace_storage_root: workspace_root,
                // Scoped to the disposable directory, so the widest root the
                // host is allowed to consider is still inside the tempdir.
                allowed_external_roots: vec![directory.path().to_path_buf()],
                legacy_settings: None,
            })
        });

        let preview = authority.invoke("safeReset.preview", &preview_request());
        assert_eq!(preview["ok"], json!(true), "preview failed: {preview}");
        let plan_id = preview["plan"]["planId"]
            .as_str()
            .expect("planId")
            .to_owned();
        assert!(
            doomed.exists(),
            "preview deleted the file it only described"
        );

        // The host's own id, carried back untouched. This adapter never derived it.
        let applied_answer = authority.invoke(
            "safeReset.apply",
            &json!({ "selectedProjectPaths": [], "confirmedPlanId": plan_id }),
        );
        assert_eq!(
            applied_answer["ok"],
            json!(true),
            "apply failed: {applied_answer}"
        );
        let report = &applied_answer["report"];
        assert_eq!(report["completed"], json!(true));
        // The report is for the plan that was confirmed, which is the invariant
        // the command adapter re-checks on the way out.
        assert_eq!(
            report["planId"].as_str(),
            preview["plan"]["planId"].as_str()
        );
        assert!(
            !doomed.exists(),
            "apply reported completion but the file is still there"
        );
        assert!(
            bystander.exists(),
            "the apply removed a file outside the plan"
        );
        assert_eq!(shutdowns.load(Ordering::SeqCst), 1, "shutdown hook count");
        assert_eq!(applied.load(Ordering::SeqCst), 1, "applied hook count");

        // Replaying the SAME id after the state changed must not delete again:
        // the id is bound to the plan the host computed for that state.
        let replayed = authority.invoke(
            "safeReset.apply",
            &json!({ "selectedProjectPaths": [],
                     "confirmedPlanId": preview["plan"]["planId"].clone() }),
        );
        assert_eq!(
            replayed["ok"],
            json!(false),
            "a stale plan id was accepted a second time: {replayed}"
        );
        assert_eq!(
            applied.load(Ordering::SeqCst),
            1,
            "applied fired on a refusal"
        );
    }
}

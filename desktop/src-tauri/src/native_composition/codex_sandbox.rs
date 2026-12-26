//! FN-7 L7a: Codex's own elevated Windows sandbox, natively
//! (`lib/desktop/codexCliWindowsElevatedSandbox.ts` and
//! `app/api/codevalanche-desktop/codex/windows-sandbox/route.ts`).
//!
//! - Settings' route: FN-7's `local_host::sandbox` domain bound over
//!   [`CodexSandbox`]: the person's own Codex (FN-2's trusted runtime, the
//!   harness environment over the safe OS environment, the application's
//!   Codex home and data directory) and an uninitialized `app-server --stdio` metadata
//!   session over the existing Codex adapter, launched through the process
//!   helper (hidden, contained). Off Windows the person has no such sandbox:
//!   `{ok:true,supported:false}` and 409 `unsupported_platform`, as in Node.
//! - The run half (`resolveCodexRunWindowsElevatedSandbox`): a native Codex
//!   run's thread config carries `windows.sandbox = "elevated"` when the
//!   run's Codex home selects it and Codex says that setup is `ready`. The answer is remembered
//!   until the binary, the config or a setup file changes; a successful or
//!   refused setup forgets it.
use codevalanche_ai_connections::accounts::{codex_home, process};
use codevalanche_ai_connections::connections_runtime::RuntimeAuthority;
use codevalanche_desktop_domain_api::local_host::sandbox::{
    MetadataBinding, MetadataSession, MetadataSessionFactory, Notification, PersonalCodexBinding, SandboxCacheInvalidator,
    SandboxDomain, SessionOptions, SessionPurpose,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[cfg(all(test, windows))]
#[path = "codex_sandbox_junction.rs"]
mod junction;

/// The thread config native Codex reads for its Windows sandbox mode.
pub fn elevated_thread_config() -> Value {
    json!({"windows.sandbox": "elevated"})
}
/// The two per-home folders a completed elevated setup leaves behind.
#[cfg(all(test, unix))]
const STATE_DIRS: [&str; 2] = [".sandbox", ".sandbox-secrets"];
const SETUP_FILES: [[&str; 2]; 2] = [[".sandbox", "setup_marker.json"], [".sandbox-secrets", "sandbox_users.json"]];

// ------------------------------------------------------------ the session

/// FN-7's metadata session over the Codex adapter's metadata protocol
/// (`Session::spawn_metadata`: only the metadata methods, `initialized`
/// only). Notifications queue from the process's first line, so a
/// `setupCompleted` sent before the `setupStart` answer is kept.
pub struct AdapterSession {
    session: codevalanche_codex_adapter::Session,
    deadline: Instant,
}
impl AdapterSession {
    fn remaining(&self, deadline: Instant) -> Result<std::time::Duration, String> {
        let remaining = deadline.min(self.deadline).saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("metadata_timeout".into());
        }
        Ok(remaining)
    }
}
impl MetadataSession for AdapterSession {
    fn request(&mut self, method: &str, params: Option<Value>, deadline: Instant) -> Result<Value, String> {
        let remaining = self.remaining(deadline)?;
        // No params is no `params` key, as `JSON.stringify` writes `undefined`.
        self.session.request(method, params.unwrap_or(Value::Null), Some(remaining)).map_err(|error| error.code)
    }
    fn notify(&mut self, method: &str, _params: Option<Value>) -> Result<(), String> {
        self.session.notify(method).map_err(|error| error.code)
    }
    fn next_notification(&mut self, deadline: Instant) -> Result<Notification, String> {
        loop {
            let remaining = self.remaining(deadline)?;
            let event = self.session.next_event(Some(remaining)).map_err(|error| error.code)?;
            match event["kind"].as_str() {
                Some("notification") => {
                    return Ok(Notification {
                        method: event["method"].as_str().unwrap_or("").into(),
                        params: event["params"].clone(),
                    })
                }
                Some("fatal") => return Err(event["code"].as_str().unwrap_or("process_failed").into()),
                // A server request has no answerer in a metadata session.
                _ => continue,
            }
        }
    }
    fn dispose(&mut self) {
        let _ = self.session.dispose();
    }
}

/// Opens metadata sessions through the process helper. `verify` re-checks the
/// trusted runtime at spawn and returns the file leases held through it.
pub struct AdapterSessions {
    pub helper: PathBuf,
    pub verify: Box<dyn Fn(&MetadataBinding) -> Result<Vec<std::fs::File>, String> + Send + Sync>,
}
impl MetadataSessionFactory for AdapterSessions {
    fn open(&self, options: SessionOptions) -> Result<Box<dyn MetadataSession>, String> {
        if options.purpose != SessionPurpose::Metadata || options.install_apply_patch_shim {
            return Err("forbidden_message".into());
        }
        if Instant::now() >= options.deadline {
            return Err("metadata_timeout".into());
        }
        let leases = (self.verify)(&options.binding)?;
        let launch = codevalanche_agent_process::Launch {
            helper: self.helper.clone(),
            executable: options.binding.executable,
            args: vec!["app-server".into(), "--stdio".into()],
            cwd: options.binding.cwd,
            env: options.binding.env,
        };
        let session = codevalanche_codex_adapter::Session::spawn_metadata(launch).map_err(|error| error.code)?;
        drop(leases);
        Ok(Box::new(AdapterSession { session, deadline: options.deadline }))
    }
}

// ------------------------------------------------------------ the person's Codex

/// `createSafeCodevalancheDesktopCodexCliExecutionEnv` then the metadata
/// session's `createCodevalancheHarnessEnvironment`: the safe OS environment,
/// then the harness policy over it (our own names and app-provided keys out).
pub fn metadata_environment(ctx: &codevalanche_ai_connections::Context) -> BTreeMap<String, String> {
    use codevalanche_ai_connections::accounts::environment;
    let mut scoped = ctx.clone();
    scoped.env = environment::safe_os_environment(ctx);
    environment::harness_environment(&scoped)
}

fn ai_context(values: &BTreeMap<String, String>) -> Result<codevalanche_ai_connections::Context, String> {
    let map = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let owner = crate::native_route_extensions::ai_connections::prepare(&map).ok_or("ai_connections_unavailable")?;
    Ok(owner.snapshot().context)
}

fn settings_binding(
    ctx: &codevalanche_ai_connections::Context,
    executable: PathBuf,
) -> Result<MetadataBinding, String> {
    let home = process::codex_account_home(ctx, None);
    metadata_binding(ctx, executable, &home, ctx.user_data.clone())
}

fn api_key_settings_binding(
    ctx: &codevalanche_ai_connections::Context,
    executable: PathBuf,
    authority: &RuntimeAuthority,
    connection_id: &str,
    prepare: bool,
) -> Result<MetadataBinding, String> {
    let home = codevalanche_agent_runtime::provider_routes::managed::codex_api_key_settings_home(
        ctx, authority, connection_id, prepare,
    ).map_err(|error| error.code)?;
    metadata_binding(ctx, executable, &home, ctx.user_data.clone())
}

fn metadata_binding(
    ctx: &codevalanche_ai_connections::Context,
    executable: PathBuf,
    home: &Path,
    cwd: PathBuf,
) -> Result<MetadataBinding, String> {
    let home = process::prepare_codex_auxiliary_home(&ctx.user_data, home)?;
    let mut env = metadata_environment(ctx);
    codex_home::set_write_home(&mut env, &home)?;
    Ok(MetadataBinding { executable, cwd, env })
}

/// The live owner: the person's Codex from FN-2's owner over these values.
pub struct CodexSandbox {
    values: BTreeMap<String, String>,
}
impl CodexSandbox {
    pub fn new(values: BTreeMap<String, String>) -> Self {
        Self { values }
    }
    fn sessions(&self) -> AdapterSessions {
        let values = self.values.clone();
        AdapterSessions {
            helper: super::agents_owners_plans::helper_path(),
            verify: Box::new(move |binding| {
                let ctx = ai_context(&values)?;
                let trusted = codevalanche_ai_connections::qualification::resolve_trusted_codex(&ctx)?;
                if trusted.path != binding.executable {
                    return Err("native_cli_identity_mismatch".into());
                }
                let home = binding.env.get("CODEX_HOME").ok_or("codex_home_unavailable")?;
                process::validate_codex_auxiliary_home(&ctx.user_data, Path::new(home))?;
                Ok(trusted.leases)
            }),
        }
    }
}
impl PersonalCodexBinding for CodexSandbox {
    fn bind(&self) -> Result<Option<MetadataBinding>, String> {
        if !cfg!(windows) {
            return Ok(None);
        }
        let ctx = ai_context(&self.values)?;
        let Ok(trusted) = codevalanche_ai_connections::qualification::resolve_trusted_codex(&ctx) else {
            return Ok(None);
        };
        settings_binding(&ctx, trusted.path).map(Some)
    }

    fn bind_api_key(&self, connection_id: &str, prepare: bool) -> Result<Option<MetadataBinding>, String> {
        if !cfg!(windows) {
            return Ok(None);
        }
        let ctx = ai_context(&self.values)?;
        let Ok(trusted) = codevalanche_ai_connections::qualification::resolve_trusted_codex(&ctx) else {
            return Ok(None);
        };
        api_key_settings_binding(&ctx, trusted.path, &RuntimeAuthority::shared(), connection_id, prepare).map(Some)
    }
}
impl MetadataSessionFactory for CodexSandbox {
    fn open(&self, options: SessionOptions) -> Result<Box<dyn MetadataSession>, String> {
        self.sessions().open(options)
    }
}
impl SandboxCacheInvalidator for CodexSandbox {
    fn invalidate(&self) {
        PROBES.reset();
    }
}

/// FN-7's sandbox ports over the live owner.
pub fn ports(values: BTreeMap<String, String>) -> crate::fn7_host::SandboxPorts {
    let owner = Arc::new(CodexSandbox::new(values));
    crate::fn7_host::SandboxPorts { binding: owner.clone(), sessions: owner.clone(), cache: owner }
}

// ------------------------------------------------------------ the run half

/// `fileStamp`: size and modification time, or `absent`.
pub fn file_stamp(path: &Path) -> String {
    match std::fs::metadata(path) {
        Ok(info) => {
            let modified = info
                .modified()
                .ok()
                .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |at| at.as_nanos());
            format!("{}:{modified}", info.len())
        }
        Err(_) => "absent".into(),
    }
}

/// The remembered answers of `probeCodevalancheCodexWindowsElevatedSandbox`.
#[derive(Default)]
pub struct ProbeCache {
    entries: Mutex<HashMap<String, Arc<Mutex<Option<bool>>>>>,
}
impl ProbeCache {
    /// Does this person's Codex use its elevated sandbox, and is it set up?
    /// No setup file means no spawn. One read per key at a time; a failed
    /// read answers no and is not remembered.
    pub fn probe(&self, executable: &Path, sha256: &str, home: &Path, read: &dyn Fn() -> Result<bool, String>) -> bool {
        let mut files = vec![executable.to_path_buf(), home.join("config.toml")];
        files.extend(SETUP_FILES.iter().map(|[dir, file]| home.join(dir).join(file)));
        let stamps: Vec<String> = files.iter().map(|file| file_stamp(file)).collect();
        if stamps[2..].iter().any(|stamp| stamp == "absent") {
            return false;
        }
        let home = std::path::absolute(home).unwrap_or_else(|_| home.to_path_buf());
        let key = json!([executable, sha256, home, stamps]).to_string();
        let slot = {
            let Ok(mut entries) = self.entries.lock() else { return false };
            entries.entry(key.clone()).or_default().clone()
        };
        let Ok(mut answer) = slot.lock() else { return false };
        if let Some(ready) = *answer {
            return ready;
        }
        match read() {
            Ok(ready) => {
                *answer = Some(ready);
                ready
            }
            Err(_) => {
                if let Ok(mut entries) = self.entries.lock() {
                    entries.remove(&key);
                }
                false
            }
        }
    }
    /// `resetCodevalancheCodexWindowsElevatedSandboxProbeCache`.
    pub fn reset(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.clear();
        }
    }
}
static PROBES: std::sync::LazyLock<ProbeCache> = std::sync::LazyLock::new(ProbeCache::default);

/// A run uses the readiness reported by Codex for its own home.
pub fn resolve_thread_config(
    permission: Option<&str>,
    windows: bool,
    run_home: &Path,
    probe: &dyn Fn(&Path) -> Result<bool, String>,
) -> Option<Value> {
    if permission == Some(":danger-full-access") || !windows {
        return None;
    }
    probe(run_home).unwrap_or(false).then(elevated_thread_config)
}

/// Codex's status of one home, as Settings reads it: `state == "ready"`.
fn status_ready(binding: MetadataBinding, sessions: &AdapterSessions) -> Result<bool, String> {
    struct Fixed(Mutex<Option<MetadataBinding>>);
    impl PersonalCodexBinding for Fixed {
        fn bind(&self) -> Result<Option<MetadataBinding>, String> {
            Ok(self.0.lock().map_err(|_| "binding_poisoned")?.take())
        }
    }
    struct Keep;
    impl SandboxCacheInvalidator for Keep {
        fn invalidate(&self) {}
    }
    let fixed = Fixed(Mutex::new(Some(binding)));
    let version = super::agents_owners_plans::client_version();
    let reply = SandboxDomain { binding: &fixed, factory: sessions, cache: &Keep, client_version: &version }.get();
    let body: Value = serde_json::from_slice(reply.body_bytes()).map_err(|_| "status_unavailable")?;
    if body["ok"] != true {
        return Err("status_unavailable".into());
    }
    Ok(body["status"]["state"] == "ready")
}

static RUN_VALUES: Mutex<Option<BTreeMap<String, String>>> = Mutex::new(None);

/// The values the run half reads the person's Codex from (`plans`).
pub fn configure(values: &BTreeMap<String, String>) {
    if let Ok(mut slot) = RUN_VALUES.lock() {
        *slot = Some(values.clone());
    }
}

/// Same reservation, same planning call only. Recheck authority before the
/// independent auxiliary scan below. Process launch still validates its own home.
pub(super) fn plan_home(
    model: &dyn codevalanche_agent_runtime::ports::ModelReservation, resolved: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(home) = resolved {
        model.assert_current().ok()?;
        return Some(home);
    }
    let env = model.planned_launch(&[]).ok()?.environment;
    codex_home::env_home(&env).map(PathBuf::from)
}

/// `resolveCodexRunWindowsElevatedSandbox` for a native Codex run: `{}` off
/// Windows or when the run's own Codex home is unavailable or not ready.
pub fn run_thread_config(permission: Option<&str>, run_home: impl FnOnce() -> Option<PathBuf>, _generated: bool, workspace_root: &Path) -> Value {
    if permission == Some(":danger-full-access") || !cfg!(windows) {
        return json!({});
    }
    let Some(values) = RUN_VALUES.lock().ok().and_then(|slot| slot.clone()) else { return json!({}) };
    let Ok(ctx) = ai_context(&values) else { return json!({}) };
    let Some(home) = run_home() else { return json!({}) };
    // The admission checked the home file by file; the status CLI below and the
    // run itself check it again before they start in it.
    let Ok(run_home) = process::codex_auxiliary_home_path(&ctx.user_data, &home) else {
        return json!({});
    };
    let Ok(trusted) = codevalanche_ai_connections::qualification::resolve_trusted_codex(&ctx) else { return json!({}) };
    let sessions = CodexSandbox::new(values).sessions();
    let probe = |home: &Path| -> Result<bool, String> {
        Ok(PROBES.probe(&trusted.path, &trusted.sha256, home, &|| {
            let binding = metadata_binding(&ctx, trusted.path.clone(), home, workspace_root.to_path_buf())?;
            status_ready(binding, &sessions)
        }))
    };
    resolve_thread_config(permission, true, &run_home, &probe).unwrap_or_else(|| json!({}))
}

#[cfg(test)]
#[path = "codex_sandbox_tests.rs"]
mod tests;

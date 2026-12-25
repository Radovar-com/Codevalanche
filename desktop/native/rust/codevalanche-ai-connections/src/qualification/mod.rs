//! Shared qualification wire protocol and CLI replacement lease.
use crate::{storage, Context, Request, Response};
use rand::RngCore;
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs,
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex},
};

const LEASE_SCHEMA: &str = "codevalanche.cli-update.lease@1";
pub fn cli(value: &str) -> bool {
    ["codex", "claude", "gemini", "kimi"].contains(&value)
}

/// The admitted caller supplies the same live agent owner used for execution.
/// An absent observation is an error, never a false idle answer.
pub trait CliActivity: Send + Sync {
    fn in_use(&self, ctx: &Context, cli: &str) -> Result<bool, String>;
    fn in_use_for_update(&self, ctx: &Context, cli: &str) -> Result<bool, String> {
        self.in_use(ctx, cli)
    }

    /// Called only by the pack owner inside the exclusive Codex swap hold.
    fn release_idle_codex(&self, ctx: &Context) -> Result<(), String> {
        if self.in_use(ctx, "codex")? {
            return Err("cli_update_cli_in_use".into());
        }
        Ok(())
    }
}

// Leases belong to the desktop process. Recreating the service must neither
// end a lease nor prevent its new instance from releasing the same lease id.
static LEASE_OWNERS: Mutex<std::collections::BTreeMap<PathBuf, (String, fs::File)>> =
    Mutex::new(std::collections::BTreeMap::new());

pub struct UpdateLeaseGate {
    lock: Mutex<()>,
    holds: Mutex<BTreeSet<(PathBuf, String)>>,
}
impl Default for UpdateLeaseGate {
    fn default() -> Self {
        Self::new()
    }
}
impl UpdateLeaseGate {
    pub const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(15 * 60);

    pub fn new() -> Self {
        Self {
            lock: Mutex::new(()),
            holds: Mutex::new(BTreeSet::new()),
        }
    }
    pub fn shared() -> Arc<Self> {
        static GATE: std::sync::OnceLock<Arc<UpdateLeaseGate>> = std::sync::OnceLock::new();
        Arc::clone(GATE.get_or_init(|| Arc::new(Self::new())))
    }
    fn path(ctx: &Context, cli_id: &str) -> Result<PathBuf, String> {
        if !cli(cli_id) {
            return Err("cli_update_cli_invalid".into());
        }
        Ok(ctx
            .user_data
            .join("harnesses")
            .join("update-leases")
            .join(format!("{cli_id}.json")))
    }
    pub fn acquire(&self, ctx: &Context, cli_id: &str, in_use: bool) -> Result<String, String> {
        let _guard = self.lock.lock().map_err(|_| "cli_update_lease_invalid")?;
        if in_use {
            return Err("cli_update_cli_in_use".into());
        }
        let path = Self::path(ctx, cli_id)?;
        if self
            .holds
            .lock()
            .map_err(|_| "cli_update_active_state_unknown")?
            .contains(&(ctx.user_data.clone(), cli_id.into()))
        {
            return Err("cli_update_busy".into());
        }
        // Validate every existing ancestor and the leaf through the shared no-alias reader.
        let mut owners = LEASE_OWNERS.lock().map_err(|_| "cli_update_active_state_unknown")?;
        if owners.contains_key(&path) || self.lease_blocks(ctx, cli_id, true)? {
            return Err("cli_update_busy".into());
        }
        let parent = path.parent().unwrap();
        fs::create_dir_all(parent).map_err(|_| "cli_update_lease_invalid")?;
        storage::read_bytes(&path, 2000).map_err(|_| "cli_update_lease_invalid")?;
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let lease_id = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let record = json!({"schema":LEASE_SCHEMA,"cliId":cli_id,"leaseId":lease_id,"createdAt":timestamp(ctx.now_ms)});
        // On Windows a forced process exit closes the last owner handle.
        // Old records keep their grace period, even after an app restart.
        #[cfg(windows)]
        let opened = codevalanche_fs_atomic::atomic::open_with_options(&path, |opts| {
            use std::os::windows::fs::OpenOptionsExt;
            opts.read(true).write(true).create_new(true)
                .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE);
        });
        #[cfg(not(windows))]
        let opened = codevalanche_fs_atomic::atomic::create_new_handle(&path);
        let mut file = opened
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    "cli_update_busy"
                } else {
                    "cli_update_lease_invalid"
                }
            })?;
        file.write_all(&serde_json::to_vec(&record).unwrap())
            .and_then(|_| file.sync_all())
            .map_err(|_| "cli_update_lease_invalid")?;
        // Readers may inspect the record while a live owner prevents reclaim.
        file.try_lock_shared().map_err(|_| "cli_update_lease_invalid")?;
        owners.insert(path, (lease_id.clone(), file));
        Ok(lease_id)
    }
    /// Whether this process holds `cli_id` for its own in-place swap (the
    /// runtime-pack hold): a run of that CLI waits for it like a lease.
    pub fn held(&self, ctx: &Context, cli_id: &str) -> Result<bool, String> {
        Ok(self
            .holds
            .lock()
            .map_err(|_| "cli_update_active_state_unknown")?
            .contains(&(ctx.user_data.clone(), cli_id.to_string())))
    }
    pub fn inspect(&self, ctx: &Context, cli_id: &str) -> Result<Option<String>, String> {
        let path = Self::path(ctx, cli_id)?;
        let Some(bytes) =
            storage::read_bytes(&path, 2000).map_err(|_| "cli_update_lease_invalid")?
        else {
            return Ok(None);
        };
        let v: Value =
            crate::json_compat::from_slice(&bytes).map_err(|_| "cli_update_lease_invalid")?;
        let id = v["leaseId"]
            .as_str()
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
            .ok_or("cli_update_lease_invalid")?;
        if v["schema"] != LEASE_SCHEMA || v["cliId"] != cli_id {
            return Err("cli_update_lease_invalid".into());
        }
        Ok(Some(id.into()))
    }
    /// A read never reclaims a file. Stale legacy placeholders stop blocking
    /// runs at the same age as before, but cannot be deleted as valid leases.
    pub fn active(&self, ctx: &Context, cli_id: &str) -> Result<bool, String> {
        Ok(self.held(ctx, cli_id)? || self.lease_blocks(ctx, cli_id, false)?)
    }

    fn lease_blocks(&self, ctx: &Context, cli_id: &str, reclaim: bool) -> Result<bool, String> {
        use std::io::Read;
        const INVALID: &str = "cli_update_lease_invalid";
        let path = Self::path(ctx, cli_id)?;
        let Some(file) = storage::open_plain_file(&path).map_err(|_| INVALID)? else {
            return Ok(false);
        };
        let modified = file.metadata().and_then(|m| m.modified()).map_err(|_| INVALID)?;
        if modified.elapsed().map_or(true, |age| age < Self::MAX_AGE) {
            return Ok(true);
        }
        if !reclaim {
            return Ok(file.try_lock().is_err());
        }

        // Pin the Windows revision before reading the id. A live writer
        // or a pending replacement prevents us from pinning it.
        #[cfg(windows)]
        let Some((pin, revision)) = codevalanche_platform::file_revision::inspect(&path) else {
            return Ok(true);
        };
        let Some(expected) = self.inspect(ctx, cli_id)? else {
            return Ok(true);
        };
        if file.try_lock().is_err() {
            return Ok(true);
        }
        let mut bytes = Vec::new();
        (&file).take(2001).read_to_end(&mut bytes).map_err(|_| INVALID)?;
        let record: Value = crate::json_compat::from_slice(&bytes).map_err(|_| INVALID)?;
        if bytes.len() > 2000 || record["schema"] != LEASE_SCHEMA || record["cliId"] != cli_id
            || record["leaseId"] != expected.as_str()
            || !record["createdAt"].as_str().is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
            || file.metadata().and_then(|m| m.modified()).map_err(|_| INVALID)? != modified
        {
            return Err(INVALID.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let held = file.metadata().map_err(|_| INVALID)?;
            let named = fs::symlink_metadata(&path).map_err(|_| INVALID)?;
            if held.nlink() != 1 || (held.dev(), held.ino()) != (named.dev(), named.ino()) {
                return Ok(true);
            }
            fs::remove_file(&path).map_err(|_| INVALID)?;
        }
        #[cfg(windows)]
        {
            drop(pin);
            if !codevalanche_platform::file_revision::remove_exact(&path, |current| current == revision) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn release(&self, ctx: &Context, cli_id: &str, lease_id: &str) -> Result<(), String> {
        let _guard = self.lock.lock().map_err(|_| "cli_update_lease_invalid")?;
        let path = Self::path(ctx, cli_id)?;
        let mut owners = LEASE_OWNERS.lock().map_err(|_| "cli_update_lease_invalid")?;
        if !owners.get(&path).is_some_and(|(id, _)| id == lease_id)
            || self.inspect(ctx, cli_id)?.as_deref() != Some(lease_id)
        {
            return Err("cli_update_lease_invalid".into());
        }
        #[cfg(not(windows))]
        fs::remove_file(&path).map_err(|_| "cli_update_lease_invalid")?;
        owners.remove(&path);
        Ok(())
    }
    /// Only the pointer swap runs inside this hold. Call once with an empty operation for preflight.
    pub fn with_swap<T>(
        &self,
        ctx: &Context,
        cli_id: &str,
        in_use: bool,
        operation: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        if in_use {
            return Err("cli_update_cli_in_use".into());
        }
        let key = (ctx.user_data.clone(), cli_id.to_string());
        {
            let _guard = self
                .lock
                .lock()
                .map_err(|_| "cli_update_active_state_unknown")?;
            if self.inspect(ctx, cli_id)?.is_some() && self.active(ctx, cli_id)? {
                return Err("cli_update_busy".into());
            }
            if !self
                .holds
                .lock()
                .map_err(|_| "cli_update_active_state_unknown")?
                .insert(key.clone())
            {
                return Err("cli_update_busy".into());
            }
        }
        struct Release<'a> {
            gate: &'a UpdateLeaseGate,
            key: (PathBuf, String),
        }
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                if let Ok(mut holds) = self.gate.holds.lock() {
                    holds.remove(&self.key);
                }
            }
        }
        let _release = Release { gate: self, key };
        operation()
    }
}

pub fn timestamp(now: i64) -> String {
    chrono::DateTime::from_timestamp_millis(now)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

const ROOT: &str = "/api/codevalanche-desktop/providers/qualification";
fn only(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|map| map.keys().all(|key| keys.contains(&key.as_str())))
}
fn token(value: &str, min: usize, max: usize, extra: &[u8]) -> bool {
    value.len() >= min
        && value.len() <= max
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || extra.contains(&b))
}
fn version(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes().next().is_some_and(|b| b.is_ascii_digit())
            && token(s, 1, 128, b".+_-")
    })
}
pub fn read_auto_update_report(v: &Value) -> Option<usize> {
    if !only(v, &["outcome", "decisions"])
        || !v["outcome"].as_str().is_some_and(|s| {
            [
                "ran",
                "disabled",
                "settings_unavailable",
                "inventory_unavailable",
            ]
            .contains(&s)
        })
    {
        return None;
    }
    let rows = v["decisions"].as_array()?;
    if rows.len() > 8 {
        return None;
    }
    for row in rows {
        if !only(
            row,
            &[
                "cliId",
                "decision",
                "target",
                "reason",
                "detail",
                "result",
                "code",
                "retryInMs",
            ],
        ) || !row["cliId"].as_str().is_some_and(|s| {
            s.as_bytes().first().is_some_and(u8::is_ascii_lowercase) && token(s, 1, 32, b"-")
        }) {
            return None;
        }
        if row.get("target").is_none() || !row["target"].is_null() && !version(&row["target"]) {
            return None;
        }
        let skipped = row["decision"] == "skipped";
        let attempted = row["decision"] == "attempted";
        if !skipped && !attempted
            || skipped != row.get("reason").is_some()
            || attempted != row.get("result").is_some()
        {
            return None;
        }
        if let Some(reason) = row.get("reason") {
            if !reason.as_str().is_some_and(|s| {
                [
                    "manual_only",
                    "route_unavailable",
                    "not_qualified",
                    "up_to_date",
                    "already_applied",
                    "backoff",
                    "busy_wait",
                    "in_use",
                    "active_state_unknown",
                    "disabled",
                ]
                .contains(&s)
            }) {
                return None;
            }
        }
        if let Some(result) = row.get("result") {
            if !result
                .as_str()
                .is_some_and(|s| ["updated", "staged", "busy", "failed"].contains(&s))
            {
                return None;
            }
        }
        for key in ["detail", "code"] {
            if row.get(key).is_some_and(|v| {
                !v.as_str().is_some_and(|s| {
                    s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                        && s.len() <= 80
                        && s.bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                })
            }) {
                return None;
            }
        }
        if row
            .get("retryInMs")
            .is_some_and(|n| !n.as_u64().is_some_and(|n| n <= 86400000))
        {
            return None;
        }
    }
    Some(rows.len().max(1))
}
struct UnknownActivity;
impl CliActivity for UnknownActivity {
    fn in_use(&self, _: &Context, _: &str) -> Result<bool, String> {
        Err("cli_update_active_state_unknown".into())
    }
}
/// Compatibility name for callers of the lower-level operations API.
pub use self::CliQualificationOperations as QualificationService;

/// Executes qualification requests with the provider callbacks and gate supplied by the caller.
pub struct CliQualificationOperations {
    activity: Arc<dyn CliActivity>,
    log: Arc<dyn QualificationLog>,
}
pub trait QualificationLog: Send + Sync {
    fn info(&self, value: Value);
}
struct NativeLog;
impl QualificationLog for NativeLog {
    fn info(&self, mut value: Value) {
        value["name"] = json!("codevalanche.cli.auto-update");
        value["level"] = json!("info");
        let mut bytes = serde_json::to_vec(&value).unwrap_or_default();
        bytes.push(b'\n');
        let _ = std::io::stderr().lock().write_all(&bytes);
    }
}
impl Default for CliQualificationOperations {
    fn default() -> Self {
        Self::new()
    }
}
impl CliQualificationOperations {
    pub fn new() -> Self {
        Self {
            activity: Arc::new(UnknownActivity),
            log: Arc::new(NativeLog),
        }
    }
    pub fn with_activity(activity: Arc<dyn CliActivity>) -> Self {
        Self {
            activity,
            log: Arc::new(NativeLog),
        }
    }
    pub fn with_decision_log(mut self, log: Arc<dyn QualificationLog>) -> Self {
        self.log = log;
        self
    }
    pub fn handle(
        &self,
        ctx: &Context,
        req: &Request,
        gate: &UpdateLeaseGate,
        report: fn(&Context) -> Result<Value, String>,
        sign_in: fn(&Context, &str, bool) -> Result<Value, (u16, String)>,
    ) -> Option<Response> {
        let route = crate::routes::lookup(&req.path)?;
        if route.owner != "qualification" {
            return None;
        }
        if !route.methods.contains(&req.method.as_str()) {
            return Some(Response::error(405, "method_not_allowed"));
        }
        let path = route.path;
        if path == ROOT && ["GET", "POST"].contains(&req.method.as_str()) {
            return Some(match report(ctx) {
                Ok(report) => Response::json(200, json!({"ok":true,"report":report})),
                Err(e) => Response::json(500, json!({"ok":false,"report":null,"error":e})),
            });
        }
        if path == format!("{ROOT}/sign-in") && req.method == "POST" {
            return Some(self.sign_in(ctx, req, sign_in));
        }
        if path == format!("{ROOT}/updates/auto-update") && req.method == "POST" {
            let invalid = || Some(Response::error(400, "cli_auto_update_report_invalid"));
            let Some((lines, decisions)) =
                read_auto_update_report(&req.body).zip(req.body["decisions"].as_array())
            else {
                return invalid();
            };
            if decisions.is_empty() {
                self.log.info(
                    json!({"msg":"cli auto-update decision","run":req.body["outcome"]}),
                );
            }
            for decision in decisions {
                let mut line = json!({"msg":"cli auto-update decision","run":req.body["outcome"]});
                let (Some(target), Some(fields)) = (line.as_object_mut(), decision.as_object()) else {
                    return invalid();
                };
                target.extend(fields.clone());
                self.log.info(line);
            }
            return Some(Response::json(200, json!({"ok":true,"lines":lines})));
        }
        if path != format!("{ROOT}/updates/active")
            || !["GET", "POST", "DELETE"].contains(&req.method.as_str())
        {
            return None;
        }
        let cli_id = if req.method == "GET" {
            req.query.get("cliId").map(String::as_str).unwrap_or("")
        } else {
            req.body["cliId"].as_str().unwrap_or("")
        };
        let valid = cli(cli_id)
            && if req.method == "GET" {
                req.query.len() == 1
            } else {
                only(
                    &req.body,
                    if req.method == "POST" {
                        &["cliId"]
                    } else {
                        &["cliId", "leaseId"]
                    },
                )
            };
        if !valid {
            return Some(Response::error(
                400,
                if req.method == "DELETE" {
                    "cli_update_lease_invalid"
                } else {
                    "cli_update_cli_invalid"
                },
            ));
        }
        let result = match req.method.as_str() {
            "GET" => self
                .activity
                .in_use_for_update(ctx, cli_id)
                .map(|in_use| json!({"ok":true,"cliId":cli_id,"inUse":in_use})),
            "POST" => self
                .activity
                .in_use(ctx, cli_id)
                .and_then(|active| gate.acquire(ctx, cli_id, active))
                .map(|lease| json!({"ok":true,"cliId":cli_id,"inUse":false,"leaseId":lease})),
            _ => gate
                .release(ctx, cli_id, req.body["leaseId"].as_str().unwrap_or(""))
                .map(|_| json!({"ok":true,"cliId":cli_id})),
        };
        Some(match result {
            Ok(v) => Response::json(200, v),
            Err(e) => lease_failure(&e),
        })
    }
    fn sign_in(
        &self,
        ctx: &Context,
        req: &Request,
        sign_in: fn(&Context, &str, bool) -> Result<Value, (u16, String)>,
    ) -> Response {
        let id = req.body["cliId"].as_str().unwrap_or("");
        if !["gemini", "kimi"].contains(&id)
            || !only(&req.body, &["cliId", "surface"])
            || req.body.get("surface").is_some_and(|v| v != "terminal")
        {
            return Response::error(400, "cli_sign_in_request_invalid");
        }
        match sign_in(ctx, id, req.body["surface"] == "terminal") {
            Ok(value) => Response::json(200, value),
            Err((status, code)) => Response::error(status, &code),
        }
    }
}
fn lease_failure(e: &str) -> Response {
    let safe =
        if e.starts_with("cli_update_") && e.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
            e
        } else {
            "cli_update_active_state_unknown"
        };
    Response::error(
        if ["cli_update_cli_in_use", "cli_update_busy"].contains(&safe) {
            409
        } else {
            503
        },
        safe,
    )
}

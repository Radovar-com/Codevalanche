//! Fresh native CLI qualification and the persistent CLI replacement lease.
use crate::{storage, Context, Request, Response};
use rand::RngCore;
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex},
};
#[cfg(feature = "connections")]
pub mod claude_channel;
pub(crate) mod discovery;
mod launch;
pub mod manifest;
pub mod npm_shims;
pub(crate) mod official_auth;
pub use launch::{official_cli_launch, user_node, CliLaunch};
pub use official_auth::sign_in_environment;
pub mod packs;
pub use discovery::report as qualify_all;
pub use discovery::report_with_cancellation as qualify_all_with_cancellation;
pub use discovery::{
    codex_run_refused, reconcile_runtime_sign_in, refresh_readiness, unavailable_update_route,
    verify_update_route,
};
pub use discovery::{qualify_cli, resolve_trusted_codex, runtime_executable, TrustedCodex};
const ROOT: &str = "/api/codevalanche-desktop/providers/qualification";
const LEASE_SCHEMA: &str = "codevalanche.cli-update.lease@1";
fn cli(value: &str) -> bool {
    ["codex", "claude", "gemini", "kimi"].contains(&value)
}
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
/// The admitted caller supplies the same live agent owner used for execution.
/// An absent observation is an error, never a false idle answer.
pub trait CliActivity: Send + Sync {
    fn in_use(&self, ctx: &Context, cli: &str) -> Result<bool, String>;
}
struct UnknownActivity;
impl CliActivity for UnknownActivity {
    fn in_use(&self, _: &Context, _: &str) -> Result<bool, String> {
        Err("cli_update_active_state_unknown".into())
    }
}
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
        storage::read_bytes(&path, 2000).map_err(|_| "cli_update_lease_invalid")?;
        let parent = path.parent().unwrap();
        fs::create_dir_all(parent).map_err(|_| "cli_update_lease_invalid")?;
        storage::read_bytes(&path, 2000).map_err(|_| "cli_update_lease_invalid")?;
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let lease_id = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let record = json!({"schema":LEASE_SCHEMA,"cliId":cli_id,"leaseId":lease_id,"createdAt":timestamp(ctx.now_ms)});
        let mut file = codevalanche_fs_journal::atomic::create_new_handle(&path)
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
    pub fn release(&self, ctx: &Context, cli_id: &str, lease_id: &str) -> Result<(), String> {
        let _guard = self.lock.lock().map_err(|_| "cli_update_lease_invalid")?;
        if self.inspect(ctx, cli_id)?.as_deref() != Some(lease_id) {
            return Err("cli_update_lease_invalid".into());
        }
        fs::remove_file(Self::path(ctx, cli_id)?).map_err(|_| "cli_update_lease_invalid".into())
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
            if self.inspect(ctx, cli_id)?.is_some() {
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
/// The person's own installed program of a third-party CLI (`gemini`, `kimi`): the entrypoint they
/// would run themselves (an npm shim or a native program), re-derived now, never a prior report.
pub fn user_cli_program(ctx: &Context, id: &str) -> Option<PathBuf> {
    if !["gemini", "kimi"].contains(&id) {
        return None;
    }
    discovery::user_cli_entrypoint(ctx, id, cfg!(windows))
}
pub fn timestamp(now: i64) -> String {
    chrono::DateTime::from_timestamp_millis(now)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub struct QualificationService {
    pub gate: Arc<UpdateLeaseGate>,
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
impl Default for QualificationService {
    fn default() -> Self {
        Self::new()
    }
}
impl QualificationService {
    pub fn new() -> Self {
        Self {
            gate: UpdateLeaseGate::shared(),
            activity: Arc::new(UnknownActivity),
            log: Arc::new(NativeLog),
        }
    }
    pub fn with_activity(activity: Arc<dyn CliActivity>, gate: Arc<UpdateLeaseGate>) -> Self {
        Self {
            gate,
            activity,
            log: Arc::new(NativeLog),
        }
    }
    pub fn with_decision_log(mut self, log: Arc<dyn QualificationLog>) -> Self {
        self.log = log;
        self
    }
    pub fn handle(&self, ctx: &Context, req: &Request) -> Option<Response> {
        let route = crate::routes::lookup(&req.path)?;
        if route.owner != "qualification" {
            return None;
        }
        if !route.methods.contains(&req.method.as_str()) {
            return Some(Response::error(405, "method_not_allowed"));
        }
        let path = route.path;
        if path == ROOT && ["GET", "POST"].contains(&req.method.as_str()) {
            return Some(match discovery::report(ctx) {
                Ok(report) => Response::json(200, json!({"ok":true,"report":report})),
                Err(e) => Response::json(500, json!({"ok":false,"report":null,"error":e})),
            });
        }
        if path == format!("{ROOT}/sign-in") && req.method == "POST" {
            return Some(self.sign_in(ctx, req));
        }
        if path == format!("{ROOT}/updates/auto-update") && req.method == "POST" {
            return Some(match read_auto_update_report(&req.body) {
                Some(lines) => {
                    let decisions = req.body["decisions"].as_array().unwrap();
                    if decisions.is_empty() {
                        self.log.info(
                            json!({"msg":"cli auto-update decision","run":req.body["outcome"]}),
                        );
                    }
                    for decision in decisions {
                        let mut line =
                            json!({"msg":"cli auto-update decision","run":req.body["outcome"]});
                        line.as_object_mut()
                            .unwrap()
                            .extend(decision.as_object().unwrap().clone());
                        self.log.info(line);
                    }
                    Response::json(200, json!({"ok":true,"lines":lines}))
                }
                None => Response::error(400, "cli_auto_update_report_invalid"),
            });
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
                .in_use(ctx, cli_id)
                .map(|in_use| json!({"ok":true,"cliId":cli_id,"inUse":in_use})),
            "POST" => self
                .activity
                .in_use(ctx, cli_id)
                .and_then(|active| self.gate.acquire(ctx, cli_id, active))
                .map(|lease| json!({"ok":true,"cliId":cli_id,"inUse":false,"leaseId":lease})),
            _ => self
                .gate
                .release(ctx, cli_id, req.body["leaseId"].as_str().unwrap_or(""))
                .map(|_| json!({"ok":true,"cliId":cli_id})),
        };
        Some(match result {
            Ok(v) => Response::json(200, v),
            Err(e) => lease_failure(&e),
        })
    }
    fn sign_in(&self, ctx: &Context, req: &Request) -> Response {
        let id = req.body["cliId"].as_str().unwrap_or("");
        if !["gemini", "kimi"].contains(&id)
            || !only(&req.body, &["cliId", "surface"])
            || req.body.get("surface").is_some_and(|v| v != "terminal")
        {
            return Response::error(400, "cli_sign_in_request_invalid");
        }
        match discovery::sign_in(ctx, id, req.body["surface"] == "terminal") {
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
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-qualification.rs"
    ));
}

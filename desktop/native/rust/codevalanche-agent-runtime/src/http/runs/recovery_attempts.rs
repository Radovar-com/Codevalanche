//! The recovery-attempt ledger, natively (`lib/desktop/codevalancheDesktopRecoveryAttempts.ts`).
//!
//! One file per interrupted run, `.creator/recovery-attempts/<sha256>.json`
//! under the workspace's metadata root, holding exactly one attempt. The outer
//! `<file>.attempt.lock` owns one old run; `.capacity.lock` is held only while
//! an entry is created or retention runs; the write itself takes the bounded
//! ledger's own `<file>.lock` directory lock, as the incumbent ledger does.
//! A file that cannot be read as exactly this run's one attempt is quarantined
//! (`<file>.corrupt-<ms>-<uuid>`) and reads as corrupt from then on.
use crate::{projection::text, AgentContext, AgentError, AgentResult};
use codevalanche_projects::{files::lease::DirectoryLease, fs as pfs, ProjectsContext};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{Duration, Instant},
};

pub const FORMAT: &str = "codevalanche.recovery.attempt.v1";
const PHASES: [&str; 10] = [
    "intent",
    "admitting",
    "linked",
    "input_requested",
    "dispatching",
    "started",
    "failed",
    "closed",
    "stopped",
    "uncertain",
];
const TERMINAL_PHASES: [&str; 2] = ["closed", "stopped"];
const ATTEMPT_LIMIT: usize = 200;
const TERMINAL_RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1_000;
pub(super) const LOCK_TIMEOUT: Duration = Duration::from_secs(30);
/// Schema key order: the incumbent publishes the zod-parsed entry.
const KEYS: [&str; 15] = [
    "format",
    "tenantId",
    "workspaceId",
    "oldRunId",
    "actorId",
    "attemptKey",
    "decision",
    "displayPrompt",
    "requestedAt",
    "phase",
    "targetRunId",
    "stopRequestedAt",
    "createdAt",
    "updatedAt",
    "terminalAt",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttemptScope {
    pub tenant_id: String,
    pub workspace_id: String,
    pub old_run_id: String,
    /// The workspace root the run's start names (`local:` stripped).
    pub workspace_root: String,
    /// The metadata storage root the incumbent resolves for that root.
    pub metadata_root: PathBuf,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AttemptRead {
    Missing,
    Corrupt,
    Found(Value),
}

fn error(code: &str) -> AgentError {
    AgentError::new(500, code, code)
}

/// `sha256(JSON.stringify([tenantId, workspaceId, oldRunId]))`.
pub fn ledger_name(tenant: &str, workspace: &str, old_run: &str) -> String {
    let raw = pfs::json_stringify(&json!([tenant, workspace, old_run]), false);
    format!("{:x}", Sha256::digest(raw.as_bytes()))
}
pub fn relative_path(scope: &AttemptScope) -> String {
    format!(
        ".creator/recovery-attempts/{}.json",
        ledger_name(&scope.tenant_id, &scope.workspace_id, &scope.old_run_id)
    )
}
fn file_path(scope: &AttemptScope) -> PathBuf {
    scope.metadata_root.join(relative_path(scope))
}

fn bounded(value: &Value, min: usize, max: usize) -> bool {
    // zod 4 counts code points.
    value
        .as_str()
        .is_some_and(|s| (min..=max).contains(&s.chars().count()))
}
fn uuid(value: &Value) -> bool {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new("^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$").unwrap()
    });
    value.as_str().is_some_and(|s| re.is_match(s))
}
/// zod 4 `z.string().datetime()`: seconds required, any fraction, `Z` only.
pub fn datetime(value: &Value) -> bool {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$").unwrap()
    });
    value.as_str().is_some_and(|s| re.is_match(s))
}
/// `CodevalancheRecoveryAttemptSchema` (strict).
pub fn valid(attempt: &Value) -> bool {
    let Some(object) = attempt.as_object() else {
        return false;
    };
    if object.len() != KEYS.len() || KEYS.iter().any(|k| !object.contains_key(*k)) {
        return false;
    }
    let nullable = |key: &str, check: &dyn Fn(&Value) -> bool| {
        object[key].is_null() || check(&object[key])
    };
    object["format"] == FORMAT
        && ["tenantId", "workspaceId", "oldRunId", "actorId"]
            .iter()
            .all(|k| bounded(&object[*k], 1, 160))
        && uuid(&object["attemptKey"])
        && matches!(text(&object["decision"]), "continue" | "repeat" | "verify")
        && bounded(&object["displayPrompt"], 0, 200)
        && datetime(&object["requestedAt"])
        && object["phase"].as_str().is_some_and(|p| PHASES.contains(&p))
        && nullable("targetRunId", &|v| bounded(v, 1, 160))
        && nullable("stopRequestedAt", &datetime)
        && datetime(&object["createdAt"])
        && datetime(&object["updatedAt"])
        && nullable("terminalAt", &datetime)
}
fn ordered(attempt: &Value) -> Value {
    Value::Object(
        KEYS.iter()
            .map(|k| ((*k).to_owned(), attempt[*k].clone()))
            .collect::<Map<_, _>>(),
    )
}

/// `withCodevalancheFileLockAsync`: the incumbent's exclusive lock file,
/// waited for up to its timeout; a dead holder is recovered by the lock.
fn file_lock(
    path: PathBuf,
    held: &str,
) -> AgentResult<codevalanche_agent_durable_writer::FileLock> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| error(&e.to_string()))?;
    }
    let started = Instant::now();
    loop {
        match codevalanche_agent_durable_writer::FileLock::take(path.clone()) {
            Ok(lock) => return Ok(lock),
            Err(_) if started.elapsed() < LOCK_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(20))
            }
            Err(_) => return Err(error(held)),
        }
    }
}

fn has_quarantine(file: &Path) -> bool {
    let Some(name) = file.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let prefix = format!("{name}.corrupt-");
    std::fs::read_dir(file.parent().unwrap_or(Path::new(".")))
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .any(|e| e.file_name().to_string_lossy().starts_with(&prefix))
        })
        .unwrap_or(false)
}

fn read_entries(file: &Path) -> Result<Vec<Value>, ()> {
    let source = match std::fs::read_to_string(file) {
        Ok(source) => source,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err(()),
    };
    if source.trim().is_empty() {
        return Ok(vec![]);
    }
    let raw: Value = serde_json::from_str(&source).map_err(|_| ())?;
    let entries = raw.as_array().cloned().unwrap_or_default();
    if entries.iter().all(valid) {
        Ok(entries)
    } else {
        Err(())
    }
}

/// The access an attempt-lock holder has: `readUnderLock` and the validated write.
pub struct AttemptAccess<'a> {
    projects: &'a ProjectsContext,
    scope: &'a AttemptScope,
    file: PathBuf,
}
impl AttemptAccess<'_> {
    pub fn read(&self) -> AgentResult<AttemptRead> {
        if has_quarantine(&self.file) {
            return Ok(AttemptRead::Corrupt);
        }
        let scope = self.scope;
        match read_entries(&self.file) {
            Ok(entries) if entries.is_empty() => Ok(AttemptRead::Missing),
            Ok(entries)
                if entries.len() == 1
                    && entries[0]["tenantId"] == scope.tenant_id
                    && entries[0]["workspaceId"] == scope.workspace_id
                    && entries[0]["oldRunId"] == scope.old_run_id =>
            {
                Ok(AttemptRead::Found(entries[0].clone()))
            }
            _ => {
                let mut target = self.file.clone().into_os_string();
                target.push(format!(
                    ".corrupt-{}-{}",
                    chrono::Utc::now().timestamp_millis(),
                    uuid_v4()
                ));
                match codevalanche_fs_journal::atomic::move_entry(&self.file, std::path::Path::new(&target)) {
                    Ok(()) => Ok(AttemptRead::Corrupt),
                    Err(e)
                        if e.kind() == std::io::ErrorKind::NotFound
                            && has_quarantine(&self.file) =>
                    {
                        Ok(AttemptRead::Corrupt)
                    }
                    Err(_) => Err(error("recovery_attempt_quarantine_failed")),
                }
            }
        }
    }
    pub fn write(&self, attempt: &Value) -> AgentResult<()> {
        if !valid(attempt) {
            return Err(error("recovery_attempt_invalid"));
        }
        let scope = self.scope;
        if attempt["tenantId"] != scope.tenant_id
            || attempt["workspaceId"] != scope.workspace_id
            || attempt["oldRunId"] != scope.old_run_id
        {
            return Err(error("recovery_attempt_scope_invalid"));
        }
        if has_quarantine(&self.file) {
            return Err(error("recovery_attempt_corrupt"));
        }
        let entry = ordered(attempt);
        if self.file.exists() {
            return persist(self.projects, scope, &entry);
        }
        let _capacity = capacity_lock(scope)?;
        if !self.file.exists() {
            prune_unlocked(scope, true, chrono::Utc::now().timestamp_millis())?;
        }
        persist(self.projects, scope, &entry)
    }
}

/// The bounded ledger's `replaceAll`: its own directory lock and atomic write.
fn persist(projects: &ProjectsContext, scope: &AttemptScope, entry: &Value) -> AgentResult<()> {
    let relative = relative_path(scope);
    let root = &scope.metadata_root;
    let lease = DirectoryLease::ledger(
        projects,
        root,
        &format!("{relative}.lock"),
        "codevalanche_workspace_ledger_lock_timeout",
    )?;
    let path = pfs::checked_path(root, &relative, true)?;
    pfs::write_json(&path, &json!([entry]))?;
    lease.check()?;
    let _ = lease.finish_classified();
    Ok(())
}

fn capacity_lock(scope: &AttemptScope) -> AgentResult<codevalanche_agent_durable_writer::FileLock> {
    let file = file_path(scope);
    file_lock(
        file.parent().unwrap().join(".capacity.lock"),
        "recovery_capacity_lock_held",
    )
}

/// `withCodevalancheRecoveryAttempt`: the run under the old run's attempt lock.
pub fn with_attempt<T>(
    ctx: &AgentContext,
    scope: &AttemptScope,
    run: impl FnOnce(&AttemptAccess<'_>) -> AgentResult<T>,
) -> AgentResult<T> {
    let file = file_path(scope);
    let mut lock = file.clone().into_os_string();
    lock.push(".attempt.lock");
    let _lock = file_lock(PathBuf::from(lock), "recovery_attempt_lock_held")?;
    run(&AttemptAccess {
        projects: &ctx.projects,
        scope,
        file,
    })
}
pub fn read(ctx: &AgentContext, scope: &AttemptScope) -> AgentResult<AttemptRead> {
    with_attempt(ctx, scope, |access| access.read())
}

/// `createCodevalancheRecoveryAttempt`.
pub fn create(
    scope: &AttemptScope,
    actor_id: &str,
    decision: &str,
    display_prompt: &str,
    requested_at: &str,
) -> AgentResult<Value> {
    let attempt = json!({
        "format": FORMAT,
        "tenantId": scope.tenant_id,
        "workspaceId": scope.workspace_id,
        "oldRunId": scope.old_run_id,
        "actorId": actor_id,
        "attemptKey": uuid_v4(),
        "decision": decision,
        "displayPrompt": display_prompt,
        "requestedAt": requested_at,
        "phase": "intent",
        "targetRunId": null,
        "stopRequestedAt": null,
        "createdAt": requested_at,
        "updatedAt": requested_at,
        "terminalAt": null,
    });
    if valid(&attempt) {
        Ok(attempt)
    } else {
        Err(error("recovery_attempt_invalid"))
    }
}

/// `pruneCodevalancheRecoveryAttempts`.
pub fn prune(scope: &AttemptScope, reserve_slot: bool, now_ms: i64) -> AgentResult<()> {
    let _capacity = capacity_lock(scope)?;
    prune_unlocked(scope, reserve_slot, now_ms)
}
fn parse_ms(value: &Value) -> i64 {
    chrono::DateTime::parse_from_rfc3339(text(value))
        .map(|t| t.timestamp_millis())
        .unwrap_or(i64::MIN)
}
fn prune_unlocked(scope: &AttemptScope, reserve_slot: bool, now_ms: i64) -> AgentResult<()> {
    let file = file_path(scope);
    let directory = file.parent().unwrap();
    let names = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(error(&e.to_string())),
    };
    static NAME: OnceLock<regex::Regex> = OnceLock::new();
    let name_re = NAME.get_or_init(|| regex::Regex::new(r"^[a-f0-9]{64}\.json$").unwrap());
    let mut entries: Vec<(PathBuf, Value)> = vec![];
    for entry in names.filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name_re.is_match(&name) {
            continue;
        }
        let path = entry.path();
        let Ok(source) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(Value::Array(parsed)) = serde_json::from_str::<Value>(&source) else {
            continue;
        };
        if parsed.len() != 1 || !valid(&parsed[0]) {
            continue;
        }
        if parsed[0]["workspaceId"] == scope.workspace_id && parsed[0]["tenantId"] == scope.tenant_id {
            entries.push((path, parsed[0].clone()));
        }
    }
    let cutoff = now_ms - TERMINAL_RETENTION_MS;
    let terminal = |a: &Value| a["phase"].as_str().is_some_and(|p| TERMINAL_PHASES.contains(&p));
    let mut remaining = vec![];
    for (path, attempt) in entries {
        if !attempt["terminalAt"].is_null() && terminal(&attempt) && parse_ms(&attempt["terminalAt"]) < cutoff {
            let _ = std::fs::remove_file(&path);
        } else {
            remaining.push((path, attempt));
        }
    }
    let ceiling = ATTEMPT_LIMIT - usize::from(reserve_slot);
    let mut terminals: Vec<usize> = (0..remaining.len()).filter(|i| terminal(&remaining[*i].1)).collect();
    terminals.sort_by_key(|i| parse_ms(&remaining[*i].1["terminalAt"]));
    let mut removed = vec![false; remaining.len()];
    let mut count = remaining.len();
    for index in terminals {
        if count <= ceiling {
            break;
        }
        let _ = std::fs::remove_file(&remaining[index].0);
        removed[index] = true;
        count -= 1;
    }
    if count > ceiling {
        return Err(error("recovery_attempt_active_capacity"));
    }
    Ok(())
}

/// `buildCodevalancheDesktopRecoveryAdmissionKey`.
pub fn admission_key(decision: &str, run_id: &str, attempt_key: &str) -> String {
    format!("recovery-{decision}:{run_id}:{attempt_key}")
}
/// `readCodevalancheDesktopRecoveryAdmissionRunId`.
pub fn admission_run_id(admission_key: &Value) -> Option<String> {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^recovery-(?:continue|repeat|verify):([^:\s]+):").unwrap());
    let key = crate::projection::js_trim(admission_key.as_str()?);
    re.captures(key).map(|c| c[1].to_owned())
}

/// The metadata storage root the incumbent resolves for a run's workspace
/// root: the registered workspace's sidecar when the registry binds this id
/// to this same physical root, otherwise the root itself.
pub fn metadata_root_for(ctx: &AgentContext, workspace_id: &str, workspace_root: &str) -> PathBuf {
    let requested = std::fs::canonicalize(workspace_root).ok();
    codevalanche_projects::registry::get(&ctx.projects, workspace_id)
        .ok()
        .filter(|manifest| {
            ctx.projects
                .root(manifest)
                .ok()
                .is_some_and(|root| Some(root) == requested)
        })
        .and_then(|manifest| ctx.projects.metadata_root(&manifest).ok())
        .unwrap_or_else(|| PathBuf::from(workspace_root))
}

/// `recoveryScope` in `codevalancheDesktopInterruptedRunChoice.ts`.
pub fn scope_for_run(ctx: &AgentContext, run_id: &str, state: &Value, start: Option<&Value>) -> Option<AttemptScope> {
    let workspace_id = state["workspace"]["id"].as_str().filter(|s| !s.is_empty())?;
    let root = state["workspace"]["rootRef"].as_str()?.strip_prefix("local:")?;
    let bound = start
        .and_then(|s| s["payload"]["nativeRunBinding"]["tenantId"].as_str())
        .filter(|s| !s.is_empty());
    let session = Some(ctx.projects.tenant_id.as_str()).filter(|s| !s.is_empty());
    if let (Some(bound), Some(session)) = (bound, session) {
        if bound != session {
            return None;
        }
    }
    let tenant = bound.or(session).unwrap_or("local-dev");
    Some(AttemptScope {
        tenant_id: tenant.into(),
        workspace_id: workspace_id.into(),
        old_run_id: run_id.into(),
        workspace_root: root.into(),
        metadata_root: metadata_root_for(ctx, workspace_id, root),
    })
}

fn uuid_v4() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let h = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

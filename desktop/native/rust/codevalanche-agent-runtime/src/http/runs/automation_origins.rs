//! The automation-origin join of `GET /agent/running`, natively.
//!
//! Node labels a running row `origin: "automation"` when the project's
//! automation run ledger (`automations/runs.json` under the project's metadata
//! storage root) names that run as unfinished (`readAutomationOriginsForRoots`
//! in `app/api/codevalanche-desktop/agent/running/route.ts`, reading through
//! `listCodevalancheDesktopAutomationRuns({ workspaceRoot, limit: 120 })` in
//! the retired Node automation store).
//!
//! The ledger is read the way `createBoundedJsonLedger` reads it: absent or
//! blank is empty, a non-array document is empty, and the document is parsed
//! with the run entry schema, so ONE entry that fails the schema makes the
//! whole ledger unreadable. The route then drops that root's badges and keeps
//! its rows. The entry schema (`automationRunSchema` and everything it
//! reaches) is ported below as a validator: the reader only needs to know
//! whether zod would have accepted the document, plus four fields of each run.
use crate::projection::js_trim;
use serde_json::Value;
use std::{collections::HashMap, path::{Path, PathBuf}};

/// `AUTOMATION_LEDGER_ROOT_BUDGET`.
pub const ROOT_BUDGET: usize = 8;
/// `limit: 120` of the route's read.
pub const LEDGER_LIMIT: usize = 120;
pub const LEDGER_RELATIVE_PATH: &str = ".creator/automations/runs.json";

/// One ledger row as the join sees it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutomationRun {
    pub run_id: String,
    pub automation_id: String,
    pub started_at: String,
    pub finished_at: Option<String>,
}

// ---------------------------------------------------------------- primitives

/// zod 4.6 measures string min/max in code points.
fn len(s: &str) -> usize {
    s.chars().count()
}
fn string(v: &Value) -> Option<&str> {
    v.as_str()
}
fn str_min1(v: &Value) -> bool {
    string(v).is_some_and(|s| len(s) >= 1)
}
fn str_between(v: &Value, min: usize, max: usize) -> bool {
    string(v).is_some_and(|s| (min..=max).contains(&len(s)))
}
fn opt<'a>(o: &'a serde_json::Map<String, Value>, key: &str, check: impl Fn(&'a Value) -> bool) -> bool {
    o.get(key).is_none_or(check)
}
fn req<'a>(o: &'a serde_json::Map<String, Value>, key: &str, check: impl Fn(&'a Value) -> bool) -> bool {
    o.get(key).is_some_and(check)
}
fn one_of(v: &Value, values: &[&str]) -> bool {
    string(v).is_some_and(|s| values.contains(&s))
}
fn boolean(v: &Value) -> bool {
    v.is_boolean()
}
/// `z.number()`: any finite number (JSON cannot carry another).
fn number(v: &Value) -> bool {
    v.as_f64().is_some_and(f64::is_finite)
}
/// `z.number().int()`: a safe integer.
fn int(v: &Value) -> Option<f64> {
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    if let Some(i) = v.as_i64() {
        return (i.unsigned_abs() as f64 <= MAX_SAFE).then_some(i as f64);
    }
    if v.as_u64().is_some() {
        return None;
    }
    let f = v.as_f64()?;
    (f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE).then_some(f)
}
fn int_min(v: &Value, min: f64) -> bool {
    int(v).is_some_and(|n| n >= min)
}
fn array_of(v: &Value, max: Option<usize>, item: impl Fn(&Value) -> bool) -> bool {
    v.as_array()
        .is_some_and(|a| max.is_none_or(|max| a.len() <= max) && a.iter().all(item))
}
fn object(v: &Value) -> Option<&serde_json::Map<String, Value>> {
    v.as_object()
}

/// `z.string().datetime({ offset: true })` (zod 4.6's ISO regex: valid
/// calendar date, seconds required, any fraction, `Z` or `±hh:mm`).
fn datetime_offset(v: &Value) -> bool {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        let date = "(?:(?:[0-9][0-9][2468][048]|[0-9][0-9][13579][26]|[0-9][0-9]0[48]|[02468][048]00|[13579][26]00)-02-29|[0-9]{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12][0-9]|3[01])|(?:0[469]|11)-(?:0[1-9]|[12][0-9]|30)|(?:02)-(?:0[1-9]|1[0-9]|2[0-8])))";
        let time = "(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\\.[0-9]+)?";
        regex::Regex::new(&format!("^{date}T(?:{time}(?:Z|([+-](?:[01][0-9]|2[0-3]):[0-5][0-9])))$")).unwrap()
    });
    string(v).is_some_and(|s| re.is_match(s))
}

/// `scheduleTimeSchema`: `^\d{1,2}(:\d{2})?$`, hour 0-23, minute 0-59.
fn schedule_time(v: &Value) -> bool {
    let Some(s) = string(v) else { return false };
    let (hour, minute) = s.split_once(':').map_or((s, None), |(h, m)| (h, Some(m)));
    let digits = |p: &str, lo: usize, hi: usize| (lo..=hi).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit());
    if !digits(hour, 1, 2) || minute.is_some_and(|m| !digits(m, 2, 2)) {
        return false;
    }
    let hour: u32 = hour.parse().unwrap_or(99);
    let minute: u32 = minute.map_or(0, |m| m.parse().unwrap_or(99));
    hour <= 23 && minute <= 59
}

// ---------------------------------------------------------------- schemas

/// `automationTriggerSchema`.
fn trigger(v: &Value) -> bool {
    let Some(o) = object(v) else { return false };
    if o.get("type") == Some(&Value::String("manual".into())) {
        return true;
    }
    o.get("type") == Some(&Value::String("schedule".into()))
        && req(o, "preset", |v| one_of(v, &["hourly", "daily", "weekdays", "weekly"]))
        && opt(o, "time", schedule_time)
        && opt(o, "weekday", |v| int(v).is_some_and(|n| (1.0..=7.0).contains(&n)))
}

/// `automationRetrySchema` (its clamp transform cannot fail).
fn retry_policy(v: &Value) -> bool {
    let Some(o) = object(v) else { return false };
    req(o, "strategy", |v| one_of(v, &["none", "fixed", "exponential"]))
        && req(o, "maxAttempts", number)
        && req(o, "baseDelayMs", number)
        && req(o, "maxDelayMs", number)
        && opt(o, "retryCanceled", boolean)
}

/// `normalizeCodevalancheNativePermission(value) !== null`.
pub fn native_permission(v: &Value) -> bool {
    let Some(o) = object(v) else { return false };
    let (Some(contract), Some(value)) = (o.get("contractId").and_then(Value::as_str), o.get("value").and_then(Value::as_str)) else {
        return false;
    };
    // `isNativePermissionId`: plain JS length (UTF-16 units) and `trim`.
    let units = value.encode_utf16().count();
    if units == 0 || units > 256 || js_trim(value) != value {
        return false;
    }
    let Some(native) = o.get("native").and_then(Value::as_object) else {
        return false;
    };
    let native_is = |key: &str| native.get(key).and_then(Value::as_str) == Some(value);
    const DEFAULT: &str = "codevalanche:harness-default";
    let gemini_mode = |s: &str| {
        let b = s.as_bytes();
        !b.is_empty()
            && b.len() <= 64
            && b[0].is_ascii_alphanumeric()
            && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
    };
    match contract {
        "zcode" => native_is("mode") && (["plan", "build", "edit", "yolo", "auto"].contains(&value) || value == DEFAULT),
        "gemini-cli" => native_is("approvalMode") && (gemini_mode(value) || value == DEFAULT),
        "codex" => native_is("permissions"),
        "claude-code" => native_is("permissionMode"),
        _ => false,
    }
}

/// `automationPermissionSchema`: `z.custom(...).nullable().optional()`.
fn permission_field(o: &serde_json::Map<String, Value>) -> bool {
    opt(o, "nativePermission", |v| v.is_null() || native_permission(v))
}
fn nullable_str_min1(v: &Value) -> bool {
    v.is_null() || str_min1(v)
}

/// `automationRunDefinitionSchema`.
fn run_definition(v: &Value) -> bool {
    let Some(o) = object(v) else { return false };
    permission_field(o)
        && opt(o, "kind", |v| one_of(v, &["agent", "thread_retention"]))
        && req(o, "automationId", str_min1)
        && req(o, "revision", |v| int_min(v, 1.0))
        && req(o, "digest", str_min1)
        && req(o, "name", str_min1)
        && req(o, "instructions", str_min1)
        && req(o, "modelId", str_min1)
        && opt(o, "connectionId", nullable_str_min1)
        && opt(o, "harnessId", nullable_str_min1)
        && opt(o, "reasoningEffort", nullable_str_min1)
        && req(o, "runMode", |v| one_of(v, &["worktree", "local"]))
        && req(o, "trigger", trigger)
        && req(o, "retryPolicy", retry_policy)
        && opt(o, "misfirePolicy", |v| one_of(v, &["skip", "run_once"]))
}

/// `automationFindingSchema`.
fn finding(v: &Value) -> bool {
    let Some(o) = object(v) else { return false };
    req(o, "id", str_min1)
        && req(o, "title", str_min1)
        && req(o, "severity", |v| one_of(v, &["high", "medium", "low", "info"]))
        && opt(o, "path", |v| v.is_string())
        && opt(o, "detail", |v| v.is_string())
}

/// `automationRetentionUndoReceiptSchema`.
fn retention_receipt(v: &Value) -> bool {
    let Some(o) = object(v) else { return false };
    req(o, "expiresAt", datetime_offset)
        && req(o, "archived", |v| {
            array_of(v, None, |item| {
                object(item).is_some_and(|i| req(i, "threadId", str_min1) && req(i, "updatedAt", datetime_offset))
            })
        })
}

fn identity(v: &Value, key: &str, max: usize) -> bool {
    object(v).is_some_and(|o| req(o, key, |v| str_between(v, 1, max)))
}

const ROUTING_REASONS: &[&str] = &[
    "user_selected",
    "manual_default",
    "role_slot",
    "preferred_default",
    "policy_rank",
    "configured_default_unavailable",
    "no_enabled_candidates_default",
];
const ROUTING_POLICIES: &[&str] = &["balanced", "best_quality", "local_first"];
const ATTEMPT_OUTCOMES: &[&str] = &[
    "success",
    "aborted",
    "rate_limit",
    "subscription_quota",
    "schema_validation",
    "network_timeout",
    "provider_5xx",
    "auth",
    "cost_cap",
    "unknown",
];

/// `CodevalancheWorkspaceAgentLoopModelRoutingSchema`.
fn model_routing(v: &Value) -> bool {
    let Some(o) = object(v) else { return false };
    req(o, "reason", |v| one_of(v, ROUTING_REASONS))
        && req(o, "policy", |v| one_of(v, ROUTING_POLICIES))
        && req(o, "explanation", str_min1)
        && opt(o, "fallbackChain", |v| array_of(v, None, str_min1))
        && req(o, "manifestVersion", |v| int_min(v, 0.0))
        && opt(o, "attempts", |v| {
            array_of(v, Some(6), |a| {
                object(a).is_some_and(|a| req(a, "modelId", str_min1) && req(a, "outcome", |v| one_of(v, ATTEMPT_OUTCOMES)))
            })
        })
        && opt(o, "executedModelId", str_min1)
}

/// `automationRunSchema`: does zod accept this ledger entry?
pub fn valid_run(v: &Value) -> bool {
    let Some(o) = object(v) else { return false };
    let s = |v: &Value| v.is_string();
    req(o, "runId", str_min1)
        && req(o, "automationId", str_min1)
        && opt(o, "conversationId", s)
        && req(o, "triggerFired", |v| one_of(v, &["manual", "schedule", "catch_up", "retry"]))
        && req(o, "startedAt", str_min1)
        && opt(o, "finishedAt", s)
        && req(o, "outcome", |v| {
            one_of(v, &["running", "success", "waiting_review", "failed", "canceled", "no_findings", "skipped"])
        })
        && opt(o, "skipReason", |v| {
            one_of(
                v,
                &["computer_asleep", "previous_run_running", "another_automation_running", "app_closed", "cooldown_active"],
            )
        })
        // Older versions saved every retention run as "propose".
        && req(o, "mode", |v| one_of(v, &["worktree", "local", "propose"]))
        && opt(o, "worktreePath", s)
        && req(o, "findings", |v| array_of(v, None, finding))
        && req(o, "changedPaths", |v| array_of(v, None, |p| p.is_string()))
        && opt(o, "scheduledFor", s)
        && opt(o, "interruptedByRestart", boolean)
        && opt(o, "cancelRequestedAt", s)
        && opt(o, "canceledAt", s)
        && opt(o, "cancelEscalated", boolean)
        && opt(o, "definition", run_definition)
        && opt(o, "attempt", |v| int_min(v, 1.0))
        && opt(o, "rootRunId", s)
        && opt(o, "retryOfRunId", s)
        && opt(o, "retryScheduledFor", s)
        && opt(o, "retryAttemptsExhausted", boolean)
        && opt(o, "manualRetry", boolean)
        && opt(o, "agentRunId", s)
        && opt(o, "summary", s)
        && opt(o, "deliveryResolution", |v| one_of(v, &["source_succeeded", "source_waiting_review"]))
        && opt(o, "error", |v| str_between(v, 0, 2000))
        && opt(o, "pendingDiffApprovalId", s)
        && opt(o, "retentionUndoReceipt", retention_receipt)
        && opt(o, "nativeAuthority", |v| identity(v, "authorityId", 256))
        && opt(o, "nativeDelivery", |v| identity(v, "deliveryId", 256))
        && opt(o, "nativeRoot", |v| identity(v, "rootOccurrenceId", 512))
        && opt(o, "nativeProjections", |v| array_of(v, Some(64), |p| identity(p, "projectionId", 256)))
        && opt(o, "resolvedModelId", str_min1)
        && opt(o, "modelRouting", model_routing)
}

// ---------------------------------------------------------------- reader

/// The unreadable-ledger answer: Node throws and the route drops the root.
#[derive(Debug, PartialEq, Eq)]
pub struct LedgerUnreadable;

/// `automationRunsLedger.read` over the ledger's source text (`None` when the
/// file does not exist), then the route's order and limit.
pub fn parse_ledger(source: Option<&str>) -> Result<Vec<AutomationRun>, LedgerUnreadable> {
    let Some(source) = source else { return Ok(vec![]) };
    if js_trim(source).is_empty() {
        return Ok(vec![]);
    }
    let raw: Value = serde_json::from_str(source).map_err(|_| LedgerUnreadable)?;
    let Some(entries) = raw.as_array() else {
        return Ok(vec![]);
    };
    if !entries.iter().all(valid_run) {
        return Err(LedgerUnreadable);
    }
    let mut runs: Vec<AutomationRun> = entries
        .iter()
        .map(|e| AutomationRun {
            run_id: e["runId"].as_str().unwrap_or_default().to_owned(),
            automation_id: e["automationId"].as_str().unwrap_or_default().to_owned(),
            started_at: e["startedAt"].as_str().unwrap_or_default().to_owned(),
            finished_at: e["finishedAt"].as_str().map(str::to_owned),
        })
        .collect();
    // `[...runs].sort((l, r) => r.startedAt.localeCompare(l.startedAt))`, stable.
    runs.sort_by(|l, r| super::history::locale_compare(&r.started_at, &l.started_at));
    runs.truncate(LEDGER_LIMIT);
    Ok(runs)
}

/// Reads the ledger file. Node decodes it as UTF-8 (invalid bytes become
/// U+FFFD); a missing file is an empty ledger; any other failure is unreadable.
pub fn read_ledger(path: &Path) -> Result<Vec<AutomationRun>, LedgerUnreadable> {
    match std::fs::read(path) {
        Ok(bytes) => parse_ledger(Some(&String::from_utf8_lossy(&bytes))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => parse_ledger(None),
        Err(_) => Err(LedgerUnreadable),
    }
}

/// `readAutomationOriginsForRoots`: the first [`ROOT_BUDGET`] distinct truthy
/// roots in row order, each ledger read independently (an unreadable one
/// contributes nothing), folded in root order so a later root's (or a later
/// row's) claim on the same run id wins, unfinished runs only.
pub fn origins_for_roots(
    roots: &[Option<&str>],
    read: &dyn Fn(&str) -> Result<Vec<AutomationRun>, LedgerUnreadable>,
) -> HashMap<String, String> {
    let mut distinct: Vec<&str> = vec![];
    for root in roots.iter().flatten().filter(|r| !r.is_empty()) {
        if !distinct.contains(root) {
            distinct.push(root);
        }
    }
    distinct.truncate(ROOT_BUDGET);
    let mut origins = HashMap::new();
    for root in distinct {
        for run in read(root).unwrap_or_default() {
            if run.finished_at.as_deref().is_some_and(|f| !f.is_empty()) {
                continue;
            }
            origins.insert(run.run_id, run.automation_id);
        }
    }
    origins
}

/// `applyCodevalancheRunningWorkAutomationOrigins`: in place, keeping key order.
pub fn apply(items: &mut [Value], origins: &HashMap<String, String>) {
    for item in items {
        let Some(automation) = item["runId"].as_str().and_then(|id| origins.get(id)).cloned() else {
            continue;
        };
        item["origin"] = Value::String("automation".into());
        item["automationId"] = Value::String(automation);
    }
}

/// Locates a project's automation run ledger. `Ok(None)`: the ledger file
/// does not exist (an empty ledger); `Err`: it cannot be read (no badges).
pub trait AutomationLedgerLocator: Send + Sync {
    fn ledger_path(
        &self,
        ctx: &crate::AgentContext,
        workspace_id: &str,
        workspace_root: &str,
    ) -> Result<Option<PathBuf>, LedgerUnreadable>;
}

/// The production locator: the workspace's registry manifest (read-only,
/// as the route's deferred authorization reads it), its metadata storage
/// root (the project root, or the registry sidecar of an adopted folder),
/// and the contained `.creator/automations/runs.json` under it.
pub struct RegistryAutomationLedgers;
impl AutomationLedgerLocator for RegistryAutomationLedgers {
    fn ledger_path(
        &self,
        ctx: &crate::AgentContext,
        workspace_id: &str,
        workspace_root: &str,
    ) -> Result<Option<PathBuf>, LedgerUnreadable> {
        let manifest = codevalanche_projects::registry::read_manifest_raw(&ctx.projects, workspace_id)
            .map_err(|_| LedgerUnreadable)?;
        // The row's root must be this workspace's root (Node keys by root).
        let root = ctx.projects.root(&manifest).map_err(|_| LedgerUnreadable)?;
        let wanted = std::fs::canonicalize(workspace_root).map_err(|_| LedgerUnreadable)?;
        if root != wanted {
            return Err(LedgerUnreadable);
        }
        let meta = ctx.projects.metadata_root(&manifest).map_err(|_| LedgerUnreadable)?;
        let lexical = meta.join(".creator").join("automations").join("runs.json");
        if std::fs::symlink_metadata(&lexical).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
            return Ok(None);
        }
        codevalanche_projects::fs::checked_path(&meta, LEDGER_RELATIVE_PATH, false)
            .map(Some)
            .map_err(|_| LedgerUnreadable)
    }
}

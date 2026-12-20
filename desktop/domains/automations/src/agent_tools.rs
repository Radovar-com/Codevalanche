//! The automation half of the agent's tool surface.
//!
//! Node's `workspaceAgentToolAutomationTools.ts`: an agent may list and read
//! automations and their run history freely, and may perform exactly one
//! mutation, enabling or disabling one, which is refused without a replayable
//! authority grant. Creating an automation, rewriting its instructions or
//! changing its schedule has no verb: an agent that can write its own schedule
//! is a runaway.
//!
//! Each tool answers Node's `{ summary, changedPaths, payload }` over the same
//! two ledgers the routes read (`automations.json`, `runs.json`), through the
//! projections an agent sees. `savedApprovals` and the native permission are
//! never echoed. The vectors are Node's own answers
//! (`scripts/fn7/automation-tools-oracle.mts`).
//!
//! Divergence: a refused input answers `invalid_tool_input` (400); Node throws
//! the schema library's own text.
use crate::*;
use serde_json::{json, Map, Value};

pub const SOURCE: &str = "codevalanche.native-mcp-harness.automations.v1";
const AUTOMATION_LIST_MAX: u64 = 50;
const AUTOMATION_RUN_LIST_MAX: u64 = 50;
const SUMMARY_MAX: usize = 4_000;
const ERROR_MAX: usize = 2_000;

/// What a tool says when the schema refuses the input.
pub const INVALID_INPUT: &str = "invalid_tool_input";
/// `authority.denied`, with Node's sentence.
pub const AUTHORITY_DENIED: &str = "authority.denied: changing an automation's enabled state requires a replayable authority grant.";

fn invalid() -> DomainError {
    DomainError::new(400, INVALID_INPUT)
}

/// `z.number().int().min(min).max(max).prefault(default)`.
fn integer(input: &Value, key: &str, min: u64, max: u64, default: u64) -> Result<u64> {
    match input.get(key) {
        None => Ok(default),
        Some(value) => value
            .as_f64()
            .filter(|n| n.is_finite() && n.fract() == 0.0 && *n >= min as f64 && *n <= max as f64)
            .map(|n| n as u64)
            .ok_or_else(invalid),
    }
}

/// `z.string().min(1).max(200)` (the length in UTF-16 units).
fn id(value: &Value) -> Result<String> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 200)
        .map(str::to_owned)
        .ok_or_else(invalid)
}

/// `bound`: `null` for anything but text, else the text cut to `max` UTF-16
/// units with `...` after the cut.
fn bound(value: Option<&Value>, max: usize) -> Value {
    let Some(text) = value.and_then(Value::as_str) else { return Value::Null };
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() > max {
        json!(format!("{}...", String::from_utf16_lossy(&units[..max])))
    } else {
        json!(text)
    }
}

/// `value ?? null`.
fn or_null(value: Option<&Value>) -> Value {
    value.filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null)
}

/// `projectAutomation`, over a definition whose `enabled` is already the
/// effective one.
fn project_automation(a: &Automation) -> Map<String, Value> {
    let mut out = Map::new();
    let text = |value: &Option<String>| value.as_ref().map_or(Value::Null, |v| json!(v));
    for (key, value) in [
        ("id", json!(a.id)),
        ("slug", json!(a.slug)),
        ("name", json!(a.name)),
        ("description", json!(a.description)),
        ("enabled", json!(a.enabled)),
        ("trigger", a.trigger.clone()),
        ("modelId", json!(a.model_id)),
        ("connectionId", text(&a.connection_id)),
        ("harnessId", text(&a.harness_id)),
        ("reasoningEffort", text(&a.reasoning_effort)),
        ("runMode", json!(a.run_mode)),
        ("executionLocality", json!(a.execution_locality)),
        ("retryPolicy", serde_json::to_value(&a.retry_policy).unwrap_or(Value::Null)),
        ("misfirePolicy", serde_json::to_value(&a.misfire_policy).unwrap_or(Value::Null)),
        ("cooldown", serde_json::to_value(&a.cooldown).unwrap_or(Value::Null)),
        ("revision", json!(a.revision)),
        ("createdAt", json!(a.created_at)),
        ("updatedAt", json!(a.updated_at)),
    ] {
        out.insert(key.into(), value);
    }
    out
}

/// `projectAutomationRun`.
fn project_run(run: &Value) -> Value {
    let count = |key: &str| run[key].as_array().map_or(0, Vec::len);
    json!({
        "runId": run["runId"],
        "automationId": run["automationId"],
        "conversationId": or_null(run.get("conversationId")),
        "triggerFired": run["triggerFired"],
        "startedAt": run["startedAt"],
        "finishedAt": or_null(run.get("finishedAt")),
        "outcome": run["outcome"],
        "skipReason": or_null(run.get("skipReason")),
        "mode": run["mode"],
        "attempt": or_null(run.get("attempt")),
        "rootRunId": or_null(run.get("rootRunId")),
        "retryOfRunId": or_null(run.get("retryOfRunId")),
        "retryScheduledFor": or_null(run.get("retryScheduledFor")),
        "retryAttemptsExhausted": run["retryAttemptsExhausted"] == true,
        "cancelRequestedAt": or_null(run.get("cancelRequestedAt")),
        "canceledAt": or_null(run.get("canceledAt")),
        "interruptedByRestart": run["interruptedByRestart"] == true,
        "agentRunId": or_null(run.get("agentRunId")),
        "changedPathCount": count("changedPaths"),
        "findingCount": count("findings"),
        "definitionRevision": or_null(run["definition"].get("revision")),
        "definitionDigest": or_null(run["definition"].get("digest")),
        "resolvedModelId": or_null(run.get("resolvedModelId")),
        "summary": bound(run.get("summary"), SUMMARY_MAX),
        "error": bound(run.get("error"), ERROR_MAX),
    })
}

fn page(total: usize, returned: usize) -> Value {
    json!({"total": total, "returned": returned, "truncated": returned < total})
}

/// `listCodevalancheDesktopAutomations`: a definition with no permission the
/// run could use reads back disabled (a retention automation has none to need).
fn effective(mut rows: Vec<Automation>) -> Vec<Automation> {
    for a in &mut rows {
        if a.kind != "thread_retention" && !is_mission_routine_id(&a.id) && !permission_valid(a.harness_id.as_deref(), a.native_permission.as_ref()) {
            a.enabled = false;
        }
    }
    rows
}

impl AutomationDomain {
    fn tool_definitions(&self, w: &Workspace) -> Result<Vec<Automation>> {
        let store = self.store(w)?;
        let guard = store.lock()?;
        Ok(effective(guard.definitions()?))
    }
    /// `listCodevalancheDesktopAutomationRuns`: newest first, optionally one automation's.
    fn tool_runs(&self, w: &Workspace, automation_id: Option<&str>) -> Result<Vec<Value>> {
        let store = self.store(w)?;
        let guard = store.lock()?;
        Ok(guard.runs()?.into_iter().filter(|run| automation_id.is_none_or(|id| run["automationId"] == id)).collect())
    }

    /// `codevalanche_list_automations`.
    pub fn tool_list_automations(&self, w: &Workspace, input: &Value) -> Result<Value> {
        let limit = integer(input, "limit", 1, AUTOMATION_LIST_MAX, AUTOMATION_LIST_MAX)? as usize;
        let all = self.tool_definitions(w)?;
        let returned: Vec<Value> = all.iter().take(limit).map(|a| Value::Object(project_automation(a))).collect();
        Ok(json!({
            "summary": format!("Listed {} of {} workspace automations.", returned.len(), all.len()),
            "changedPaths": [],
            "payload": {"source": SOURCE, "automations": returned, "page": page(all.len(), returned.len())},
        }))
    }

    /// `codevalanche_read_automation`.
    pub fn tool_read_automation(&self, w: &Workspace, input: &Value) -> Result<Value> {
        let automation_id = id(&input["automationId"])?;
        let run_limit = integer(input, "runLimit", 0, 20, 5)? as usize;
        let automation = self
            .tool_definitions(w)?
            .into_iter()
            .find(|a| a.id == automation_id)
            .ok_or_else(|| DomainError::new(404, format!("codevalanche_automation_not_found:{automation_id}")))?;
        let runs: Vec<Value> = if run_limit == 0 {
            Vec::new()
        } else {
            self.tool_runs(w, Some(&automation.id))?.iter().take(run_limit).map(project_run).collect()
        };
        let mut projected = project_automation(&automation);
        projected.insert("instructions".into(), json!(automation.instructions));
        Ok(json!({
            "summary": format!(
                "Read automation {} (revision {}, {}).",
                automation.name,
                automation.revision,
                if automation.enabled { "enabled" } else { "disabled" }
            ),
            "changedPaths": [],
            "payload": {"source": SOURCE, "automation": projected, "recentRuns": runs},
        }))
    }

    /// `codevalanche_list_automation_runs`.
    pub fn tool_list_automation_runs(&self, w: &Workspace, input: &Value) -> Result<Value> {
        let automation_id = match input.get("automationId") {
            None => None,
            Some(value) => Some(id(value)?),
        };
        let limit = integer(input, "limit", 1, AUTOMATION_RUN_LIST_MAX, 20)? as usize;
        let all = self.tool_runs(w, automation_id.as_deref())?;
        let returned: Vec<Value> = all.iter().take(limit).map(project_run).collect();
        Ok(json!({
            "summary": format!("Read {} of {} automation run records.", returned.len(), all.len()),
            "changedPaths": [],
            "payload": {
                "source": SOURCE,
                "automationId": automation_id,
                "runs": returned,
                "page": page(all.len(), returned.len()),
            },
        }))
    }

    /// `codevalanche_set_automation_enabled`: the one mutation, and it fails
    /// closed. The grant is checked here, not trusted from upstream: with none,
    /// nothing else is looked at.
    pub fn tool_set_automation_enabled(&self, w: &Workspace, input: &Value, authority_granted: bool, now_ms: i64) -> Result<Value> {
        if !authority_granted {
            return Err(DomainError::new(403, AUTHORITY_DENIED));
        }
        let automation_id = id(&input["automationId"])?;
        if is_mission_routine_id(&automation_id) {
            return Err(DomainError::new(403, "mission_routine_read_only"));
        }
        let enabled = input["enabled"].as_bool().ok_or_else(invalid)?;
        let existing = self
            .tool_definitions(w)?
            .into_iter()
            .find(|a| a.id == automation_id)
            .ok_or_else(|| DomainError::new(404, format!("codevalanche_automation_not_found:{automation_id}")))?;
        let updated = {
            let store = self.store(w)?;
            let guard = store.lock()?;
            let mut rows = guard.definitions()?;
            let row = rows
                .iter_mut()
                .find(|a| a.id == automation_id)
                .ok_or_else(|| DomainError::new(404, format!("codevalanche_automation_update_failed:{automation_id}")))?;
            let edited = patch_definition(row, &json!({"enabled": enabled}), now_ms)?;
            self.stage_resume(w, &guard, row, &edited, now_ms)?;
            *row = edited.clone();
            guard.write_definitions(&rows)?;
            edited
        };
        Ok(json!({
            "summary": format!("{} automation {}.", if enabled { "Enabled" } else { "Disabled" }, updated.name),
            "changedPaths": [],
            "payload": {
                "source": SOURCE,
                "automation": Value::Object(project_automation(&updated)),
                "previousEnabled": existing.enabled,
            },
        }))
    }
}

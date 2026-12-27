use super::{
    build_plan, build_report, normalize_snapshot, resume_once, resume_plan, RecoveryStore,
};
use crate::{ProjectsContext, ProjectsError, ProjectsResult};
use crate::files::reply::{self as wire, Field as _};
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InventoryScope {
    WorkerAndDescendants,
    WorkerLeaseOnly,
    None,
}
#[derive(Debug, Clone)]
pub struct StopInventory {
    pub scope: Option<InventoryScope>,
    pub unavailable_reason: Option<String>,
}
impl StopInventory {
    fn coverage(&self) -> Option<InventoryScope> {
        if self
            .unavailable_reason
            .as_ref()
            .is_some_and(|s| !s.is_empty())
        {
            None
        } else {
            self.scope
        }
    }
    fn attach(&self, response: &mut Value) {
        response["inventoryScope"] = json!(self.coverage());
        response["inventoryUnavailableReason"] = json!(self.unavailable_reason);
    }
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunProcessRef {
    pub pid: u32,
    pub start_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "state",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum RunStopOutcome {
    Stopped {
        escalated_to_kill: bool,
    },
    StopFailed {
        reason: String,
        survivors: Vec<RunProcessRef>,
    },
    StopUnverified {
        reason: String,
        undetermined: Vec<RunProcessRef>,
    },
}
#[derive(Debug, Clone)]
pub struct RecoveryStopReceipt {
    pub outcome: RunStopOutcome,
    pub inventory: StopInventory,
}
impl RecoveryStopReceipt {
    fn response(self) -> ProjectsResult<Value> {
        let outcome = match self.outcome {
            RunStopOutcome::Stopped { .. }
                if self.inventory.coverage() != Some(InventoryScope::WorkerAndDescendants) =>
            {
                RunStopOutcome::StopUnverified {
                    reason: format!(
                        "inventory_scope_{}",
                        match self.inventory.coverage() {
                            Some(InventoryScope::WorkerLeaseOnly) => "worker_lease_only",
                            Some(InventoryScope::None) => "none",
                            _ => "unavailable",
                        }
                    ),
                    undetermined: vec![],
                }
            }
            outcome => outcome,
        };
        Ok(wire::RecoveryEnded {
            ok: wire::Yes,
            outcome,
            scope: self.inventory.coverage(),
            unavailable: self.inventory.unavailable_reason,
        }.emit())
    }
}

/// Implemented by the native run owner. Recovery owns decisions/persistence;
/// replay, cancellation, process inventory and actual execution retain one owner.
/// Implementations must remain in-process and must not proxy a call to Node.
pub trait RecoveryHost {
    fn replay_run(&self, ctx: &ProjectsContext, run_id: &str) -> ProjectsResult<Option<Value>>;
    fn liveness(&self, ctx: &ProjectsContext, run_id: Option<&str>) -> ProjectsResult<String>;
    /// Whether the run's conversation went on after it: a later turn means the
    /// person (or an automatic continue) already moved past this run, so it is
    /// never offered for recovery. Hosts that cannot tell answer `false`.
    fn has_later_turn(&self, _ctx: &ProjectsContext, _run_id: &str) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn changed_files(
        &self,
        ctx: &ProjectsContext,
        workspace_root: Option<&str>,
    ) -> ProjectsResult<Value>;
    fn continue_run(&self, ctx: &ProjectsContext, run_id: &str) -> ProjectsResult<Value>;
    /// Capture coverage before cancellation and expose the last observation on
    /// refusal. Coverage is never inferred from a successful stop outcome.
    fn stop_inventory(&self, ctx: &ProjectsContext, run_id: Option<&str>) -> StopInventory;
    fn stop_run(&self, ctx: &ProjectsContext, run_id: &str) -> ProjectsResult<RecoveryStopReceipt>;
}

fn configured(ctx: &ProjectsContext) -> bool {
    ctx.profile_dir.is_absolute() && !ctx.profile_dir.as_os_str().is_empty()
}
pub fn save_snapshot(ctx: &ProjectsContext, body: &Value) -> Value {
    let failed = |error: String| wire::SnapshotError { ok: wire::No, error }.emit();
    if !configured(ctx) {
        return failed("user_data_root_not_configured".into());
    }
    let decoded = normalize_snapshot(body);
    if decoded["ok"] != true {
        return failed(format!("invalid_snapshot:{}", decoded["reason"].as_str().unwrap_or("not_an_object")));
    }
    let mut result = RecoveryStore::new(ctx).save_claiming(&decoded["snapshot"], &body["takeOver"]);
    let state = result["state"].as_str().unwrap_or_default().to_owned();
    match state.as_str() {
        "saved" => wire::SnapshotSaved {
            ok: wire::Yes, state,
            revision: result["revision"].take().into(),
            saved_at: result["savedAt"].take().into(),
        }.emit(),
        "conflict" | "stale" => wire::SnapshotHeld {
            ok: wire::Yes, state,
            stored: wire::Object(result["stored"].take()),
            earlier_run: result["earlierRun"].as_bool(),
        }.emit(),
        _ => failed(result["reason"].as_str().unwrap_or("save_failed").into()),
    }
}

pub fn read_plan(ctx: &ProjectsContext, host: &dyn RecoveryHost) -> Value {
    if !configured(ctx) {
        return json!({"ok":true,"configured":false,"reason":"user_data_root_not_configured"});
    }
    let read = (|| -> ProjectsResult<Value> {
        let load = RecoveryStore::new(ctx).load();
        let snapshot = if matches!(load["state"].as_str(), Some("loaded" | "recovered")) {
            Some(&load["snapshot"])
        } else {
            None
        };
        let run_id = snapshot.and_then(|s| s["run"]["runId"].as_str());
        let replay = run_id.map(|id| host.replay_run(ctx, id));
        let replay_unreadable = matches!(replay, Some(Err(_)));
        let run_state = replay.and_then(Result::ok).flatten();
        // ui-1141 (9 Nov 2026): a liveness that cannot be read used to fail
        // the whole read (the lifecycle host is composed late), and the Studio,
        // which enables saving only after this read, then saved nothing all
        // session. It answers now; what it could not read yet is `pending`
        // below, never a reason to show anything.
        let liveness_read = host.liveness(ctx, run_id);
        let liveness_unreadable = liveness_read.is_err();
        let liveness = liveness_read.unwrap_or_else(|_| "unknown".into());
        if !["worker_live", "worker_dead", "unknown"].contains(&liveness.as_str()) {
            return Err(ProjectsError::new(
                500,
                "recovery_liveness_invalid",
                "Recovery liveness source returned an invalid state.",
            ));
        }
        let root = snapshot.and_then(|s| {
            s["run"]["workspaceRoot"]
                .as_str()
                .or_else(|| s["project"]["workspaceRoot"].as_str())
        });
        let changed = host.changed_files(ctx, root)?;
        let mut report = build_report(run_state.as_ref(), &liveness, &changed);
        if let Some(id) = run_id {
            // Recovery is offered only on evidence that the run was cut
            // (ui-1141, 9 Nov 2026). Never for a run the log ended, one whose
            // conversation went on after it, or one the store does not know.
            // While the run or its liveness cannot be read yet the answer is
            // `pending`: the Studio asks again quietly and shows nothing.
            let ended = run_state
                .as_ref()
                .is_some_and(|s| super::status_at_rest(s["status"].as_str().unwrap_or("idle")));
            let disposition = if replay_unreadable {
                "pending"
            } else if run_state.is_none() || ended || host.has_later_turn(ctx, id).unwrap_or(false) {
                "clean"
            } else if liveness_unreadable {
                // A worker may still be alive under it: nothing may be offered
                // (Continue would duplicate it) until liveness answers.
                "pending"
            } else {
                ""
            };
            report["runId"] = json!(id);
            if !disposition.is_empty() {
                report["disposition"] = json!(disposition);
                report["availableActions"] = json!([]);
            }
        }
        let plan = build_plan(snapshot, &report);
        Ok(wire::RecoveryRead {
            ok: wire::Yes,
            configured: wire::Yes,
            load: wire::RecoveryLoad(load),
            plan: wire::RecoveryPlan(plan),
            resume: wire::RecoverySteps(resume_plan(run_state.as_ref())),
        }.emit())
    })();
    read.unwrap_or_else(|error| json!({"ok":false,"error":error.message}))
}

/// The saved project and conversation alone (speed audit item 6, 2026-11-08).
///
/// The Studio's first read needs only `plan.session`, to know which project to
/// open. [`read_plan`] also replays the last run, asks its liveness and runs
/// `git status --untracked-files=all` in that run's folder for the recovery
/// card: 0.4 s on a usual boot, 6.2 s once on 8 Nov, all of it in front of the
/// window. This answers from the saved snapshot only, in the same shape, so the
/// window opens on the saved selection and the card keeps its own full read.
pub fn read_selection(ctx: &ProjectsContext) -> Value {
    if !configured(ctx) {
        return json!({"ok":true,"configured":false,"reason":"user_data_root_not_configured"});
    }
    let load = RecoveryStore::new(ctx).load();
    let snapshot = if matches!(load["state"].as_str(), Some("loaded" | "recovered")) {
        Some(&load["snapshot"])
    } else {
        None
    };
    let empty = Value::Null;
    let saved = snapshot.unwrap_or(&empty);
    json!({"ok":true,"configured":true,"scope":"selection","plan":{"session":{"project":saved["project"],"conversationId":saved["conversationId"],"draft":saved["draft"],"savedAt":saved["savedAt"]}}})
}

fn actionable_plan(
    ctx: &ProjectsContext,
    host: &dyn RecoveryHost,
    action: &str,
) -> ProjectsResult<Value> {
    let read = read_plan(ctx, host);
    if read["ok"] != true {
        return Err(ProjectsError::new(
            500,
            "",
            read["error"].as_str().unwrap_or("Recovery read failed."),
        ));
    }
    if read["configured"] != true {
        return Err(ProjectsError::new(400, "", "user_data_root_not_configured"));
    }
    let report = &read["plan"]["run"];
    if !report["availableActions"]
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == action))
    {
        return Err(ProjectsError::new(
            409,
            "",
            format!(
                "action_not_available:{action}:{}",
                report["disposition"].as_str().unwrap_or("unknown")
            ),
        ));
    }
    Ok(report.clone())
}
/// `shown_run_id` is the run the person saw when they chose Continue. Autosave
/// may have moved the saved session to another interrupted run since (they
/// opened another conversation); that run is never continued in its place.
pub fn continue_session(
    ctx: &ProjectsContext,
    token: &str,
    shown_run_id: &str,
    host: &dyn RecoveryHost,
) -> ProjectsResult<Value> {
    let token = token.trim();
    if token.is_empty() {
        return Err(ProjectsError::new(400, "", "resume_token_required"));
    }
    let shown_run_id = shown_run_id.trim();
    if shown_run_id.is_empty() {
        return Err(ProjectsError::new(400, "", "resume_run_required"));
    }
    let report = actionable_plan(ctx, host, "continue_safely")?;
    let run_id = report["runId"]
        .as_str()
        .ok_or_else(|| ProjectsError::new(409, "", "no_run_to_continue"))?;
    if run_id != shown_run_id {
        return Err(ProjectsError::new(409, "", "recovery_run_changed"));
    }
    let mut result = resume_once(ctx, run_id, token, || {
        let result = host.continue_run(ctx, run_id)?;
        if result["ok"] == false {
            return Err(ProjectsError::new(
                409,
                "",
                result["error"].as_str().unwrap_or("resume_refused"),
            ));
        }
        Ok(result)
    })
    .map_err(|error| ProjectsError::new(409, "", error.message))?;
    let state = result["state"].as_str().unwrap_or_default().to_owned();
    match state.as_str() {
        "performed" | "already_performed" => Ok(wire::ResumeDone {
            ok: wire::Yes, state, result: result["result"].take().into(),
        }.emit()),
        "uncertain" => Ok(wire::ResumeUncertain {
            ok: wire::Yes, state, claimed_at: result["claimedAt"].take().into(),
        }.emit()),
        _ => Err(ProjectsError::new(409, "", "resume_failed")),
    }
}
pub fn end_session(ctx: &ProjectsContext, host: &dyn RecoveryHost) -> ProjectsResult<Value> {
    let read = read_plan(ctx, host);
    if read["ok"] != true {
        return Err(ProjectsError::new(
            500,
            "",
            read["error"].as_str().unwrap_or("Recovery read failed."),
        ));
    }
    if read["configured"] != true {
        return Err(ProjectsError::new(400, "", "user_data_root_not_configured"));
    }
    let report = &read["plan"]["run"];
    let run_id = report["runId"].as_str();
    let inventory = host.stop_inventory(ctx, run_id);
    if !report["availableActions"]
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == "end_run"))
    {
        let mut refusal = json!({"ok":false,"error":format!("action_not_available:end_run:{}",report["disposition"].as_str().unwrap_or("unknown"))});
        inventory.attach(&mut refusal);
        return Ok(refusal);
    }
    let Some(run_id) = run_id else {
        let mut refusal = json!({"ok":false,"error":"no_run_to_end"});
        inventory.attach(&mut refusal);
        return Ok(refusal);
    };
    match host.stop_run(ctx, run_id) {
        Ok(receipt) => receipt.response(),
        Err(error) => {
            let mut refusal = json!({"ok":false,"error":error.message});
            host.stop_inventory(ctx, Some(run_id)).attach(&mut refusal);
            Ok(refusal)
        }
    }
}

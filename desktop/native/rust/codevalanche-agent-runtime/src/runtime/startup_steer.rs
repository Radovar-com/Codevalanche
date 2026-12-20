//! Explicit new Steer messages waiting for this exact native run to become ready.
//! This wakeup never starts, cancels, or replaces a run. Unknown writes are only reconciled.
use super::{
    queued_steer::{NativeSteerChannel, QueuedSteerScope, SteerChannel},
    *,
};
use crate::workspace::{ports::Scope, queue_tick::Status};
use codevalanche_projects::{ProjectsContext, ProjectsResult};

impl NativeRuntime {
    /// `None` leaves the ordinary queue policy in charge. One head per existing wakeup.
    pub fn startup_steer_head(
        &self,
        projects: &ProjectsContext,
        manifest: &Value,
        conversation: &str,
        snapshot: &Value,
    ) -> ProjectsResult<Option<Status>> {
        let pending = snapshot["rows"].as_array().into_iter().flatten().find(|row| !crate::workspace::queue::held(row));
        let reserved = snapshot["steering"].as_array().into_iter().flatten().next();
        // An unresolved preceding delivery may already have landed: never pass it.
        let row = match reserved.or(pending) {
            Some(row) => row,
            None => return Ok(None),
        };
        let payload = &row["payload"];
        let Some(run) = payload["startupSteer"]["runId"].as_str() else {
            return Ok(None);
        };
        let Some(original) = payload["startupSteer"]["messageId"].as_str() else {
            return Ok(Some(Status::Unknown));
        };
        if row["actor"] != projects.owner_id || snapshot["dispatchPaused"] == true {
            return Ok(Some(Status::Idle));
        }
        let ctx = AgentContext {
            projects: projects.clone(),
            request_id: "startup-steer-ready".into(),
            now: projects.now.clone(),
        };
        let target = self.workspace_scope(&Scope {
            ctx: projects,
            manifest,
            conversation_id: conversation,
        })?;
        let Ok(state) = self.state(&ctx, run) else {
            return Ok(Some(Status::Unknown));
        };
        state
            .assert_policy_known()
            .map_err(|e| codevalanche_projects::ProjectsError::new(e.status, e.code, e.message))?;
        let s = state.logic_view();
        if !super::workspace::same_scope(s, &target) {
            return Ok(Some(Status::Unknown));
        }
        let channel = NativeSteerChannel {
            runtime: self,
            ctx: &ctx,
        };
        let scope = QueuedSteerScope {
            workspace_id: target.workspace_id.as_str(),
            conversation_id: conversation,
            row_id: row["rowId"].as_str().unwrap_or(""),
        };
        // A persisted reservation is receipt-only, even after cancellation or restart.
        if reserved.is_some() {
            let outcome = self
                .queued_steer(&ctx, &scope, "reconcile", "", "", "", &channel)
                .map_err(|e| {
                    codevalanche_projects::ProjectsError::new(e.status, e.code, e.message)
                })?;
            return Ok(Some(if outcome.status == "delivered" {
                Status::Dispatched
            } else {
                Status::Unknown
            }));
        }
        if super::transitions::ended(s) || s["cancelRequested"] == true {
            return Ok(None);
        }
        // Only plain text whose full selection is still the running turn's selection.
        if payload["attachments"]
            .as_array()
            .is_some_and(|v| !v.is_empty())
            || payload["references"]
                .as_array()
                .is_some_and(|v| !v.is_empty())
            || payload["executionContext"]["additionalFolderPaths"]
                .as_array()
                .is_some_and(|v| !v.is_empty())
            || !payload["executionContext"]["environment"].is_null()
            || payload.get("nativeParameter").is_some()
            || payload.get("replaceRunId").is_some_and(|v| !v.is_null())
            || super::queued_steer::is_session_command(payload["body"].as_str().unwrap_or(""))
        {
            return Ok(None);
        }
        let tool = s["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .find(|t| t["capabilityId"] == "external_agent.run");
        let Some(tool) = tool else {
            return Ok(Some(Status::Idle));
        };
        let input = &tool["input"];
        let choice = input
            .get("pickedChoice")
            .or_else(|| input.get("modelChoice"))
            .unwrap_or(&s["engine"]["modelChoice"]);
        let effort = input
            .get("reasoningEffort")
            .or_else(|| input.get("effort"))
            .filter(|v| !v.is_null())
            .unwrap_or(&s["engine"]["reasoningEffort"]);
        if payload.get("modelChoice") != Some(choice)
            || payload["reasoningEffort"] != *effort
            || payload["nativePermission"] != input["nativePermission"]
        {
            return Ok(None);
        }
        // Only a definitive never-written startup refusal can get a fresh ready identity.
        // An absent receipt belongs to a newly admitted, never-attempted FIFO follower.
        if let Some(receipt) = channel.receipt(run, original) {
            if receipt["phase"] != "refused"
                || receipt["message"] != payload["body"]
                || !receipt["native"].is_null()
            {
                return Ok(Some(Status::Unknown));
            }
            if receipt["refusal"] != "run_not_live" {
                return Ok(None);
            }
        } else if payload["startupSteer"]["origin"] != "new" {
            return Ok(Some(Status::Unknown));
        }
        let delivery = format!(
            "startup_{}",
            sha256_text(&format!("{}:{}:{}", run, scope.row_id, original))
        );
        // Once this ready attempt has been refused, normal queue policy owns the row.
        // Never manufacture a new identity on each wakeup.
        if let Some(receipt) = channel.receipt(run, &delivery) {
            if receipt["phase"] == "refused" {
                return Ok(None);
            }
        }
        if !s["pendingApprovalIds"].as_array().is_none_or(Vec::is_empty)
            || s["pendingUserQuestion"]["status"] == "waiting"
        {
            return Ok(Some(Status::Idle));
        }
        if !self.actor(run).is_ok_and(|a| a.live_input_ready()) {
            return Ok(Some(Status::Idle));
        }
        let outcome = self
            .queued_startup_steer(
                &ctx,
                &scope,
                payload["id"].as_str().unwrap_or(""),
                run,
                &delivery,
                row["snapshotSha256"].as_str().unwrap_or(""),
                &channel,
            )
            .map_err(|e| codevalanche_projects::ProjectsError::new(e.status, e.code, e.message))?;
        Ok(Some(match outcome.status.as_str() {
            "delivered" => Status::Dispatched,
            "refused" => Status::Idle,
            _ => Status::Unknown,
        }))
    }
}

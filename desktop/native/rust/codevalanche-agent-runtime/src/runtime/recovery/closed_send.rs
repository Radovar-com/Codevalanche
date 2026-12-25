//! A Studio Send can outlive its worker by one journal write. Keep the
//! answer, without repeating the Send or certifying the rest of the turn.
use super::{text, AgentContext, AgentResult, NativeRuntime, RunStatus, Value};
use crate::runtime::abandoned_settlement::{
    keep_after_reconcile, keep_before_settling, STOPPED_WHEN_APP_CLOSED_REASON,
};

pub(in crate::runtime) fn resolved_send(view: &Value) -> bool {
    if RunStatus::read(view) != Some(RunStatus::Running) {
        return false;
    }
    let Some([tool]) = view["toolCalls"].as_array().map(Vec::as_slice) else { return false };
    let output = &tool["output"];
    let diff = &output["diffArtifact"];
    tool["status"] == "resolved"
        && tool["capabilityId"] == "external_agent.run"
        && tool["providerId"] == "external-agent"
        && tool["toolCallId"].as_str().and_then(|id| id.strip_prefix("external_")) == view["runId"].as_str()
        && !text(&output["assistantMessage"]).trim().is_empty()
        && output["exitCode"] == 0
        && output["codevalancheSubscriptionQuota"].is_null()
        && diff["format"] == "unified_diff"
        && diff["content"].as_str().is_some_and(str::is_empty)
        && !diff["omittedCreatedPaths"].as_array().is_some_and(|paths| !paths.is_empty())
        && !view["externalDiffDecisions"].as_array().is_some_and(|decisions| !decisions.is_empty())
        && keep_before_settling(view, false).is_none()
        && keep_after_reconcile(view, false).is_none()
        && crate::kernel::open_questions(view).is_empty()
}

fn closing_result(events: &[Value], ctx: &AgentContext, id: &str) -> bool {
    let Some(start) = events.first() else { return false };
    let payload = &start["payload"];
    if start["kind"] != "run.started"
        || payload["studioTextSend"] != true
        || payload["actor"]["id"] != ctx.projects.owner_id
        || payload["nativeRunBinding"]["tenantId"].as_str().is_some_and(|tenant| tenant != ctx.projects.tenant_id)
        || payload["sendAdmissionKey"].as_str().is_none_or(str::is_empty)
    {
        return false;
    }
    // A previous recovery may itself have crashed after taking the expired lease.
    let mut tail = events.iter().rev().skip_while(|e| e["kind"] == "lease.takeover");
    let (Some(result), Some(exit)) = (tail.next(), tail.next()) else { return false };
    let tool = format!("external_{id}");
    let matches_tool = |e: &Value| {
        e["runId"] == id && e["payload"]["toolCallId"] == tool
            && e["payload"]["capabilityId"] == "external_agent.run"
            && e["payload"]["providerId"] == "external-agent"
    };
    result["kind"] == "tool.resolved" && matches_tool(result)
        && exit["kind"] == "tool.exited" && matches_tool(exit) && exit["payload"]["exitCode"] == 0
        && tail.any(|event| event["kind"] == "tool.started" && matches_tool(event))
}

impl NativeRuntime {
    /// Called only under the run transition lock. A still valid journal grant
    /// can outlast the worker lease. Wait for both, even after a hard close.
    pub(super) fn stop_closed_send(
        &self, ctx: &AgentContext, id: &str, events: &[Value], sequence: Option<u64>,
    ) -> AgentResult<bool> {
        if sequence.is_none() || events.last().and_then(|e| e["seq"].as_u64()) != sequence
            || !closing_result(events, ctx, id) || self.store.runtime_truth()?["truthMode"] != "durable"
        {
            return Ok(false);
        }
        let at = self.clock.now();
        if self.foreign_grant_expired(id, &at)? == Some(false)
            || self.run_worker_active(id) || self.read_state_snapshot(id)?.1 != sequence
        {
            return Ok(false);
        }
        self.cancel_with_lease_takeover(id, STOPPED_WHEN_APP_CLOSED_REASON, &at, true)?;
        Ok(true)
    }
}

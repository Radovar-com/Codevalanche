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
    payload["actor"]["id"] == ctx.projects.owner_id
        && payload["nativeRunBinding"]["tenantId"].as_str().is_none_or(|tenant| tenant == ctx.projects.tenant_id)
        && ends_on_a_send_result(events, id)
}

fn ends_on_a_send_result(events: &[Value], id: &str) -> bool {
    let Some(start) = events.first() else { return false };
    let payload = &start["payload"];
    if start["kind"] != "run.started"
        || payload["studioTextSend"] != true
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

/// The app was killed one write earlier still, in `tool.exited` itself. What is written just before it says the same:
/// the agent's own successful end of its turn, then, as the last word, that it left nothing running (`actor_parked`).
fn ended_without_its_exit(events: &[Value], last: &Value, tool_id: &str) -> bool {
    last["kind"] == "evidence.added" && last["payload"]["kind"] == "harness_background" && last["payload"]["toolCallId"] == tool_id
        && serde_json::from_str::<Value>(text(&last["payload"]["content"])).is_ok_and(|left| left["taskCount"] == 0)
        && crate::runtime::native_final_answer::project(events, tool_id).is_some()
}

/// The app was killed while it stored the result: the agent's clean end (`tool.exited`, 0) is in the journal, or was
/// the write cut (`ended_without_its_exit`), and the large write after it was rolled back. The answer is whole in the
/// journal, so these are the missing writes, in order. `None` when the end is not proven clean, nothing was said, or
/// the stored result would leave a run that nobody ends.
fn unstored_result(id: &str, view: &Value, events: &[Value]) -> Option<Vec<(&'static str, Value)>> {
    if RunStatus::read(view) != Some(RunStatus::Running) || view["cancelRequested"] == true {
        return None;
    }
    let (at, tool) = view["toolCalls"].as_array()?.iter().enumerate().rfind(|(_, tool)| tool["status"] == "running")?;
    let last = events.iter().rfind(|e| e["kind"] != "lease.takeover")?;
    let exited = last["kind"] == "tool.exited" && last["payload"]["exitCode"] == 0 && last["payload"]["toolCallId"] == tool["toolCallId"];
    if !exited && !ended_without_its_exit(events, last, text(&tool["toolCallId"])) {
        return None;
    }
    let mut answer = super::interrupted_answer(events, &tool["toolCallId"]);
    let mut output = serde_json::json!({"worktreePath":text(&view["workspace"]["rootRef"]).trim_start_matches("local:"),"exitCode":0,
        "diffArtifact":{"artifactId":"diff_external_agent","format":"unified_diff","content":"","unavailable":true},
        "evidenceCount":events.iter().filter(|e| e["kind"] == "evidence.added").count()});
    if let Some(last_words) = crate::runtime::native_final_answer::project(events, text(&tool["toolCallId"])) {
        output["assistantTranscript"] = answer.into();
        answer = codevalanche_agent_process::redaction::answer(&last_words.text);
        output["nativeFinalAnswer"] = last_words.provenance;
    }
    if answer.trim().is_empty() {
        return None;
    }
    output["assistantMessage"] = answer.into();
    let mut payload = crate::runtime::execution::identity(tool);
    payload["output"] = output;
    // Read back as it will stand: only a result the rules below can end is stored.
    let mut stored = view.clone();
    stored["toolCalls"][at]["status"] = "resolved".into();
    stored["toolCalls"][at]["output"] = payload["output"].clone();
    let mut missing = vec![("tool.resolved", payload)];
    if !exited {
        let mut exit = crate::runtime::execution::identity(tool);
        exit["exitCode"] = 0.into();
        missing.insert(0, ("tool.exited", exit));
    }
    let mut journal = events.to_vec();
    journal.extend(missing.iter().map(|(kind, payload)| serde_json::json!({"runId":id,"kind":kind,"payload":payload})));
    let ends = if super::is_received_send(events) {
        resolved_send(&stored) && ends_on_a_send_result(&journal, id)
    } else {
        unfinished_result(&stored, &journal).is_some()
    };
    ends.then_some(missing)
}

/// The same one missing write in a turn that no Studio Send started (Missions, an automation, the queue). Missions and
/// the automations already read it as ended; the screens read the run, which stayed "running" for up to 48 hours.
/// The answer: the result was stored, after the agent's own clean end, and only `run.finished` is left to write.
fn unfinished_result<'a>(view: &'a Value, events: &[Value]) -> Option<&'a Value> {
    if RunStatus::read(view) != Some(RunStatus::Running) || view["cancelRequested"] == true {
        return None;
    }
    let tools = view["toolCalls"].as_array()?;
    let tool = tools.last().filter(|_| tools.iter().all(|tool| !matches!(text(&tool["status"]), "requested" | "running" | "needs_verification")))?;
    let ended = |kind: &str| events.iter().rposition(|e| e["kind"] == kind && e["payload"]["toolCallId"] == tool["toolCallId"]
        && (kind != "tool.exited" || e["payload"]["exitCode"] == 0));
    (tool["status"] == "resolved" && tool["capabilityId"] == "external_agent.run" && tool["providerId"] == "external-agent"
        && tool["output"]["codevalancheSubscriptionQuota"].is_null()
        && ended("tool.exited").is_some_and(|exit| Some(exit) > ended("tool.started") && Some(exit) < ended("tool.resolved"))
        && keep_before_settling(view, false).is_none() && keep_after_reconcile(view, false).is_none()
        && crate::kernel::open_questions(view).is_empty())
        .then_some(tool)
}

impl NativeRuntime {
    /// Stores that result; true when it did. Under the run transition lock, its worker known to be gone.
    pub(super) fn store_unstored_result(&self, id: &str, view: &Value, events: &[Value]) -> AgentResult<bool> {
        let Some(missing) = unstored_result(id, view, events) else { return Ok(false) };
        for (kind, payload) in missing {
            self.commit_tool(id, kind, &payload, &self.clock.now())?;
        }
        Ok(true)
    }
    /// Writes what the turn's own end writes after its result (`finish_actor`). Under the run transition lock.
    pub(super) fn finish_unfinished_result(&self, id: &str, view: &Value, events: &[Value]) -> AgentResult<bool> {
        let Some(tool) = unfinished_result(view, events) else { return Ok(false) };
        if !self.record_external_diff(id, text(&tool["toolCallId"]), &tool["output"], &self.clock.now())? {
            return Ok(false);
        }
        self.commit(id, "run.finished", &serde_json::json!({"reason":"external_agent_conversation_completed"}), &self.clock.now())?;
        Ok(true)
    }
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

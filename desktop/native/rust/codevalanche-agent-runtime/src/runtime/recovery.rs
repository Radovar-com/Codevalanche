use super::transitions::{fail, text};
use super::*;
use crate::kernel::RunStatus;
use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;
mod closed_send;
pub(super) use closed_send::resolved_send;
fn uncertain(state: &Value) -> Option<&Value> {
    state["toolCalls"]
        .as_array()?
        .iter()
        .find(|t| t["toolCallId"] == state["recovery"]["uncertainToolCallId"])
}
fn native(state: &Value) -> bool {
    uncertain(state).is_some_and(|t| {
        t["capabilityId"] == "external_agent.run" && t["providerId"] == "external-agent"
    })
}
/// The choice of a run left on Automatic: it names an agent and never a model.
fn on_automatic(state: &Value) -> Option<&Value> {
    [&state["engine"]["modelChoice"], &uncertain(state)?["input"]["modelChoice"]].into_iter().find(|choice| choice["kind"] == "agent_default")
}
fn source(state: &Value) -> bool {
    native(state)
        && uncertain(state).is_some_and(|t| {
            !text(&t["input"]["prompt"]).trim().is_empty()
                && (!text(&t["input"]["selectedModelId"]).trim().is_empty()
                    || !text(&state["engine"]["selectedModelId"]).trim().is_empty()
                    || on_automatic(state).is_some())
        })
        && text(&state["workspace"]["rootRef"])
            .strip_prefix("local:")
            .is_some_and(|s| !s.trim().is_empty())
}
/// The format of a plan line in an agent's output.
pub(super) const AGENT_PLAN: &str = "codevalanche.agent_plan.v1";
fn plans(state: &Value, events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .filter(|e| {
            e["kind"] == "tool.stdout"
                && e["payload"]["toolCallId"] == state["recovery"]["uncertainToolCallId"]
        })
        .flat_map(|e| text(&e["payload"]["chunk"]).lines())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|p| {
            p["format"] == AGENT_PLAN
                && matches!(text(&p["source"]), "claude_cli" | "codex_app_server" | "acp_agent")
                && p["steps"].is_array()
                && !text(&p["planId"]).is_empty()
                && chrono::DateTime::parse_from_rfc3339(text(&p["updatedAt"])).is_ok()
        })
        .collect()
}
fn trail(state: &Value, events: &[Value]) -> bool {
    let harness = state["engine"]["modelChoice"]["harnessId"]
        .as_str()
        .or_else(|| uncertain(state).and_then(|t| t["input"]["modelChoice"]["harnessId"].as_str()))
        .unwrap_or("");
    matches!(harness, "claude-code" | "codex") || !plans(state, events).is_empty()
}
pub fn verify_mode(state: &Value, events: &[Value]) -> Option<&'static str> {
    if RunStatus::read(state) != Some(RunStatus::Interrupted)
        || state["recovery"].is_null()
        || !state["recovery"]["finding"].is_null()
        || !native(state)
    {
        None
    } else if trail(state, events) {
        Some("record")
    } else if source(state) {
        Some("agent")
    } else {
        None
    }
}
pub fn choices(state: &Value, events: &[Value]) -> Vec<&'static str> {
    if RunStatus::read(state) != Some(RunStatus::Interrupted) || state["recovery"].is_null() {
        return vec![];
    }
    if !native(state) {
        return vec!["stop"];
    }
    let mut out = vec![];
    if source(state) {
        out.push("continue")
    }
    if verify_mode(state, events).is_some() {
        out.push("verify")
    }
    if source(state) {
        out.push("repeat")
    }
    out.push("stop");
    out
}
pub fn check_step(state: &Value, events: &[Value]) -> Value {
    let mut trail = trail(state, events);
    let mut last = Value::Null;
    let mut current = Value::Null;
    if trail {
        for plan in plans(state, events) {
            current = if plan["activity"]["kind"] == "thinking" {
                Value::Null
            } else {
                plan["activity"].clone()
            };
            if !current.is_null() {
                last = current.clone();
            }
        }
    }
    // A harness that supports plans is not proof that the claimed Send
    // reached it, or that a step completed before the connection dropped.
    if last.is_null() && events.first().is_some_and(|e| e["payload"]["sendAdmissionKey"].is_string()) {
        trail = false;
    }
    json!({"verification":if !trail{"inconclusive"}else if last.is_null()||current.is_null(){"confirmed_succeeded"}else{"confirmed_failed"},"finding":{"stepTrail":trail,"lastStepKind":last["kind"],"lastStepTarget":last["target"],"lastStepToolName":last["toolName"],"lastStepFinished":if last.is_null(){Value::Null}else{json!(current.is_null())}}})
}

// Only public, committed assistant deltas of the interrupted tool. Its
// projected stdout is a bounded tail and can omit the start of the reply.
fn interrupted_answer(events: &[Value], tool_id: &Value) -> String {
    let mut answer = String::new();
    for event in events {
        let payload = &event["payload"];
        if event["kind"] != "tool.stdout" || payload["toolCallId"] != *tool_id
            || payload["capabilityId"] != "external_agent.run" || payload["providerId"] != "external-agent"
        {
            continue;
        }
        let Ok(frame) = serde_json::from_str::<Value>(text(&payload["chunk"])) else { continue };
        if frame["format"] == "codevalanche.assistant_delta.v1" {
            answer.push_str(text(&frame["text"]));
        }
    }
    answer
}
/// Node `CODEVALANCHE_AGENT_RUN_START_TIMED_OUT_REASON`.
pub const RUN_START_TIMED_OUT_REASON: &str = "codevalanche_agent_run_start_timed_out";
/// Node `CODEVALANCHE_AGENT_RUN_START_GRACE_MS`: 30 s since 1.1.19 (LOT2
/// 0001; it was 2 min). The drive writes `tool.started` seconds after the
/// admission, so a message whose turn never came no longer reads "working"
/// for minutes before it fails.
const RUN_START_GRACE_MS: i64 = 30_000;
/// Node `isCodevalancheAgentRunNeverStartedPastGrace`: a running run with no
/// stop asked, nothing pending, only requested tools, no tool ever started or
/// entered its provider, and a last event at least the grace period old.
fn never_started_past_grace(state: &Value, events: &[Value], now: &str) -> bool {
    if RunStatus::read(state) != Some(RunStatus::Running) || state["cancelRequested"] == true {
        return false;
    }
    if state["pendingApprovalIds"]
        .as_array()
        .is_some_and(|ids| !ids.is_empty())
        || !state["pendingUserQuestion"].is_null()
    {
        return false;
    }
    if !state["toolCalls"]
        .as_array()
        .into_iter()
        .flatten()
        .all(|tool| tool["status"] == "requested")
    {
        return false;
    }
    if events
        .iter()
        .any(|e| matches!(text(&e["kind"]), "tool.started" | "tool.provider_entered"))
    {
        return false;
    }
    let millis = |value: &str| {
        chrono::DateTime::parse_from_rfc3339(value)
            .ok()
            .map(|t| t.timestamp_millis())
    };
    match (
        events.last().and_then(|e| e["ts"].as_str()).and_then(millis),
        millis(now),
    ) {
        (Some(last), Some(now)) => now - last >= RUN_START_GRACE_MS,
        _ => false,
    }
}
/// A Studio Send whose delivery to the agent was claimed and never proven: the run journal has
/// `sendDelivery: claimed` and no `delivered` after it.
///
/// Nobody drives such a run again. The restart path re-drives a received Send only while it is
/// unclaimed (`resume_received_send`), because a claimed one may already have reached the agent and
/// a second delivery would run the same message twice. That is right, and it left a hole: if the app
/// died in the second between the claim and the agent's start, the run stayed "running" with no
/// owner, and the conversation behind it stayed busy until the 48-hour settlement.
fn claimed_send_without_delivery(id: &str, events: &[Value]) -> bool {
    if !events.first().is_some_and(|e| e["payload"]["sendAdmissionKey"].is_string()) {
        return false;
    }
    let facts = super::hosted_runs::SendDeliveryFacts::read(id, events);
    facts.claim_seq.is_some() && facts.delivered_seq.is_none()
}
fn is_received_send(events: &[Value]) -> bool {
    events.first().is_some_and(|e| e["payload"]["sendAdmissionKey"].is_string())
}
impl NativeRuntime {
    pub fn reconcile(&self, ctx: &AgentContext, id: &str) -> AgentResult<WireProjection> {
        self.reconcile_at_sequence(ctx, id).map(|(state, _)| state)
    }
    pub(crate) fn reconcile_at_sequence(&self, ctx: &AgentContext, id: &str) -> AgentResult<(WireProjection, Option<u64>)> {
        self.reconcile_with(Some(ctx), id)
    }
    /// The same rule for the process's own startup reconciliation, which asks
    /// about every run of the journal without a tenant (Node's
    /// `reconcileCodevalancheAgentApiRuntimeInterruptedRuns(deps, runId)`).
    pub(crate) fn reconcile_unattended(&self, id: &str) -> AgentResult<WireProjection> {
        self.reconcile_with(None, id).map(|(state, _)| state)
    }
    fn reconcile_with(&self, ctx: Option<&AgentContext>, id: &str) -> AgentResult<(WireProjection, Option<u64>)> {
        let (state, sequence) = match ctx {
            Some(ctx) => self.state_with_sequence(ctx, id)?,
            None => self.read_state_snapshot(id)?,
        };
        // Ordinary polling, including the authorization reads, does not
        // serialize with Stop. Only reconciliation that may write needs the
        // conversation gate, where the decision is made on current facts.
        if self.reconciliation_read_only(id, &state)? {
            return Ok((state, sequence));
        }
        let transition = self.transition_for_run(id)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let (state, sequence) = self.read_state_snapshot(id)?;
        if self.reconciliation_read_only(id, &state)? {
            return Ok((state, sequence));
        }
        let leases = WorkerLeases::current(self.store.journal_root())?;
        let live = leases.liveness(id, &self.clock.now())?;
        if matches!(live, "live" | "unknown") {
            return Ok((state, sequence));
        }
        let events = self.store.read_run(id)?;
        let stored = self.store_unstored_result(id, state.logic_view(), &events)?;
        let (state, sequence, events) = if stored {
            let (state, sequence) = self.read_state_snapshot(id)?;
            (state, sequence, self.store.read_run(id)?)
        } else {
            (state, sequence, events)
        };
        let s = state.logic_view();
        // The startup Send owner can still drive the same received command. A
        // claimed attempt without native proof stays unknown across a restart.
        let received_send = is_received_send(&events);
        if let Some(ctx) = ctx.filter(|_| received_send && resolved_send(s)) {
            state.assert_policy_known()?;
            if self.stop_closed_send(ctx, id, &events, sequence)? {
                return self.read_state_snapshot(id);
            }
            return Ok((state, sequence));
        }
        if !received_send && self.finish_unfinished_result(id, s, &events)? {
            return self.read_state_snapshot(id);
        }
        if let (Some(ctx), [only]) = (ctx, events.as_slice()) {
            if received_send && RunStatus::read(s) == Some(RunStatus::Running) {
                // Best effort: a refused repair (a locked transcript, a full
                // disk) must not turn every read of this run into an error.
                // The run stays as it was and the next reconcile tries again.
                match self.finish_unissued_text_send(ctx, id, &state, only) {
                    Ok(true) => return self.read_state_snapshot(id),
                    Ok(false) => {}
                    Err(error) => super::run_trace::trace(id, "unissued_send_repair_failed",
                        json!({"code": error.code})),
                }
            }
        }
        // 27 Nov 2026 (hard-kill probe on the installed 1.1.76, 2 of 2): the app was killed one
        // second after Send, right after the claim. After the restart the turn had `run.started`,
        // `tool.requested` and two checkpoints, nothing else, for ever; every new message of that
        // conversation sat at "Starting". A claimed Send with no proof of delivery is not re-driven
        // by anyone (see `claimed_send_without_delivery`), so past the same grace it ends here like
        // any other admitted run nothing drove. The worker is already known to be gone (above), and
        // a run this process is executing never reaches this point (`reconciliation_read_only`).
        // The message is not sent again: the person sees that the turn did not start and decides.
        let nobody_will_drive_it = !received_send || claimed_send_without_delivery(id, &events);
        if nobody_will_drive_it && never_started_past_grace(s, &events, &self.clock.now()) {
            // Node Lot G — G1 (TR-05): an admitted run nothing ever drove.
            for tool in s["toolCalls"].as_array().into_iter().flatten() {
                self.commit_tool(id,"tool.failed",&json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":"run_failed_before_tool_start","message":"The run failed before this tool started."}}),&self.clock.now())?;
            }
            self.commit(
                id,
                "run.failed",
                &json!({"reason": RUN_START_TIMED_OUT_REASON}),
                &self.clock.now(),
            )?;
            return self.read_state_snapshot(id);
        }
        // Whether every agent this restart interrupts was parked at a native
        // approval only the owner could answer. Such an agent could do nothing
        // past its request, and the request is denied below, so its outcome is
        // known and a Stop over it is confirmed (cancelled_historical_runs).
        // An agent that was working freely keeps E3.3's uncertain Stop.
        let mut outcome_unknown = s["toolCalls"].as_array().into_iter().flatten().any(|t| t["status"] == "needs_verification");
        for tool in s["toolCalls"].as_array().into_iter().flatten().filter(|t| {
            t["status"] == "running"
                && t["capabilityId"] == "external_agent.run"
                && t["providerId"] == "external-agent"
        }) {
            if !events.iter().any(|e| {
                e["kind"] == "tool.started" && e["payload"]["toolCallId"] == tool["toolCallId"]
            }) {
                continue;
            }
            let mut parked = false;
            for approval in events.iter().filter(|e| {
                e["kind"] == "approval.requested"
                    && e["payload"]["toolCallId"] == tool["toolCallId"]
                    && e["payload"]["nativeRequest"].is_object()
            }) {
                let mut p = approval["payload"].clone();
                if s["pendingApprovalIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|a| a == &p["approvalId"])
                {
                    parked = true;
                    p["grant"] = json!("deny");
                    p["reason"] = json!("Native request expired because its runtime restarted.");
                    self.commit(id, "approval.rejected", &p, &self.clock.now())?;
                }
            }
            let mut payload = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":"external_agent_interrupted_by_runtime_restart","message":"Codevalanche restarted while the external agent was running."}});
            // N16: whoever started the turn (a Send, Missions, an automation).
            let answer = interrupted_answer(&events, &tool["toolCallId"]);
            if !answer.trim().is_empty() {
                payload["output"] = json!({"assistantMessage":answer});
            }
            self.commit_tool(id, "tool.failed", &payload, &self.clock.now())?;
            outcome_unknown |= !parked;
        }
        if s["cancelRequested"] == true {
            // E3.3: the restart cannot know whether the agent's process ended.
            // A Stop over that uncertain outcome stays interrupted, as a live
            // Stop does, and is never written as a confirmed cancellation.
            super::transitions::cancel_journal_at_boundary(&self.store, id, "user", &self.clock.now(), outcome_unknown)?;
        }
        self.read_state_snapshot(id)
    }

    fn reconciliation_read_only(&self, id: &str, state: &WireProjection) -> AgentResult<bool> {
        let state = state.logic_view();
        // SOL-24n 0008: a question still waiting is no reason to leave the run
        // alone. Asked by an agent that runs here (or whose worker is live), it
        // stays as it is below; asked by an agent this restart ended, the run is
        // written interrupted with the question kept, so the answer starts a new
        // turn that carries it (`resume_after_unwaited_question`) instead of
        // being recorded on a run nobody drives any more.
        let status = RunStatus::read(state);
        if status.is_some_and(RunStatus::is_terminal) || status == Some(RunStatus::Interrupted) {
            return Ok(true);
        }
        let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
        Ok(runs.get(id).is_some_and(|run| run.executing))
    }

    pub fn recover(
        self: &Arc<Self>,
        ctx: &AgentContext,
        id: &str,
        body: &Value,
    ) -> AgentResult<WireProjection> {
        let state = self.state(ctx, id)?;
        state.assert_policy_known()?;
        let s = state.logic_view();
        let events = self.store.read_run(id)?;
        let decision = text(&body["decision"]);
        if RunStatus::read(s) != Some(RunStatus::Interrupted) {
            return Err(fail("run_not_interrupted"));
        }
        if !choices(s, &events).contains(&decision) {
            return Err(fail("recovery_choice_not_offered"));
        }
        if decision == "verify" && verify_mode(s, &events) == Some("record") {
            let checked = check_step(s, &events);
            self.commit(id,"run.recovery.decision",&json!({"decision":"verify","uncertainToolCallId":s["recovery"]["uncertainToolCallId"],"verification":checked["verification"],"finding":checked["finding"]}),&ctx.now)?;
            return self.state_unchecked(id);
        }
        let handoff = if decision == "stop" {
            None
        } else if let Some(handoff) = body["handoffRunId"].as_str() {
            let next = self.state(ctx, handoff)?;
            if handoff == id || next.logic_view()["workspace"] != s["workspace"] {
                return Err(fail("recovery_handoff_run_invalid"));
            }
            Some(handoff.to_owned())
        } else {
            let tool = uncertain(s).ok_or_else(|| fail("recovery_tool_not_found"))?;
            let mut input = tool["input"].clone();
            let prompt = match decision {
                "continue" => "Continue where you left off. My earlier instructions still apply.",
                "verify" => "Check whether your last step finished.",
                _ => text(&input["prompt"]),
            }
            .to_owned();
            input["prompt"] = json!(prompt);
            if decision != "repeat" {
                input["displayPrompt"] = json!(prompt);
                input["attachmentIds"] = json!([]);
                input["attachmentBatchId"] = Value::Null;
            }
            let started=self.admit(ctx,&json!({"action":"start_run","admissionKey":format!("recovery-{id}-{decision}-{}",ctx.request_id),"workspace":s["workspace"],"goal":prompt,"engine":s["engine"],"retryOfRunId":id}))?;
            self.request_tool(ctx,&started.run_id,&json!({"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"toolInput":input}))?;
            self.execute(ctx, &started.run_id)?;
            Some(started.run_id)
        };
        let transition = self.transition_for_run(id)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let mut payload = json!({"decision":decision,"uncertainToolCallId":s["recovery"]["uncertainToolCallId"],"verification":s["recovery"]["verification"]});
        if let Some(handoff) = handoff {
            payload["handoffRunId"] = json!(handoff);
        }
        self.commit(id, "run.recovery.decision", &payload, &ctx.now)?;
        cancel_journal(
            &self.store,
            id,
            match decision {
                "continue" => "recovery_continued_in_new_run",
                "repeat" => "recovery_repeated_in_new_run",
                "verify" => "recovery_checked_in_new_run",
                _ => "user_stopped_after_recovery",
            },
            &ctx.now,
        )?;
        let settled = self.state_unchecked(id)?;
        drop(_serial);
        // A new Send also chooses Stop for the interrupted run. No worker
        // survives to publish its partial answer once Studio shows the next run.
        // Never replace an existing reply or fail the new Send on a write error.
        let view = settled.logic_view();
        if decision == "stop" && RunStatus::read(view) == Some(RunStatus::Cancelled) && native(view) {
            if let Some(answer) = partial_answer(view) {
                if let Ok(scope) = self.authorize_state(ctx, view) {
                    let _ = self.persist_terminal(ctx, &scope, id, view, Some(answer), true);
                }
            }
        }
        Ok(settled)
    }
}

pub(super) fn partial_answer(state: &Value) -> Option<&str> {
    uncertain(state)?["output"]["assistantMessage"].as_str().filter(|s| !s.trim().is_empty())
}

/// JS `typeof v === "string" && v.trim() ? v : null`.
fn read_text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !crate::projection::js_trim(s).is_empty())
}

fn recovery_context_prompt(state: &Value, original: &str, decision: &str, shown: &str) -> Option<String> {
    // One durable request and its projected recovery facts survive a fresh
    // harness thread. Keep the person's short recovery sentence for display.
    let completed: Vec<&str> = state["toolCalls"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|tool| tool["status"] == "resolved")
        .filter_map(|tool| read_text(&tool["toolCallId"]))
        .collect();
    let context = json!({
        "originalUserIntent": original,
        "sourceRunId": state["runId"],
        "decision": decision,
        "recoveryReply": shown,
        "uncertainToolCallId": state["recovery"]["uncertainToolCallId"],
        "lastConfirmedToolCallId": state["recovery"]["lastConfirmedToolCallId"],
        "completedToolCallIds": completed,
        "verification": state["recovery"]["verification"],
        "finding": state["recovery"]["finding"],
        "handoffRunId": state["recovery"]["handoffRunId"],
    });
    let context = serde_json::to_string(&context).ok()?;
    Some(format!(
        "{shown}\n\nRecovery context records prior user intent and observed run facts. Follow the recovery decision above. \
         Do not repeat completed work. Verify uncertain effects before any retry. \
         A previous approval is not a grant to this replacement process. If the current permission policy requires approval, obtain a new live approval before protected actions.\n\
         <codevalanche-recovery-context>\n{context}\n</codevalanche-recovery-context>"
    ))
}
/// `buildCodevalancheAgentRecoveryRunRequest`: what the new run for Continue,
/// Repeat or an asked-the-agent Verify is started with, read from the
/// interrupted step itself; `None` when this run cannot carry it.
pub fn recovery_run_request(state: &Value, decision: &str, display_prompt: &str) -> Option<Value> {
    use crate::projection::js_trim;
    if !native(state) {
        return None;
    }
    let input = uncertain(state)?["input"].as_object()?;
    let get = |key: &str| input.get(key).cloned().unwrap_or(Value::Null);
    let owned = |value: Value| read_text(&value).map(str::to_owned);
    let prompt = owned(get("prompt"))?;
    let root = read_text(&state["workspace"]["rootRef"]).and_then(|r| r.strip_prefix("local:")).map(js_trim)?;
    if root.is_empty() {
        return None;
    }
    let selected = owned(get("selectedModelId"))
        .map(|s| js_trim(&s).to_owned())
        .or_else(|| state["engine"]["selectedModelId"].as_str().map(js_trim).filter(|s| !s.is_empty()).map(str::to_owned));
    let automatic = on_automatic(state).filter(|_| selected.is_none());
    if selected.is_none() && automatic.is_none() {
        return None;
    }
    let choice = get("modelChoice");
    let model_choice = if let Some(automatic) = automatic {
        automatic.clone()
    } else if !state["engine"]["modelChoice"].is_null() {
        state["engine"]["modelChoice"].clone()
    } else if choice.is_object()
        && ["connectionId", "driverId", "modelId"].iter().all(|k| choice[*k].is_string())
    {
        choice
    } else {
        Value::Null
    };
    let visible = owned(get("companionSourcePrompt"))
        .or_else(|| owned(get("displayPrompt")))
        .unwrap_or_else(|| prompt.clone());
    let mode = get("mode")
        .as_str()
        .filter(|m| ["write", "evaluate", "plan", "chat"].contains(m))
        .unwrap_or("chat")
        .to_owned();
    let repeat = decision == "repeat";
    let execution_prompt = if repeat {
        prompt.clone()
    } else {
        recovery_context_prompt(state, &prompt, decision, display_prompt)?
    };
    let attachment_ids: Vec<Value> = if repeat {
        get("attachmentIds")
            .as_array()
            .into_iter()
            .flatten()
            .filter(|id| read_text(id).is_some())
            .cloned()
            .collect()
    } else {
        vec![]
    };
    let record = |key: &str| {
        let value = get(key);
        if value.is_object() { value } else { Value::Null }
    };
    let effort = owned(get("reasoningEffort"))
        .map(Value::from)
        .or_else(|| Some(state["engine"]["reasoningEffort"].clone()).filter(|v| !v.is_null()))
        .unwrap_or(Value::Null);
    let mut out = serde_json::Map::new();
    out.insert("workspaceRoot".into(), json!(root));
    out.insert("conversationId".into(), Some(state["workspace"]["conversationId"].clone()).filter(|v| !v.is_null()).unwrap_or(Value::Null));
    out.insert("prompt".into(), json!(execution_prompt));
    out.insert("displayPrompt".into(), json!(if repeat { visible.as_str() } else { display_prompt }));
    if let Some(selected) = selected {
        out.insert("selectedModelId".into(), json!(selected));
    }
    out.insert("modelChoice".into(), model_choice);
    out.insert("reasoningEffort".into(), effort);
    out.insert("mode".into(), json!(mode));
    out.insert("nativePermission".into(), record("nativePermission"));
    out.insert("nativeParameter".into(), record("nativeParameter"));
    let execution = record("executionContext");
    if !execution.is_null() {
        out.insert("executionContext".into(), execution);
    }
    out.insert("attachmentBatchId".into(), if repeat { owned(get("attachmentBatchId")).map(Value::from).unwrap_or(Value::Null) } else { Value::Null });
    out.insert("attachmentIds".into(), Value::Array(attachment_ids));
    Some(Value::Object(out))
}

#[cfg(test)]
mod start_grace_tests {
    use super::{claimed_send_without_delivery, never_started_past_grace};
    use serde_json::json;

    /// The four events the killed turn left behind, as read from the probe's profile
    /// (the lab profile profil-s1-27132402 of 27 Nov 2026, run ...35097796), payloads cut to what is read here.
    fn the_killed_turn() -> (&'static str, Vec<serde_json::Value>) {
        let id = "run_99c37c131bd027c3117ca8d0b5a63da4428a7391d587fd4e588c483835097796";
        let tool = format!("external_{id}");
        (id, vec![
            json!({"seq":1,"kind":"run.started","ts":"2026-11-27T11:24:54.213Z","payload":{"sendAdmissionKey":"cq_fixture","admissionRequestId":"send_fixture"}}),
            json!({"seq":2,"kind":"tool.requested","ts":"2026-11-27T11:24:54.213Z","payload":{"toolCallId":tool}}),
            json!({"seq":3,"kind":"run.checkpointed","ts":"2026-11-27T11:24:54.868Z","payload":{"sendDelivery":"ready","toolCallId":tool}}),
            json!({"seq":4,"kind":"run.checkpointed","ts":"2026-11-27T11:24:55.017Z","payload":{"sendDelivery":"claimed","toolCallId":tool,"messageUuid":"fixture"}}),
        ])
    }

    #[test]
    fn a_send_claimed_and_never_delivered_is_a_run_nobody_will_drive() {
        let (id, events) = the_killed_turn();
        assert!(claimed_send_without_delivery(id, &events));
        // Thirty seconds after its last event it is past the grace, like any run nothing drove.
        let state = json!({"status":"running","toolCalls":[{"status":"requested"}],"pendingApprovalIds":[]});
        assert!(!never_started_past_grace(&state, &events, "2026-11-27T11:25:24.000Z"));
        assert!(never_started_past_grace(&state, &events, "2026-11-27T11:25:25.017Z"));
    }

    #[test]
    fn a_send_still_unclaimed_or_proven_delivered_is_left_to_its_owner() {
        let (id, events) = the_killed_turn();
        // Unclaimed: the restart path re-drives it.
        assert!(!claimed_send_without_delivery(id, &events[..3]));
        // Delivered: the agent has it; this is an interrupted turn, not one that never started.
        let mut delivered = events.clone();
        delivered.push(json!({"seq":5,"kind":"run.checkpointed","ts":"2026-11-27T11:24:55.500Z",
            "payload":{"sendDelivery":"delivered","claimSeq":4,"toolCallId":format!("external_{id}")}}));
        assert!(!claimed_send_without_delivery(id, &delivered));
        // Not a Studio Send at all: the older rule already covers it.
        let mut plain = events.clone();
        plain[0]["payload"] = json!({});
        assert!(!claimed_send_without_delivery(id, &plain));
    }

    #[test]
    fn a_run_nothing_drove_is_past_the_grace_after_30_seconds() {
        let state = json!({"status":"running","toolCalls":[{"status":"requested"}],"pendingApprovalIds":[]});
        let events = [json!({"kind":"tool.requested","ts":"2026-11-03T12:00:00.000Z"})];
        assert!(!never_started_past_grace(&state, &events, "2026-11-03T12:00:29.000Z"));
        assert!(never_started_past_grace(&state, &events, "2026-11-03T12:00:30.000Z"));
        let started = [events[0].clone(), json!({"kind":"tool.started","ts":"2026-11-03T12:00:01.000Z"})];
        assert!(!never_started_past_grace(&state, &started, "2026-11-03T12:05:00.000Z"));
    }
}

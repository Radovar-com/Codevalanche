//! Retained Agent API actions over the canonical native owner.
use super::{
    transitions::{fail, text},
    NativeRuntime,
};
use crate::{
    kernel::{RunStatus, WireProjection},
    projection::truthy,
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::sync::Arc;

fn payload_errors(payload: &Value, now: &str) -> Vec<&'static str> {
    let mut errors = vec![];
    if !truthy(&payload["action"]) {
        errors.push("missing_action");
    }
    match text(&payload["action"]) {
        "start_run" => {
            if !truthy(&payload["workspace"]["id"]) {
                errors.push("missing_workspace_id");
            }
            if !truthy(&payload["workspace"]["rootRef"]) {
                errors.push("missing_workspace_root_ref");
            }
        }
        "request_tool" => {
            if !truthy(&payload["capabilityId"]) {
                errors.push("missing_capability_id");
            }
            if !truthy(&payload["providerId"]) {
                errors.push("missing_provider_id");
            }
            if payload
                .get("deadlineAt")
                .is_some_and(|value| !value.is_null())
                && super::operations::infer_deadline(&Value::Null, payload.get("deadlineAt"), now)
                    .is_err()
            {
                errors.push("invalid_operation_deadline");
            }
        }
        "grant_approval" => {
            if !truthy(&payload["approvalId"]) {
                errors.push("missing_approval_id");
            }
            if !truthy(&payload["scope"]) {
                errors.push("missing_approval_scope");
            }
        }
        "answer_user_question" => {
            if !truthy(&payload["requestId"]) {
                errors.push(codevalanche_agent_control::questions::MISSING_REQUEST);
            }
            if !payload["answers"].is_object() && !payload["answers"].is_array() && !payload["elicitation"].is_object() {
                errors.push(codevalanche_agent_control::questions::MISSING_ANSWERS);
            }
        }
        "recover_run" => {
            if !matches!(
                text(&payload["decision"]),
                "continue" | "verify" | "repeat" | "stop"
            ) {
                errors.push("invalid_recovery_decision");
            }
            if payload.get("handoffRunId").is_some_and(|id| {
                !id.as_str().is_some_and(|id| {
                    !id.is_empty()
                        && id.len() <= 160
                        && id
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                })
            }) {
                errors.push("invalid_recovery_handoff_run");
            }
        }
        "record_budget_updated" => {
            if !truthy(&payload["budget"]["budgetId"]) {
                errors.push("missing_budget_id");
            }
            if !truthy(&payload["budget"]["metric"]) {
                errors.push("missing_budget_metric");
            }
            if !payload["budget"]["current"].is_number() {
                errors.push("missing_budget_current");
            }
        }
        "record_external_diff_decided" => {
            for (field, error) in [
                ("approvalId", "missing_external_diff_approval_id"),
                ("toolCallId", "missing_external_diff_tool_call_id"),
                ("artifactId", "missing_external_diff_artifact_id"),
                ("result", "missing_external_diff_result"),
            ] {
                if !truthy(&payload["decision"][field]) {
                    errors.push(error);
                }
            }
        }
        "record_evidence" => {
            if !truthy(&payload["evidence"]["kind"]) {
                errors.push("missing_evidence_kind");
            }
            if !payload["evidence"]["content"].is_string() {
                errors.push("missing_evidence_content");
            }
        }
        _ => {}
    }
    errors
}

impl NativeRuntime {
    fn api_open_state(&self, ctx: &AgentContext, id: &str) -> AgentResult<WireProjection> {
        let state = self.state(ctx, id)?;
        state.assert_policy_known()?;
        if let Some(terminal) = self.store.read_run(id)?.iter().find(|event| {
            matches!(
                text(&event["kind"]),
                "run.finished" | "run.failed" | "run.cancelled"
            )
        }) {
            return Err(fail(&format!(
                "{}{id}:{}",
                super::TERMINAL_ERROR_PREFIX,
                text(&terminal["kind"])
            )));
        }
        Ok(state)
    }

    /// The incumbent owner's `requestCancel`. `autoCancelIfSafe` is declared
    /// by the API but ignored by the owner, so it is ignored here too.
    fn api_request_cancel(
        &self,
        ctx: &AgentContext,
        id: &str,
        payload: &Value,
    ) -> AgentResult<WireProjection> {
        let reason = payload["reason"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("user");
        let withdrawn = {
            let transition = self.transition_for_run(id)?;
            let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let wire = self.api_open_state(ctx, id)?;
            let running = wire.logic_view()["toolCalls"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|tool| tool["status"] == "running");
            // #53: a desktop Stop that found the answer complete keeps it.
            if running && self.actor(id).is_ok_and(|actor| actor.answered_stop()) {
                return self.state_unchecked(id);
            }
            // Appended unconditionally: the journal validator refuses a duplicate.
            self.commit(id, "run.cancel.requested", &json!({"reason":reason}), &ctx.now)?;
            let state = self.state_unchecked(id)?.logic_view().clone();
            let mut withdrawn = Vec::new();
            for pending in crate::kernel::open_questions(&state) {
                let request_id = text(&pending["requestId"]);
                self.commit(id,"user_question.cancelled",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"]}),&ctx.now)?;
                let live = self
                    .questions
                    .lock()
                    .map_err(|_| fail("run_owner_poisoned"))?
                    .withdraw(Some(id), request_id, false, None)
                    .is_some();
                if live {
                    self.deliver_harness_question(id, request_id, None);
                    withdrawn.extend(self
                        .native_requests
                        .lock()
                        .map_err(|_| fail("run_owner_poisoned"))?
                        .remove(&(id.to_string(), request_id.to_string())));
                } else {
                    // Nobody waits in this process: the waiting turn's tool ends.
                    let tool = self.state_unchecked(id)?.logic_view()["toolCalls"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|tool| tool["toolCallId"] == pending["toolCallId"])
                        .cloned();
                    if let Some(tool) = tool.filter(|tool| {
                        !matches!(text(&tool["status"]), "failed" | "resolved")
                    }) {
                        self.commit_tool(id,"tool.failed",&json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":"ask_user_question_cancelled","message":"The user cancelled the pending question."}}),&ctx.now)?;
                    }
                }
            }
            // R2-F3: `api_action` stops a turn-scoped actor before this
            // intent is journaled. An actor that already parked after that
            // Stop (its CLI kept, n10 NATIV) found no intent then and left
            // its stop pending; nothing else settles it, so the run stayed
            // "canceling" for good. Settle it here, as the owner's Stop does.
            let scope = self.authorize_state(ctx, &state)?;
            let mut current = ctx.clone();
            current.now = self.clock.now();
            current.projects.now = current.now.clone();
            self.settle_retained_stop(&current, &scope, id)?;
            self.settle_cancel_terminal(id, &ctx.now)?;
            withdrawn
        };
        for native in withdrawn {
            // A withdrawn live question ends the native prompt in the harness's
            // own words, exactly as the incumbent bridges answer it.
            let (result, error) = if native["_protocol"] == "codex" && native["method"] == super::native_controls::CODEX_MCP_ELICITATION {
                // n10 V5: a stopped run cancels the server's form, in MCP's words.
                (super::codex_elicitation::withdrawn(), None)
            } else if native["_protocol"] == "codex" {
                (
                    Value::Null,
                    Some(json!({"code":-32001,"message":format!("Codevalanche cannot relay the native Codex CLI request {} to the user yet; the harness owns this decision. Set an approval policy in your own Codex config to run unattended.", text(&native["method"]))})),
                )
            } else {
                (
                    json!({"behavior":"deny","message":"Tool permission request aborted","interrupt":true}),
                    None,
                )
            };
            let _ = self.control(
                id,
                crate::actors::ControlCommand::Respond {
                    id: native["id"].clone(),
                    result,
                    error,
                },
            );
        }
        // A cooperative stop has nobody to finish its running native tool
        // after the desktop restarted. Reconcile that historical turn now,
        // after recording intent; live or uncertain workers keep their own
        // safe boundary. Reconcile rechecks ownership under its lock.
        let state = if self.run_worker_active(id) {
            self.state_unchecked(id)?
        } else {
            self.reconcile(ctx, id)?
        };
        if super::transitions::ended(state.logic_view()) {
            if let Some(run) = self
                .owned
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .get(id)
            {
                // Native host custody only; no transcript or queue semantics.
                if !run.executing && run.actor.is_none() {
                    run.reservation.settle(true, false)?;
                }
            }
        }
        Ok(state)
    }

    /// The incumbent `settleRunTerminalIfNeeded`, in its order.
    pub(super) fn settle_cancel_terminal(&self, id: &str, now: &str) -> AgentResult<()> {
        let state = self.state_unchecked(id)?.logic_view().clone();
        if self.store.read_run(id)?.iter().any(|event| {
            matches!(
                text(&event["kind"]),
                "run.finished" | "run.failed" | "run.cancelled"
            )
        }) {
            return Ok(());
        }
        let tools = state["toolCalls"].as_array().cloned().unwrap_or_default();
        let settle_requested = |terminal: &str| -> AgentResult<()> {
            for tool in tools.iter().filter(|tool| tool["status"] == "requested") {
                let (code, message) = if terminal == "cancelled" {
                    ("run_cancelled_before_tool_start", crate::invocation::CANCELLED_BEFORE_TOOL_START)
                } else {
                    ("run_failed_before_tool_start", "The run failed before this tool started.")
                };
                self.commit_tool(id,"tool.failed",&json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":code,"message":message}}),now)?;
            }
            Ok(())
        };
        let failed = RunStatus::read(&state) == Some(RunStatus::Failed);
        let reason = state["failedReason"]
            .as_str()
            .filter(|r| !r.is_empty())
            .unwrap_or("run_failed")
            .to_string();
        let unconfirmed_cleanup = matches!(
            state["failedReason"].as_str(),
            Some("codex_cli_process_tree_cleanup_failed" | "claude_cli_process_tree_termination_failed")
        );
        if failed && unconfirmed_cleanup {
            settle_requested("failed")?;
            self.commit(id, "run.failed", &json!({"reason":reason}), now)?;
            return Ok(());
        }
        if state["cancelRequested"] == true
            && !tools.iter().any(|tool| tool["status"] == "running")
        {
            settle_requested("cancelled")?;
            self.commit(id, "run.cancelled", &json!({"reason":"safe_boundary_reached"}), now)?;
            return Ok(());
        }
        if failed {
            settle_requested("failed")?;
            self.commit(id, "run.failed", &json!({"reason":reason}), now)?;
        }
        Ok(())
    }

    /// Returns the canonical action projection. Transport owners separately
    /// await the execution cycle and project quota pauses before a final reply.
    pub fn api_action(
        self: &Arc<Self>,
        ctx: &AgentContext,
        id: &str,
        payload: &Value,
    ) -> AgentResult<WireProjection> {
        let errors = payload_errors(payload, &ctx.now);
        if !errors.is_empty() {
            return Err(fail(&errors.join(",")));
        }
        let action = text(&payload["action"]);
        if action == "start_run" {
            return Ok(self.admit(ctx, payload)?.state);
        }
        if matches!(action, "get_state" | "list_events") {
            return self.state(ctx, id);
        }
        if action == "request_cancel" {
            // S4 (#07): a requested cancel (the Coordinator's Stop) reaches the
            // turn's processes at once, as the owner's Stop does, also when the
            // turn already answered while its command still runs (a terminal
            // run, refused below). Read access to the run is checked first.
            self.state(ctx, id)?;
            if let Ok(actor) = self.actor(id) {
                if actor.stops_turn_only() && (actor.is_alive() || actor.is_retained()) {
                    actor.stop();
                } else if !actor.stops_turn_only()
                    && actor.is_retained()
                    && self.store.read_run(id)?.iter().any(|event| {
                        matches!(text(&event["kind"]), "run.finished" | "run.failed" | "run.cancelled")
                    })
                {
                    // n10 NATIV / B2-stop2: the Coordinator's Stop on an
                    // answered turn is accepted and ends nothing, as the
                    // owner's Stop (`cancel`): what the agent started stays
                    // until the agent is closed.
                    actor.stop();
                }
            }
        }
        match self.api_open_state(ctx, id) {
            // n10 V5: a late answer to a form whose run ended reads as closed.
            Err(error) if action == "answer_user_question" && payload["elicitation"].is_object() && super::codex_elicitation::run_ended(&error.code) => {
                return Err(super::codex_elicitation::closed())
            }
            opened => opened?,
        };
        match action {
            "request_tool" => self.request_tool(ctx, id, payload),
            "run_next_actions" => self.execute(ctx, id),
            "recover_run" => self.recover(ctx, id, payload),
            "grant_approval" => self.approve(ctx, id, payload),
            // The generic Agent API is the journal owner's requestCancel only;
            // the desktop Stop (actor abort, queue pause) is a separate route.
            "request_cancel" => self.api_request_cancel(ctx, id, payload),
            "answer_user_question" => self.question(ctx, id, payload),
            // LOT2 0001: a refusal of a run nothing started ends it failed.
            "finish_run" if payload["failed"] == true => self.finish_failed(ctx, id, payload),
            "finish_run"
            | "record_budget_updated"
            | "record_evidence"
            | "record_external_diff_decided" => {
                let transition = self.transition_for_run(id)?;
                let serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
                let wire = self.api_open_state(ctx, id)?;
                let state = wire.logic_view();
                let (kind, body) = match action {
                    "finish_run" => {
                        if RunStatus::read(state) == Some(RunStatus::Failed) {
                            drop(serial);
                            self.settle_denied(ctx, id)?;
                            return Err(fail(&format!("run_terminal:{id}:run.failed")));
                        }
                        if state["cancelRequested"] == true {
                            return Err(fail(&format!("run_cancel_requested:{id}")));
                        }
                        if state["toolCalls"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|tool| matches!(text(&tool["status"]), "requested" | "running"))
                            || state["pendingApprovalIds"]
                                .as_array()
                                .is_some_and(|ids| !ids.is_empty())
                            || state["externalDiffDecisions"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .any(|decision| decision["status"] == "requested")
                        {
                            return Err(fail(&format!("run_has_pending_actions:{id}")));
                        }
                        (
                            "run.finished",
                            json!({"reason":payload.get("reason").filter(|value| truthy(value)).cloned().unwrap_or(json!("completed"))}),
                        )
                    }
                    "record_budget_updated" => ("budget.updated", payload["budget"].clone()),
                    "record_evidence" => ("evidence.added", payload["evidence"].clone()),
                    _ => ("external_diff.decided", payload["decision"].clone()),
                };
                self.commit(id, kind, &body, &ctx.now)?;
                self.state_unchecked(id)
            }
            // The retained API accepts future truthy action names as a read.
            _ => self.state(ctx, id),
        }
    }
}

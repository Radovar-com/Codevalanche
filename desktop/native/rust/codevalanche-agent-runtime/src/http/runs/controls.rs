use super::edge;
use super::service::{encoded, reply, RunsService};
use crate::{
    actors::ControlReply,
    ports::ModelChoice,
    projection::{js_trim, text},
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
fn choice(value: &Value) -> ModelChoice {
    ModelChoice {
        connection_id: text(&value["connectionId"]).into(),
        driver_id: text(&value["driverId"]).into(),
        model_id: text(&value["modelId"]).into(),
        harness_id: text(&value["harnessId"]).into(),
    }
}
fn applied(reply: ControlReply) -> Value {
    match reply {
        ControlReply::Accepted => json!({"ok":true,"applied":"live"}),
        ControlReply::NextTurn => json!({"ok":true,"applied":"next_turn","reason":"run_not_live"}),
        ControlReply::Indeterminate => {
            json!({"ok":true,"applied":"next_turn","reason":"no_answer"})
        }
        ControlReply::Refused(reason) => json!({"ok":true,"applied":"next_turn","reason":reason}),
    }
}
impl RunsService {
    /// POST `runs/[runId]/subagents`: one of a live run's own agents,
    /// addressed directly (stopped, or told something).
    /// Each control is traced (`subagent.control`) under the user-data folder.
    pub(super) fn subagents(&self, user_data: &std::path::Path, id: &str, body: &Value) -> crate::http::response::AgentResponse {
        let Some(command) = crate::actors::subagent::command(body) else {
            return reply(400, json!({"ok":false,"error":"subagent_control_invalid"}), false);
        };
        let result = self.runtime.subagent_control(id, command);
        let (child, stop) = (body["childId"].as_str().unwrap_or(""), body["action"] == "stop");
        crate::run_trace::subagent_control(user_data, id, child, stop, result.as_ref().err().map(String::as_str));
        match result {
            Ok(()) => reply(200, json!({"ok":true}), false),
            Err(error) => reply(409, json!({"ok":false,"error":error}), false),
        }
    }
    pub(super) fn live_control(
        &self,
        ctx: &AgentContext,
        id: &str,
        tail: &str,
        body: &Value,
    ) -> AgentResult<crate::http::response::AgentResponse> {
        let state = self.runtime.state(ctx, id)?;
        let model = &state.logic_view()["engine"]["modelChoice"];
        let mut result = if tail == "effort" {
            let mut input =
                json!({"runId":id,"runModelChoice":model,"pickedModelChoice":body["modelChoice"]});
            if let Some(effort) = body.get("effort") {
                input["effort"] = effort.clone();
            }
            let base = edge::effort_without_worker(&input);
            if base["ok"] == true && base["reason"] == "run_not_live" {
                applied(self.runtime.effort(
                    ctx,
                    id,
                    choice(&body["modelChoice"]),
                    edge::effort_level(body.get("effort")).unwrap(),
                )?)
            } else {
                base
            }
        } else {
            let harness = text(&model["harnessId"]);
            let base = edge::permission_without_worker(
                &json!({"runId":id,"harnessId":harness,"permission":body["permission"]}),
            );
            if base["ok"] == true && base["reason"] == "run_not_live" {
                let reply = self.runtime.permission_mode(
                    ctx,
                    id,
                    choice(model),
                    edge::permission_mode(&body["permission"], harness).unwrap(),
                )?;
                // 1.1.70 review #10: a level the CLI took live outlives a restart.
                if reply == crate::actors::ControlReply::Accepted {
                    if let Some(ledger) = crate::actors::parked::process_ledger() {
                        let _ = ledger.note_live_permission(id, &body["permission"]);
                    }
                }
                applied(reply)
            } else {
                // A CLI that takes the pick for its next turn: if a restart
                // cuts this turn, the one that resumes it is that next turn.
                // A wider pick waits for the person's own message: the turn
                // resumes in the mode it was sent with.
                if base["reason"] == "harness_applies_next_turn" {
                    let sent = state.logic_view()["toolCalls"].as_array().into_iter().flatten().rev()
                        .find(|call| call["capabilityId"] == "external_agent.run")
                        .map(|call| call["input"]["nativePermission"].clone());
                    let picked = body["permission"].clone();
                    let next = if crate::runtime::restart_resume::no_wider(sent.as_ref().unwrap_or(&Value::Null), &picked) { Some(picked) } else { sent };
                    if let (Some(next), Some(ledger)) = (next, crate::actors::parked::process_ledger()) {
                        let _ = ledger.note_live_permission(id, &next);
                    }
                }
                base
            }
        };
        let status = if result["ok"] == true { 200 } else { 400 };
        result["runId"] = json!(id);
        Ok(reply(status, result, false))
    }
    pub(super) fn steer(
        &self,
        ctx: &AgentContext,
        id: &str,
        body: &Value,
    ) -> AgentResult<crate::http::response::AgentResponse> {
        let message = text(&body["message"]);
        if js_trim(message).is_empty() {
            return Ok(reply(
                400,
                json!({"ok":false,"runId":id,"error":"steer_message_required"}),
                false,
            ));
        }
        let identity = js_trim(text(&body["messageId"]));
        if !regex::Regex::new("^[A-Za-z0-9_-]{1,200}$")
            .unwrap()
            .is_match(identity)
        {
            return Ok(reply(
                400,
                json!({"ok":false,"runId":id,"error":"steer_message_identity_required"}),
                false,
            ));
        }
        // Files riding a steer and stop-and-redirect ("now") are resolved by the
        // Node owner only (steering stage 4). Never deliver the words without
        // them: a definite refusal sends the message to the queue with its files.
        if body["attachmentIds"].as_array().is_some_and(|ids| !ids.is_empty())
            || body["materials"].as_array().is_some_and(|items| !items.is_empty())
        {
            return Ok(reply(
                409,
                json!({"ok":false,"runId":id,"error":"steer_attachments_unsupported"}),
                false,
            ));
        }
        if body["mode"] == "now" {
            return Ok(reply(
                409,
                json!({"ok":false,"runId":id,"error":"steer_now_unsupported"}),
                false,
            ));
        }
        let input = json!({"action":body["action"],"message":message,"messageId":identity});
        let outcome = self.runtime.steer(ctx, id, &input)?;
        let receipt = &outcome["receipt"];
        let message_id = format!("desktop-run-steer:{id}:{identity}");
        let accepted = outcome["status"] == "accepted" && receipt["native"].is_object();
        let at = if accepted {
            receipt["native"]["acceptedAt"].as_str().unwrap_or(&ctx.now)
        } else {
            &ctx.now
        };
        let mut response = json!({"ok":accepted,"runId":id});
        let status = if accepted {
            200
        } else {
            let error = crate::runtime::queued_steer::reported_refusal(&outcome);
            response["error"] = json!(format!("steer_{error}"));
            if matches!(error, "delivery_indeterminate" | "delivery_failed") {
                503
            } else {
                409
            }
        };
        response["messageId"] = json!(message_id);
        response["createdAt"] = json!(at);
        if !receipt.is_null() {
            response["receipt"] = receipt.clone();
        }
        encoded(status, response, None, &[], false)
    }
}

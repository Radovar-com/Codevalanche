pub(super) mod control_reply;
pub(super) mod permission_contract;
pub(super) mod steer_contract;
mod steer_reply;

use super::edge;
use super::service::RunsService;
use crate::{
    actors::ControlReply,
    ports::ModelChoice,
    projection::text,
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
            return control_reply::invalid_control();
        };
        let result = self.runtime.subagent_control(id, command);
        let (child, stop) = (body["childId"].as_str().unwrap_or(""), body["action"] == "stop");
        crate::run_trace::subagent_control(user_data, id, child, stop, result.as_ref().err().map(String::as_str));
        control_reply::subagent(result)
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
        let result = if tail == "effort" {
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
        Ok(control_reply::live_setting(id, result))
    }
    pub(super) fn steer(
        &self,
        ctx: &AgentContext,
        id: &str,
        body: &Value,
    ) -> AgentResult<crate::http::response::AgentResponse> {
        let deliver = |input: &Value| self.runtime.steer(ctx, id, input);
        steer_reply::respond(id, &ctx.now, body, deliver, |message_id, action| self.runtime.unread_message(id, message_id, action))
    }
}

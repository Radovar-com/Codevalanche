//! An ordinary question and an elicitation share the run's answer route.
use super::{
    service::{encoded, reply, RunsService},
    unwaited_approval::LateAnswer,
};
use crate::{
    http::response::AgentResponse,
    kernel::{RunStatus, WireProjection},
    runtime::codex_elicitation as forms,
    AgentContext, AgentResult,
};
use codevalanche_agent_control::questions;
use serde_json::{json, Value};
use wire::{AnswerEnvelope, Handoff, QuestionFailure, QuestionReceipt, QuestionRequest};

mod contract;
mod wire;
#[cfg(test)]
mod tests;

pub(super) fn operation_contract() -> Value {
    contract::operation()
}

fn answered(request_id: &str, run_id: &str, state: &WireProjection) -> AgentResult<AgentResponse> {
    let receipt = QuestionReceipt { request_id: Some(request_id), ok: true, run_id };
    encoded(200, json!(receipt), Some(state), &[], false)
}

fn carried(run_id: &str, next_run_id: &str) -> AgentResponse {
    let answer = AnswerEnvelope {
        receipt: QuestionReceipt { request_id: None, ok: true, run_id },
        outcome: Handoff { delivered: false, resumed: true, next_run_id },
    };
    reply(200, json!(answer), false)
}

fn refused(request_id: &str, run_id: &str, error: &str) -> AgentResponse {
    let failure = AnswerEnvelope {
        receipt: QuestionReceipt { request_id: Some(request_id), ok: false, run_id },
        outcome: QuestionFailure { error, details: None::<&Value> },
    };
    reply(200, json!(failure), false)
}

fn form_refusal(request_id: &str, run_id: &str, error: &crate::AgentError) -> AgentResponse {
    let failure = AnswerEnvelope {
        receipt: QuestionReceipt { request_id: Some(request_id), ok: false, run_id },
        outcome: QuestionFailure { error: &error.code, details: Some(error.details.as_ref()) },
    };
    reply(error.status, json!(failure), false)
}

impl RunsService {
    pub(super) fn post_question(
        &self,
        ctx: &AgentContext,
        id: &str,
        body: &Value,
    ) -> AgentResult<Option<AgentResponse>> {
        let mut context = ctx.clone();
        if let Some(request_id) = QuestionRequest::envelope_id(body) {
            context.request_id = request_id;
        }
        let request = match QuestionRequest::read(body) {
            Ok(request) => request,
            Err(error) => return Ok(Some(refused(&context.request_id, id, &error))),
        };
        // Reconcile before looking for a live waiter. A restarted turn can
        // carry a text answer, but cannot take over a server's form.
        if !request.elicitation.is_object() {
            let _ = self.runtime.reconcile(&context, id);
            let interrupted = self.runtime.state(&context, id).is_ok_and(|state| {
                let view = state.logic_view();
                (RunStatus::read(view) == Some(RunStatus::Interrupted)
                    || view["recovery"]["handoffRunId"].is_string())
                    && view["pendingUserQuestion"]["status"] == "waiting"
            });
            if interrupted {
                if let Some(late) = self.resume_after_unwaited_question(&context, id, body) {
                    return self.late_answer(&context, id, late).map(Some);
                }
            }
        }
        let response = match self.runtime.api_action(&context, id, &request.payload()) {
            Ok(state) => answered(&context.request_id, id, &state)?,
            Err(error) if error.code.starts_with("elicitation_") => {
                form_refusal(&context.request_id, id, &error)
            }
            Err(error) => {
                // A failed delivery may have interrupted a previously live turn.
                // Invalid choices and identity mismatches are final refusals.
                if !matches!(
                    error.code.as_str(),
                    questions::ANSWER_INVALID | questions::IDENTITY_MISMATCH
                ) {
                    if let Some(late) = self.resume_after_unwaited_question(&context, id, body) {
                        return self.late_answer(&context, id, late).map(Some);
                    }
                }
                refused(&context.request_id, id, &error.message)
            }
        };
        Ok(Some(response))
    }

    fn late_answer(
        &self,
        ctx: &AgentContext,
        id: &str,
        late: LateAnswer,
    ) -> AgentResult<AgentResponse> {
        match late {
            LateAnswer::Carried(next) => Ok(carried(id, &next)),
            LateAnswer::AlreadyAnswered => {
                Ok(refused(&ctx.request_id, id, questions::ALREADY_SETTLED))
            }
            LateAnswer::Kept => answered(&ctx.request_id, id, &self.runtime.state(ctx, id)?),
        }
    }
}

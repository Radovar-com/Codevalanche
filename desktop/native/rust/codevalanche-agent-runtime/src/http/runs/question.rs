//! An ordinary question and an elicitation share the run's answer route.
#[cfg(test)]
use super::action_reply::mutations::{choose, Source};
use super::{
    action_contract::{ActionContract, ACTION_SUCCESS_STATUS},
    action_reply::{Flag, Question, Writer},
    service::RunsService,
    unwaited_approval::LateAnswer,
};
use crate::{
    http::response::AgentResponse,
    kernel::{RunStatus, WireProjection},
    runtime::codex_elicitation as forms,
    AgentContext, AgentResult,
};
use codevalanche_agent_control::questions;
#[cfg(test)]
use serde_json::json;
use serde_json::Value;
use wire::{Carried, Details, QuestionRequest, Recorded, Refused};

#[cfg(test)]
pub(super) type QuestionSample = wire::Recorded<'static>;
type Reply = Writer<Question>;

mod contract;
mod wire;
#[cfg(test)]
mod tests;

pub(super) fn operation_contract() -> ActionContract {
    contract::operation()
}

fn answered(request_id: &str, run_id: &str, state: &WireProjection) -> AgentResult<AgentResponse> {
    let receipt = Recorded { request_id, ok: Flag::<true>, run_id };
    Reply::send_state(ACTION_SUCCESS_STATUS, receipt, Some(state))
}

fn carried(run_id: &str, next_run_id: &str) -> AgentResponse {
    let receipt = Carried {
        ok: Flag::<true>, run_id, delivered: Flag::<false>, resumed: Flag::<true>, next_run_id,
    };
    Reply::send(ACTION_SUCCESS_STATUS, receipt)
}

fn refused(request_id: &str, run_id: &str, error: &str) -> AgentResponse {
    let refusal = Refused { request_id, ok: Flag::<false>, run_id, error, details: None };
    Reply::send(200, refusal)
}

fn form_refusal(request_id: &str, run_id: &str, error: &crate::AgentError) -> AgentResponse {
    let code = error.code.as_str();
    #[cfg(test)]
    let code = choose(Source::MessageAsCode, code, error.message.as_str());
    let refusal = Refused {
        request_id, ok: Flag::<false>, run_id, error: code,
        details: Some(Details::read(error.details.as_ref())),
    };
    Reply::send(error.status, refusal)
}

#[cfg(test)]
pub(in crate::http::runs) fn emission_samples() -> Vec<AgentResponse> {
    let mut state = WireProjection::empty();
    std::sync::Arc::make_mut(&mut state.state)["runId"] = json!("run_1");
    let mut invalid = crate::AgentError::new(400, forms::CONTENT_INVALID, "invalid field");
    invalid.details = Some(json!({"field":"n","rule":"required"}));
    vec![
        answered("req_1", "run_1", &state).expect("recorded question"),
        carried("run_1", "run_2"),
        refused("req_1", "run_1", questions::ALREADY_SETTLED),
        form_refusal("req_1", "run_1", &forms::closed()),
        form_refusal("req_1", "run_1", &invalid),
    ]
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

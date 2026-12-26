//! The owner's answer to a run waits its turn when another automation works in the same
//! folder: written on the run at once, given to the agent later. Who decides that is the
//! automations' scheduler, through the hook its composition installs; without one, and for
//! a run that is no automation's, every answer goes at once.
use super::{transitions::{fail, text}, NativeRuntime};
use crate::{kernel::WireProjection, provider_routes::harness_telemetry, AgentContext, AgentError, AgentResult};
use serde_json::{json, Value};
use std::sync::{Arc, OnceLock};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnswerTurn {
    /// Now; [`AnswerTurns::done`] follows.
    Goes,
    /// Later, through [`NativeRuntime::deliver_answer`].
    Waits,
    /// Nobody keeps it: it goes now, and nothing follows.
    Free,
}

pub trait AnswerTurns: Send + Sync {
    /// Keeps `answer` to `key` of the run, before anything else is done with it.
    fn arrives(&self, run_id: &str, key: &str, answer: &Value) -> AnswerTurn;
    /// It was given (`works`), or refused.
    fn done(&self, run_id: &str, key: &str, works: bool);
    /// Whether an answer to this run is still on its way.
    fn keeps(&self, run_id: &str) -> bool;
}

#[derive(Default)]
pub(super) struct AnswerHook(OnceLock<Box<dyn AnswerTurns>>);

const APPROVAL: &str = "approval";
const QUESTION: &str = "question";
/// A usage limit's reset is no answer, but it lets the agent work again as one does.
const LIMIT: &str = "limit";

impl NativeRuntime {
    /// Installed once, by the composition.
    pub fn set_answer_turns(&self, hook: Box<dyn AnswerTurns>) {
        let _ = self.answer_turns.0.set(hook);
    }
    fn answer_arrives(&self, run_id: &str, kind: &str, id: &str, body: &Value) -> (String, AnswerTurn) {
        let key = format!("{kind}:{id}");
        let turn = self.answer_turns.0.get().map_or(AnswerTurn::Free, |hook| hook.arrives(run_id, &key, &json!({"kind": kind, "body": body})));
        (key, turn)
    }
    fn answer_done(&self, run_id: &str, key: &str, works: bool) {
        if let Some(hook) = self.answer_turns.0.get() {
            hook.done(run_id, key, works);
        }
    }
    pub(super) fn answer_kept(&self, run_id: &str) -> bool {
        self.answer_turns.0.get().is_some_and(|hook| hook.keeps(run_id))
    }

    /// Writes an answer with `record`, then gives it with `give` when its turn is now.
    /// `None`: it is written and waits.
    fn in_turn<R, G>(&self, id: &str, kind: &str, key: &str, body: &Value, record: impl FnOnce() -> AgentResult<R>, give: impl FnOnce(R) -> AgentResult<G>) -> AgentResult<Option<G>> {
        let (key, turn) = self.answer_arrives(id, kind, key, body);
        let recorded = record();
        let recorded = match recorded {
            Ok(recorded) => recorded,
            Err(error) => {
                if turn != AnswerTurn::Free {
                    self.answer_done(id, &key, false);
                }
                return Err(error);
            }
        };
        if turn == AnswerTurn::Waits {
            self.say_answer_waits(id);
            return Ok(None);
        }
        let given = give(recorded);
        if turn == AnswerTurn::Goes {
            self.answer_done(id, &key, given.is_ok());
        }
        given.map(Some)
    }

    pub fn approve(self: &Arc<Self>, ctx: &AgentContext, id: &str, body: &Value) -> AgentResult<WireProjection> {
        let given = self.in_turn(id, APPROVAL, text(&body["approvalId"]), body, || self.record_approval(ctx, id, body), |()| self.deliver_approval(ctx, id, body))?;
        given.map_or_else(|| self.state_unchecked(id), Ok)
    }
    pub fn question(self: &Arc<Self>, ctx: &AgentContext, id: &str, body: &Value) -> AgentResult<WireProjection> {
        let given = self.in_turn(id, QUESTION, text(&body["requestId"]), body, || self.record_question_answer(ctx, id, body), |(pending, native)| self.deliver_question(ctx, id, &pending, native))?;
        given.map_or_else(|| self.state_unchecked(id), Ok)
    }

    /// Whether the run holds this answer yet. It is kept a moment before it is written, and
    /// given in between it would be taken as given while its agent goes on waiting.
    pub fn answer_written(&self, id: &str, answer: &Value) -> AgentResult<bool> {
        let (kinds, field): (&[&str], _) = match text(&answer["kind"]) {
            APPROVAL => (&["approval.granted", "approval.batched", "approval.rejected"], "approvalId"),
            QUESTION => (&["user_question.answered"], "requestId"),
            _ => return Ok(true),
        };
        let named = &answer["body"][field];
        Ok(self.store.read_run(id)?.iter().any(|e| kinds.contains(&text(&e["kind"])) && &e["payload"][field] == named))
    }

    /// Gives an answer that waited to the agent that still stands. An answer its run does
    /// not hold was never taken from the owner, and goes nowhere.
    pub fn deliver_answer(self: &Arc<Self>, ctx: &AgentContext, id: &str, answer: &Value) -> AgentResult<()> {
        let body = &answer["body"];
        let events = self.store.read_run(id)?;
        let last = |kinds: &[&str], field: &str| {
            events.iter().rev().find(|e| kinds.contains(&text(&e["kind"])) && e["payload"][field] == body[field]).map(|e| e["payload"].clone())
        };
        match text(&answer["kind"]) {
            APPROVAL if last(&["approval.granted", "approval.batched", "approval.rejected"], "approvalId").is_some() => {
                self.deliver_approval(ctx, id, body).map(|_| ())
            }
            QUESTION => {
                let (Some(answered), Some(asked)) = (last(&["user_question.answered"], "requestId"), last(&["user_question.requested"], "requestId")) else {
                    return Ok(());
                };
                let mut pending = asked;
                for field in ["toolCallId", "providerId", "answers"] {
                    pending[field] = answered[field].clone();
                }
                let native = self.native_requests.lock().map_err(|_| fail("run_owner_poisoned"))?.get(&(id.into(), text(&pending["requestId"]).into())).cloned();
                self.deliver_question(ctx, id, &pending, native).map(|_| ())
            }
            _ => Ok(()),
        }
    }

    /// The run's line says the answer was received and why its agent does not go on yet.
    fn say_answer_waits(&self, id: &str) {
        let Ok(transition) = self.transition_for_run(id) else { return };
        let _serial = transition.lock().unwrap_or_else(|p| p.into_inner());
        let Ok(state) = self.state_unchecked(id) else { return };
        let running = state.logic_view()["toolCalls"].as_array().into_iter().flatten().rev().find(|tool| tool["status"] == "running").cloned();
        let Some(tool) = running else { return };
        let mut payload = super::execution::identity(&tool);
        payload["chunk"] = json!(format!("{}\n", harness_telemetry::automation_envelope()));
        let _ = self.commit_tool(id, "tool.stdout", &payload, &self.clock.now());
    }

    /// Whether a run whose usage limit reset goes on now. `true` is followed by
    /// [`Self::limit_resumed`].
    pub(super) fn limit_may_resume(&self, id: &str) -> bool {
        let (key, turn) = self.answer_arrives(id, LIMIT, "", &Value::Null);
        if turn == AnswerTurn::Waits {
            self.answer_done(id, &key, false);
        }
        turn != AnswerTurn::Waits
    }
    pub(super) fn limit_resumed(&self, id: &str, works: bool) {
        self.answer_done(id, &format!("{LIMIT}:"), works);
    }
}

/// An agent that ended before its answer reached it.
pub(super) fn not_delivered() -> AgentError {
    let mut error = AgentError::new(409, super::controls::NATIVE_APPROVAL_NOT_DELIVERED, "Your answer was recorded, but the agent that asked stopped before it could receive it (the run ended). It was not delivered and will not be sent later.");
    error.details = Some(json!({"decided":true,"delivered":false}));
    error
}

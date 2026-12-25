//! The owner's answer to an automation's run: which delivery it belongs to, and how an
//! answer that waited its turn reaches the agent (`runtime/answers.rs` in the domain,
//! `runtime/answer_turn.rs` in the agent runtime).
use super::agents_automations::delivery_run_id;
use codevalanche_agent_runtime::{
    http::runs::service::RunsService,
    runtime::{answer_turn::{AnswerTurn, AnswerTurns}, NativeRuntime},
    AgentContext,
};
use codevalanche_desktop_domain_api::automations::{
    self as domain, delivery::{AnswerAdmissionV1, DeliveryLeaseV1, UndeliveredAnswerV1}, AnswerFate, AutomationDomain, DomainError,
};
use serde_json::Value;
use std::sync::{Arc, OnceLock, Weak};

#[derive(Clone)]
pub struct Answers(Arc<Bound>);
struct Bound {
    domain: OnceLock<Weak<AutomationDomain>>,
    /// Carries an answer into a new turn when its agent is gone.
    runs: OnceLock<Arc<RunsService>>,
}

impl Answers {
    pub(super) fn new() -> Self {
        Self(Arc::new(Bound { domain: OnceLock::new(), runs: OnceLock::new() }))
    }
    /// From here on, an answer to an automation's run asks for its turn.
    pub(super) fn bind(&self, domain: &Arc<AutomationDomain>, runtime: &Arc<NativeRuntime>) {
        let _ = self.0.domain.set(Arc::downgrade(domain));
        runtime.set_answer_turns(Box::new(Turns(Arc::downgrade(domain))));
    }
    pub(super) fn bind_runs(&self, runs: &Arc<RunsService>) {
        let _ = self.0.runs.set(runs.clone());
    }

    pub(super) fn fate(&self, runtime: &NativeRuntime, context: impl FnOnce() -> AgentContext, lease: &DeliveryLeaseV1) -> domain::Result<AnswerFate> {
        let view = super::agents_automations_restart::observed(runtime, context, &delivery_run_id(&lease.delivery_id)).map_err(|error| DomainError::new(503, &error.code))?;
        Ok(match view {
            Some(view) if view.state["cancelRequested"] == true => AnswerFate::Ended,
            Some(view) if view.running => AnswerFate::Live,
            Some(view) if view.state["status"] == "interrupted" => AnswerFate::Cut,
            _ => AnswerFate::Ended,
        })
    }

    pub(super) fn give(&self, runtime: &Arc<NativeRuntime>, ctx: AgentContext, lease: &DeliveryLeaseV1, answer: &UndeliveredAnswerV1, fate: AnswerFate) -> domain::Result<bool> {
        let unavailable = |code: &str| DomainError::new(503, code);
        let runs = self.0.runs.get().ok_or_else(|| unavailable("native_agent_unavailable"))?.clone();
        let body: Value = serde_json::from_str(&answer.body)?;
        let id = delivery_run_id(&lease.delivery_id);
        if fate != AnswerFate::Live {
            return runs.hand_over_answer(&ctx, &id, &body, false).map(|()| true).map_err(|error| unavailable(&error.code));
        }
        // Kept, and not on the run yet: the one that brought it is writing it now.
        if !runtime.answer_written(&id, &body).map_err(|error| unavailable(&error.code))? {
            return Err(unavailable("native_agent_unavailable"));
        }
        // The agent may first wait for the local engine; the other deliveries are not kept
        // waiting with it.
        let (domain, delivery, key) = (self.0.domain.get().cloned(), lease.delivery_id.clone(), answer.key.clone());
        std::thread::Builder::new().name("automation-answer".into()).spawn(move || {
            let given = runs.hand_over_answer(&ctx, &id, &body, true).is_ok();
            if let Some(domain) = domain.and_then(|domain| domain.upgrade()) {
                let _ = domain.answer_done(|lease| lease.delivery_id == delivery, &key, given);
            }
        }).map_err(|_| unavailable("native_agent_unavailable"))?;
        Ok(false)
    }
}

struct Turns(Weak<AutomationDomain>);
/// `delivery_run_id`'s own prefix: every other run answers without asking.
fn is_automation(run_id: &str) -> bool {
    run_id.starts_with("run_automation_")
}
impl AnswerTurns for Turns {
    fn arrives(&self, run_id: &str, key: &str, answer: &Value) -> AnswerTurn {
        let Some(domain) = self.0.upgrade().filter(|_| is_automation(run_id)) else { return AnswerTurn::Free };
        match domain.answer_arrives(|lease| delivery_run_id(&lease.delivery_id) == run_id, key, &answer.to_string()) {
            Ok(AnswerAdmissionV1::Goes) => AnswerTurn::Goes,
            Ok(AnswerAdmissionV1::Waits) => AnswerTurn::Waits,
            Ok(AnswerAdmissionV1::Known | AnswerAdmissionV1::Unknown) => AnswerTurn::Free,
            // Better beside another automation than not at all.
            Err(error) => {
                eprintln!("automation_answer_not_kept run={run_id} code={}", error.code);
                AnswerTurn::Free
            }
        }
    }
    fn done(&self, run_id: &str, key: &str, works: bool) {
        let Some(domain) = self.0.upgrade().filter(|_| is_automation(run_id)) else { return };
        if let Err(error) = domain.answer_done(|lease| delivery_run_id(&lease.delivery_id) == run_id, key, works) {
            eprintln!("automation_answer_not_settled run={run_id} code={}", error.code);
        }
    }
    fn keeps(&self, run_id: &str) -> bool {
        is_automation(run_id)
            && self.0.upgrade().is_some_and(|domain| domain.answer_kept(|lease| delivery_run_id(&lease.delivery_id) == run_id).unwrap_or(true))
    }
}

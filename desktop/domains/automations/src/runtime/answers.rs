//! The owner's answer to an automation that waited reaches its agent when no other
//! automation works in the same folder (`authority/answers.rs` in the delivery crate).
use super::*;
use std::collections::BTreeSet;

/// What is left of the work an answer was for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnswerFate {
    /// Its agent stands and waits for the answer.
    Live,
    /// The app closed under it: a new turn carries the answer.
    Cut,
    /// Stopped or ended: the answer has nobody to go to.
    Ended,
}

impl AutomationDomain {
    /// Keeps the owner's answer to the open delivery that `asked` names, before anything
    /// else is done with it, and says whether it goes to its agent now.
    pub fn answer_arrives(&self, asked: impl Fn(&DeliveryLeaseV1) -> bool, key: &str, body: &str) -> Result<AnswerAdmissionV1> {
        self.mutate(|a| {
            let Some(delivery) = a.state().leases().find(|lease| asked(lease)).map(|lease| lease.delivery_id.clone()) else {
                return Ok(AnswerAdmissionV1::Unknown);
            };
            a.answer_arrives(&delivery, key, body)
        })
    }

    /// The answer reached its agent (`works`), or was refused.
    pub fn answer_done(&self, asked: impl Fn(&DeliveryLeaseV1) -> bool, key: &str, works: bool) -> Result<()> {
        self.mutate(|a| {
            let delivery = a.state().leases().find(|lease| asked(lease)).map(|lease| lease.delivery_id.clone());
            if let Some(delivery) = delivery {
                a.answer_done(&delivery, key, works);
            }
            Ok(())
        })
    }

    /// Whether an answer to the delivery that `asked` names is still on its way.
    pub fn answer_kept(&self, asked: impl Fn(&DeliveryLeaseV1) -> bool) -> Result<bool> {
        let state = self.delivery.read()?;
        Ok(state.answers.iter().any(|answer| state.leases().any(|lease| lease.delivery_id == answer.delivery_id && asked(lease))))
    }

    /// Gives every answer whose turn has come. Returns the deliveries that must not be
    /// settled yet, because an answer to them has still to be carried.
    pub(super) fn give_answers(&self, c: &AdmittedContext, workspaces: &[Workspace], now: i64) -> Result<BTreeSet<String>> {
        let state = self.delivery.read()?;
        let mut kept = BTreeSet::new();
        for answer in &state.answers {
            let lease = state.leases().find(|lease| lease.delivery_id == answer.delivery_id);
            let given = match lease.map(|lease| self.give_answer(c, workspaces, lease, answer, now)) {
                Some(Ok(given)) => given,
                Some(Err(error)) => {
                    eprintln!("automation_answer_kept key={} code={}", answer.key, error.code);
                    self.mutate(|a| { a.answer_stuck(&answer.delivery_id, &answer.key); Ok(()) })?;
                    false
                }
                // Its delivery is settled.
                None => {
                    self.mutate(|a| { a.answer_done(&answer.delivery_id, &answer.key, false); Ok(()) })?;
                    true
                }
            };
            if !given {
                kept.insert(answer.delivery_id.clone());
            }
        }
        Ok(kept)
    }

    fn give_answer(&self, c: &AdmittedContext, workspaces: &[Workspace], lease: &DeliveryLeaseV1, answer: &UndeliveredAnswerV1, now: i64) -> Result<bool> {
        let done = |works| self.mutate(|a| { a.answer_done(&answer.delivery_id, &answer.key, works); Ok(true) });
        let Some(w) = self.workspace_of(workspaces, lease)? else {
            return done(false);
        };
        {
            let store = self.store(w)?;
            let g = store.lock()?;
            self.drain(w, &g, now)?;
            // Stop wins over an answer that has not been given.
            if g.runs()?.iter().any(|row| row["runId"] == lease.run_id && row.get("cancelRequestedAt").is_some()) {
                return done(false);
            }
        }
        let fate = self.agent.answer_fate(c, w, lease)?;
        if fate == AnswerFate::Ended {
            return done(false);
        }
        // The one that brought it is giving it now.
        if fate == AnswerFate::Live && !answer.waits {
            return Ok(false);
        }
        if !self.mutate(|a| Ok(a.answer_goes(&answer.delivery_id, &answer.key)))? {
            return Ok(false);
        }
        match self.agent.give_answer(c, w, lease, answer, fate) {
            Ok(true) => done(fate == AnswerFate::Live),
            Ok(false) => Ok(false),
            Err(error) => {
                self.mutate(|a| { a.answer_waits(&answer.delivery_id, &answer.key); Ok(()) })?;
                Err(error)
            }
        }
    }
}

//! The owner's answer to a delivery that waited. Its agent works again once it has the
//! answer, so the answer waits while another delivery works in the same folder. A
//! delivery that itself waits for the owner holds back nobody, so a forgotten question
//! stops nothing. The answer is written here before anything else is done with it and
//! leaves only once it was given or has nobody left to go to, so a restart loses none.
use super::*;
use crate::contract::{UndeliveredAnswerV1, MAX_ANSWERS, MAX_ANSWER_BYTES};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnswerAdmissionV1 {
    /// It goes to its agent now, and [`AutomationDeliveryAuthority::answer_done`] follows.
    Goes,
    /// Another delivery works in the folder; the domain gives it after that one ends.
    Waits,
    /// This question already has its answer here.
    Known,
    /// No open delivery asked it.
    Unknown,
}

fn folder(authority_id: &AuthorityIdV1) -> Option<&str> {
    authority_id.as_str().split(':').nth(1)
}

impl AuthorityStateV1 {
    /// Answers of deliveries that are still open; no other delivery starts before them.
    /// One that can't be given (its run can't be read) would otherwise stop them for ever.
    pub(super) fn answer_on_its_way(&self) -> bool {
        self.answers.iter().any(|answer| !answer.stuck && self.leases().any(|lease| lease.delivery_id == answer.delivery_id))
    }

    /// Whether another delivery works in the folder of `delivery_id`.
    fn folder_busy(&self, delivery_id: &str) -> bool {
        let Some(own) = self.leases().find(|lease| lease.delivery_id == delivery_id) else {
            return false;
        };
        let other = |lease: &DeliveryLeaseV1| lease.delivery_id != delivery_id && folder(&lease.authority_id) == folder(&own.authority_id);
        let answers = |lease: &DeliveryLeaseV1, waits: bool| {
            self.answers.iter().any(|answer| answer.delivery_id == lease.delivery_id && answer.waits == waits)
        };
        self.active.as_ref().is_some_and(&other)
            // One whose own answer waits stands still, whatever was last seen of it.
            || self.parked.iter().any(|parked| {
                other(&parked.lease) && (answers(&parked.lease, false) || (parked.working && !answers(&parked.lease, true)))
            })
    }
}

impl AutomationDeliveryAuthority {
    /// Keeps the answer to `key` and says whether it goes to its agent now.
    pub fn answer_arrives(&mut self, delivery_id: &str, key: &str, body: &str) -> AuthorityResult<AnswerAdmissionV1> {
        if !self.state.leases().any(|lease| lease.delivery_id == delivery_id) {
            return Ok(AnswerAdmissionV1::Unknown);
        }
        if self.state.answers.iter().any(|answer| answer.delivery_id == delivery_id && answer.key == key) {
            return Ok(AnswerAdmissionV1::Known);
        }
        if self.state.answers.len() >= MAX_ANSWERS || body.len() > MAX_ANSWER_BYTES {
            return Err(AuthorityError::new("state_capacity_exhausted", "no room to keep this answer"));
        }
        // Answers of one delivery keep their order.
        let waits = self.state.folder_busy(delivery_id)
            || self.state.answers.iter().any(|answer| answer.delivery_id == delivery_id && answer.waits);
        self.state.answers.push(UndeliveredAnswerV1 { delivery_id: delivery_id.into(), key: key.into(), body: body.into(), waits, stuck: false });
        Ok(if waits { AnswerAdmissionV1::Waits } else { AnswerAdmissionV1::Goes })
    }

    /// Whether a kept answer goes to its agent now. It then waits no more, so it is
    /// given by the one that asked here.
    pub fn answer_goes(&mut self, delivery_id: &str, key: &str) -> bool {
        let free = !self.state.folder_busy(delivery_id);
        self.state
            .answers
            .iter_mut()
            .find(|answer| answer.delivery_id == delivery_id && answer.key == key)
            .is_some_and(|answer| {
                answer.waits &= !free;
                answer.stuck &= !free;
                free
            })
    }

    /// It could not be given now: it is kept for the next look.
    pub fn answer_waits(&mut self, delivery_id: &str, key: &str) {
        for answer in self.state.answers.iter_mut().filter(|answer| answer.delivery_id == delivery_id && answer.key == key) {
            answer.waits = true;
        }
    }

    /// The try failed. One that is being given right now stays as it is.
    pub fn answer_stuck(&mut self, delivery_id: &str, key: &str) {
        for answer in self.state.answers.iter_mut().filter(|answer| answer.delivery_id == delivery_id && answer.key == key) {
            answer.stuck = answer.waits;
        }
    }

    /// The answer was given (`works`: its agent goes on with it), or has nobody to go to.
    pub fn answer_done(&mut self, delivery_id: &str, key: &str, works: bool) {
        self.state.answers.retain(|answer| answer.delivery_id != delivery_id || answer.key != key);
        for parked in self.state.parked.iter_mut().filter(|parked| works && parked.lease.delivery_id == delivery_id) {
            parked.working = true;
        }
    }
}

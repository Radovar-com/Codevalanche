//! A delivery whose agent waits outside the machine (an approval only the owner
//! can give, a usage limit's reset) can wait for hours. It leaves the one working
//! place to the others and keeps everything else: its fence, its history and its
//! place as the one delivery of its own automation, settled once like any other.
use super::*;
use crate::contract::{ParkedLeaseV1, MAX_PARKED};

impl AuthorityStateV1 {
    /// Every delivery not settled yet: the working one, then the parked ones.
    pub fn leases(&self) -> impl Iterator<Item = &DeliveryLeaseV1> {
        self.active.iter().chain(self.parked.iter().map(|parked| &parked.lease))
    }

    /// Whether `authority_id` must wait: another delivery works, its own one waits, or an
    /// answer is on its way to an agent, which then works.
    pub fn claim_blocked(&self, authority_id: &AuthorityIdV1) -> bool {
        self.active.is_some()
            || self.answer_on_its_way()
            || self.parked.iter().any(|parked| parked.working || &parked.lease.authority_id == authority_id)
    }
}

impl AutomationDeliveryAuthority {
    /// New projections and expiry notifications cannot spend a lease's terminal slot.
    pub(super) fn occupied_projection_slots(&self) -> usize {
        self.state
            .projections
            .len()
            .saturating_add(self.state.leases().count())
    }

    /// The native owner saw this exact delivery alive and waiting outside.
    /// `false` when no more deliveries may be set aside: it stays the active one.
    pub fn park(&mut self, observed: &DeliveryLeaseV1, now_ms: i64) -> AuthorityResult<bool> {
        let now_ms = self.live_lease_now(now_ms)?;
        if self.state.active.as_ref() != Some(observed) {
            return Err(AuthorityError::new("stale_fence", "the observed claim changed"));
        }
        if self.state.parked.len() >= MAX_PARKED {
            return Ok(false);
        }
        self.state.active = None;
        self.state.parked.push(ParkedLeaseV1 { lease: observed.clone(), working: false });
        self.commit_clock(now_ms);
        self.observe_parked(observed, true, false, now_ms)?;
        Ok(true)
    }

    /// What the native owner sees of a parked delivery now. Seen alive, its custody
    /// goes on even after a sleep outlasted the lease: nothing else can claim it.
    pub fn observe_parked(&mut self, observed: &DeliveryLeaseV1, alive: bool, working: bool, now_ms: i64) -> AuthorityResult<()> {
        let now_ms = self.live_lease_now(now_ms)?;
        let parked = self
            .state
            .parked
            .iter_mut()
            .find(|parked| &parked.lease == observed)
            .ok_or_else(|| AuthorityError::new("stale_fence", "the observed claim changed"))?;
        parked.working = working;
        if alive {
            parked.lease.heartbeat_at_ms = parked.lease.heartbeat_at_ms.max(now_ms);
            parked.lease.lease_expires_at_ms = parked.lease.lease_expires_at_ms.max(now_ms.saturating_add(LEASE_DURATION_MS));
        }
        self.commit_clock(now_ms);
        Ok(())
    }

    /// Settles `observed` wherever it is held. A parked delivery takes the active place
    /// for this one step, so it ends under the same fences as every other delivery.
    pub fn on_lease<T>(
        &mut self,
        observed: &DeliveryLeaseV1,
        step: impl FnOnce(&mut Self) -> AuthorityResult<T>,
    ) -> AuthorityResult<T> {
        let Some(index) = self.state.parked.iter().position(|parked| parked.lease.delivery_id == observed.delivery_id) else {
            return step(self);
        };
        let ParkedLeaseV1 { lease, working } = self.state.parked.remove(index);
        let aside = self.state.active.replace(lease);
        // The working delivery still holds its own terminal slot meanwhile.
        self.state.parked.extend(aside.clone().map(|lease| ParkedLeaseV1 { lease, working: true }));
        let result = step(self);
        if aside.is_some() {
            self.state.parked.pop();
        }
        if let Some(lease) = std::mem::replace(&mut self.state.active, aside) {
            self.state.parked.insert(index, ParkedLeaseV1 { lease, working });
        }
        result
    }
}

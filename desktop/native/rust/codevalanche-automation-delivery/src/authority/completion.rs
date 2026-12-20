use super::*;
use crate::contract::CompletionReceiptV1;

impl AutomationDeliveryAuthority {
    pub fn complete(
        &mut self,
        authority_id: &AuthorityIdV1,
        claim_id: &str,
        lease_owner_id: &str,
        outcome: CompletionOutcomeV1,
        now_ms: i64,
    ) -> AuthorityResult<CompletionReceiptV1> {
        let now_ms = self.live_lease_now(now_ms)?;
        let lease = self
            .matching_active(authority_id, claim_id, lease_owner_id)?
            .clone();
        if now_ms > lease.lease_expires_at_ms {
            return Err(AuthorityError::new(
                "lease_expired",
                "an expired claim cannot complete",
            ));
        }
        self.settle(lease, outcome, Some(now_ms), now_ms)
    }

    /// The host has persisted the exact native terminal receipt. Sleep may
    /// outlast the lease, but the result is still authoritative until the
    /// claim changes. This never renews custody or authorizes another start.
    pub fn complete_observed(
        &mut self,
        observed: &DeliveryLeaseV1,
        proof_id: &str,
        outcome: CompletionOutcomeV1,
        suppress_retry: bool,
        now_ms: i64,
    ) -> AuthorityResult<CompletionReceiptV1> {
        self.complete_observed_receipt(observed, proof_id, outcome, suppress_retry, None, now_ms)
    }

    /// A replayed receipt anchors backoff and expiry to the original result.
    /// Fence checks, outbox publication and the authority clock still use now.
    pub fn complete_observed_receipt(
        &mut self,
        observed: &DeliveryLeaseV1,
        proof_id: &str,
        outcome: CompletionOutcomeV1,
        suppress_retry: bool,
        finished_at_ms: Option<i64>,
        now_ms: i64,
    ) -> AuthorityResult<CompletionReceiptV1> {
        validate_nonempty(proof_id, "effect_proof_invalid")?;
        let now_ms = self.live_lease_now(now_ms)?;
        if self.state.active.as_ref() != Some(observed) {
            return Err(AuthorityError::new("stale_fence", "the observed claim changed"));
        }
        let finished = finished_at_ms.unwrap_or(now_ms);
        if finished < observed.claimed_at_ms || finished > now_ms {
            return Err(AuthorityError::new("effect_proof_invalid", "receipt outside delivery window"));
        }
        let retry_from = (!suppress_retry && now_ms <= finished.saturating_add(RETRY_SOURCE_TTL_MS))
            .then_some(finished);
        self.settle(observed.clone(), outcome, retry_from, now_ms)
    }

    fn settle(
        &mut self,
        lease: DeliveryLeaseV1,
        outcome: CompletionOutcomeV1,
        retry_from_ms: Option<i64>,
        now_ms: i64,
    ) -> AuthorityResult<CompletionReceiptV1> {
        let authority_id = &lease.authority_id;
        self.ensure_terminal_projection_capacity(1)?;
        let retry_scheduled_for_ms = if let Some(from) = retry_from_ms {
            self.maybe_create_retry_source(authority_id, &lease, &outcome, from)?
        } else {
            None
        };
        self.state.active = None;
        self.push_projection(
            "delivery_terminal",
            authority_id,
            Some(lease.delivery_id.clone()),
            Some(lease.run_id.clone()),
            lease.identity.scheduled_for_ms(),
            None,
            Some(outcome),
            false,
            Some("explicit_terminal".to_owned()),
            now_ms,
        )?;
        self.commit_clock(now_ms);
        Ok(CompletionReceiptV1 {
            lease,
            retry_scheduled_for_ms,
        })
    }

    pub fn cancel(
        &mut self,
        authority_id: &AuthorityIdV1,
        claim_id: &str,
        lease_owner_id: &str,
        now_ms: i64,
    ) -> AuthorityResult<CompletionReceiptV1> {
        self.complete(
            authority_id,
            claim_id,
            lease_owner_id,
            CompletionOutcomeV1::Canceled,
            now_ms,
        )
    }
}

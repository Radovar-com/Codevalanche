mod completion;

use sha2::{Digest, Sha256};

use crate::contract::{
    AuthorityDecisionV1, AuthorityError, AuthorityIdV1, AuthorityProjectionEventV1,
    AuthorityProjectionV1, AuthorityRecordV1, AuthorityResult, AuthorityStateV1,
    CompletionOutcomeV1, DeliveryIdentityV1, DeliveryKindV1, DeliveryLeaseV1,
    MisfirePolicyV1, ReconcileReceiptV1, RetrySourceV1, RetryStrategyV1, SkippedOccurrenceV1,
    UpsertModeV1, LEASE_DURATION_MS, MAX_AUTHORITIES, MAX_PROJECTIONS, MAX_RETRY_SOURCES_GLOBAL,
    MAX_RETRY_SOURCES_PER_AUTHORITY, RETRY_SOURCE_TTL_MS,
};
use crate::schedule::{latest_due_occurrence, validate_schedule, validate_time_zone};

pub const FRESH_SCHEDULE_WINDOW_MS: i64 = 150_000;

pub struct AutomationDeliveryAuthority {
    state: AuthorityStateV1,
}

impl AutomationDeliveryAuthority {
    pub fn new(state: AuthorityStateV1) -> Self {
        Self { state }
    }

    pub fn state(&self) -> &AuthorityStateV1 {
        &self.state
    }

    pub fn into_state(self) -> AuthorityStateV1 {
        self.state
    }

    pub fn upsert_authority(
        &mut self,
        projection: AuthorityProjectionV1,
        mode: UpsertModeV1,
        now_ms: i64,
    ) -> AuthorityResult<bool> {
        self.validate_clock(now_ms)?;
        validate_projection(&projection)?;
        if mode != UpsertModeV1::Disabled {
            return Err(AuthorityError::new(
                "activation_required",
                "upsert may only stage a disabled authority",
            ));
        }
        let key = projection.authority_id.as_str().to_owned();
        if !self.state.authorities.contains_key(&key)
            && self.state.authorities.len() >= MAX_AUTHORITIES
        {
            return Err(AuthorityError::new(
                "authority_capacity_exhausted",
                "authority capacity is reserved and never evicted",
            ));
        }
        let replacement = if let Some(existing) = self.state.authorities.get(&key) {
            if projection.revision < existing.projection.revision {
                return Err(AuthorityError::new(
                    "projection_regressed",
                    "authority revision cannot move backward",
                ));
            }
            if projection == existing.projection {
                self.commit_clock(now_ms);
                return Ok(false);
            }
            let (scheduled_through_ms, deferred_occurrence_ms) = crate::activation::pending_schedule_on_edit(existing, &projection, now_ms, FRESH_SCHEDULE_WINDOW_MS)?;
            AuthorityRecordV1 {
                projection,
                active: false,
                scheduled_through_ms,
                deferred_occurrence_ms,
                next_manual_sequence: existing.next_manual_sequence,
                retry_sources: existing.retry_sources.clone(),
                legacy_running_run_ids: existing.legacy_running_run_ids.clone(),
            }
        } else {
            AuthorityRecordV1 {
                projection,
                active: false,
                scheduled_through_ms: None,
                deferred_occurrence_ms: None,
                next_manual_sequence: 0,
                retry_sources: Vec::new(),
                legacy_running_run_ids: Vec::new(),
            }
        };
        self.state.authorities.insert(key, replacement);
        self.commit_clock(now_ms);
        Ok(true)
    }

    pub fn set_legacy_running_run_ids(
        &mut self,
        authority_id: &AuthorityIdV1,
        legacy_running_run_ids: Vec<String>,
    ) -> AuthorityResult<()> {
        validate_string_list(&legacy_running_run_ids, "legacy_run_id_invalid")?;
        let record = self.record_mut(authority_id)?;
        record.legacy_running_run_ids = canonical_strings(legacy_running_run_ids);
        Ok(())
    }

    pub fn activate_authority(
        &mut self,
        authority_id: &AuthorityIdV1,
        fingerprint: String,
        reconciled_legacy_run_ids: &[String],
        now_ms: i64,
    ) -> AuthorityResult<()> {
        self.validate_clock(now_ms)?;
        let supplied = canonical_strings(reconciled_legacy_run_ids.to_vec());
        {
            let record = self.record(authority_id)?;
            ensure_fingerprint(record, &fingerprint)?;
            if !record.projection.enabled {
                return Err(AuthorityError::new(
                    "authority_disabled",
                    "the projected automation is disabled",
                ));
            }
            if supplied != record.legacy_running_run_ids {
                return Err(AuthorityError::new(
                    "legacy_reconciliation_required",
                    "every staged legacy running row must be explicitly reconciled",
                ));
            }
        }
        self.ensure_projection_capacity(supplied.len())?;
        for run_id in &supplied {
            self.push_projection(
                "delivery_terminal",
                authority_id,
                None,
                Some(run_id.clone()),
                None,
                None,
                Some(CompletionOutcomeV1::Failed),
                true,
                Some("legacy_reconciliation".to_owned()),
                now_ms,
            )?;
        }
        let record = self.record_mut(authority_id)?;
        record.legacy_running_run_ids.clear();
        record.scheduled_through_ms =
            Some(record.scheduled_through_ms.unwrap_or(now_ms).max(now_ms));
        record.active = true;
        self.commit_clock(now_ms);
        Ok(())
    }

    pub fn disable_authority(
        &mut self,
        authority_id: &AuthorityIdV1,
        fingerprint: &str,
        now_ms: i64,
    ) -> AuthorityResult<()> {
        self.validate_clock(now_ms)?;
        let record = self.record_mut(authority_id)?;
        ensure_fingerprint(record, fingerprint)?;
        record.active = false;
        record.deferred_occurrence_ms = None;
        self.commit_clock(now_ms);
        Ok(())
    }

    pub fn claim_due(
        &mut self,
        authority_id: &AuthorityIdV1,
        fingerprint: &str,
        lease_owner_id: &str,
        now_ms: i64,
    ) -> AuthorityResult<AuthorityDecisionV1> {
        self.claim_due_policy(authority_id, fingerprint, lease_owner_id, now_ms, false)
    }

    /// Opt-in reporting for a task that must identify recovery of earlier
    /// missed slots even when the latest slot itself is still fresh. The
    /// incumbent planner's claim_due classification remains unchanged.
    pub fn claim_due_with_catch_up_context(
        &mut self,
        authority_id: &AuthorityIdV1,
        fingerprint: &str,
        lease_owner_id: &str,
        now_ms: i64,
    ) -> AuthorityResult<AuthorityDecisionV1> {
        self.claim_due_policy(authority_id, fingerprint, lease_owner_id, now_ms, true)
    }

    fn claim_due_policy(
        &mut self,
        authority_id: &AuthorityIdV1,
        fingerprint: &str,
        lease_owner_id: &str,
        now_ms: i64,
        classify_collapsed: bool,
    ) -> AuthorityResult<AuthorityDecisionV1> {
        validate_nonempty(lease_owner_id, "lease_owner_invalid")?;
        self.validate_clock(now_ms)?;
        self.reconcile_expired_internal(now_ms)?;
        self.ensure_admittable(authority_id, fingerprint)?;

        if let (Some(source_index), false) = (self.due_retry_source_index(authority_id, now_ms)?, self.record(authority_id)?.projection.cooldown_until_ms.is_some_and(|until| until > now_ms)) {
            if self.state.active.is_some() {
                self.commit_clock(now_ms);
                return Err(AuthorityError::new(
                    "active_lease_exists",
                    "one global delivery is already leased",
                ));
            }
            self.ensure_projection_capacity(2)?;
            let source = self
                .record_mut(authority_id)?
                .retry_sources
                .remove(source_index);
            let root_occurrence_id = source.root_occurrence_id;
            let retry_policy = source.retry_policy;
            let definition_fingerprint = source.definition_fingerprint;
            let identity = DeliveryIdentityV1::Retry {
                authority_id: authority_id.clone(),
                root_occurrence_id: root_occurrence_id.clone(),
                source_delivery_id: source.source_delivery_id,
                source_run_id: source.source_run_id,
                attempt: source.next_attempt,
            };
            let lease = self.create_lease(
                authority_id,
                lease_owner_id,
                DeliveryKindV1::Retry,
                identity,
                Some((root_occurrence_id, retry_policy, definition_fingerprint)),
                now_ms,
            )?;
            self.commit_clock(now_ms);
            return Ok(AuthorityDecisionV1::Leased(lease));
        }

        let (schedule, time_zone, after_ms, held_back_ms, misfire_policy, cooldown_until_ms) = {
            let record = self.record(authority_id)?;
            (
                record.projection.schedule.clone(),
                record.projection.time_zone.clone(),
                record
                    .scheduled_through_ms
                    .unwrap_or(record.projection.created_at_ms.saturating_sub(1)),
                record.deferred_occurrence_ms,
                record.projection.misfire_policy.clone(),
                record.projection.cooldown_until_ms,
            )
        };
        let Some(schedule) = schedule else {
            self.commit_clock(now_ms);
            return Ok(AuthorityDecisionV1::NoDue);
        };
        // An occurrence a collision held back is still owed even though the
        // high-water mark has moved past it. When a newer slot has arrived in
        // the meantime the newer one wins, which is the same collapse a run of
        // missed slots already gets: one delivery, stamped with the newest.
        let scheduled_for_ms = match (
            latest_due_occurrence(&schedule, &time_zone, after_ms, now_ms)?,
            held_back_ms,
        ) {
            (Some(fresh), Some(held_back)) => fresh.max(held_back),
            (Some(fresh), None) => fresh,
            (None, Some(held_back)) => held_back,
            (None, None) => {
                self.commit_clock(now_ms);
                return Ok(AuthorityDecisionV1::NoDue);
            }
        };

        let skip_reason = if self.state.active.is_some() {
            Some("previous_run_running")
        } else if cooldown_until_ms.is_some_and(|until| until > now_ms) {
            Some("cooldown")
        } else if misfire_policy == MisfirePolicyV1::Skip
            && now_ms.saturating_sub(scheduled_for_ms) > FRESH_SCHEDULE_WINDOW_MS
        {
            Some("misfire_policy")
        } else {
            None
        };

        if let Some(skip_reason) = skip_reason {
            // A collision is not a decision about the occurrence, only about
            // the moment: it is deferred and stays claimable. Cooldown and the
            // misfire policy decline the slot on purpose, so those still
            // consume it. A deferral already on file is not announced twice:
            // one running delivery spans many ticks and the outbox is bounded.
            let defers = skip_reason == "previous_run_running";
            let already_deferred = defers && held_back_ms == Some(scheduled_for_ms);
            if !already_deferred {
                self.ensure_projection_capacity(1)?;
            }
            let record = self.record_mut(authority_id)?;
            record.scheduled_through_ms = Some(
                record
                    .scheduled_through_ms
                    .unwrap_or(scheduled_for_ms)
                    .max(scheduled_for_ms),
            );
            record.deferred_occurrence_ms = defers.then_some(scheduled_for_ms);
            let skipped = SkippedOccurrenceV1 {
                authority_id: authority_id.clone(),
                scheduled_for_ms,
                skip_reason: skip_reason.to_owned(),
            };
            if !already_deferred {
                self.push_projection(
                    "occurrence_skipped",
                    authority_id,
                    None,
                    None,
                    Some(scheduled_for_ms),
                    Some(skip_reason.to_owned()),
                    None,
                    false,
                    None,
                    now_ms,
                )?;
            }
            self.commit_clock(now_ms);
            return Ok(AuthorityDecisionV1::Skipped(skipped));
        }

        // Several missed slots collapse to the newest one. Reopening exactly
        // on that newest slot does not turn the recovery into an on-time run.
        let collapsed_earlier = classify_collapsed && (latest_due_occurrence(
            &schedule, &time_zone, after_ms, scheduled_for_ms.saturating_sub(1),
        )?.is_some() || held_back_ms.is_some());
        self.ensure_claim_capacity(authority_id)?;
        let record = self.record_mut(authority_id)?;
        record.scheduled_through_ms = Some(
            record
                .scheduled_through_ms
                .unwrap_or(scheduled_for_ms)
                .max(scheduled_for_ms),
        );
        // Consumed by the lease below, so the occurrence can never fire twice.
        record.deferred_occurrence_ms = None;
        let kind = if !collapsed_earlier && now_ms.saturating_sub(scheduled_for_ms) <= FRESH_SCHEDULE_WINDOW_MS {
            DeliveryKindV1::Scheduled
        } else {
            DeliveryKindV1::CatchUp
        };
        let identity = DeliveryIdentityV1::Schedule {
            authority_id: authority_id.clone(),
            scheduled_for_ms,
        };
        let lease =
            self.create_lease(authority_id, lease_owner_id, kind, identity, None, now_ms)?;
        self.commit_clock(now_ms);
        Ok(AuthorityDecisionV1::Leased(lease))
    }

    pub fn claim_manual(
        &mut self,
        authority_id: &AuthorityIdV1,
        fingerprint: &str,
        lease_owner_id: &str,
        manual_of_run_id: Option<String>,
        now_ms: i64,
    ) -> AuthorityResult<DeliveryLeaseV1> {
        validate_nonempty(lease_owner_id, "lease_owner_invalid")?;
        if let Some(run_id) = &manual_of_run_id {
            validate_nonempty(run_id, "manual_source_invalid")?;
        }
        self.validate_clock(now_ms)?;
        self.reconcile_expired_internal(now_ms)?;
        self.ensure_admittable(authority_id, fingerprint)?;
        if self.state.active.is_some() {
            return Err(AuthorityError::new(
                "active_lease_exists",
                "one global delivery is already leased",
            ));
        }
        let consumes_retry_source = manual_of_run_id.as_ref().is_some_and(|source_run_id| {
            self.record(authority_id).is_ok_and(|record| {
                record
                    .retry_sources
                    .iter()
                    .any(|source| &source.source_run_id == source_run_id)
            })
        });
        if consumes_retry_source {
            self.ensure_projection_capacity(2)?;
        } else {
            self.ensure_claim_capacity(authority_id)?;
        }
        let invocation_sequence = {
            let record = self.record_mut(authority_id)?;
            if let Some(source_run_id) = &manual_of_run_id {
                if let Some(index) = record
                    .retry_sources
                    .iter()
                    .position(|source| &source.source_run_id == source_run_id)
                {
                    record.retry_sources.remove(index);
                }
            }
            record.next_manual_sequence =
                record.next_manual_sequence.checked_add(1).ok_or_else(|| {
                    AuthorityError::new("sequence_exhausted", "manual sequence exhausted")
                })?;
            record.next_manual_sequence
        };
        let identity = DeliveryIdentityV1::Manual {
            authority_id: authority_id.clone(),
            invocation_sequence,
            manual_of_run_id,
        };
        let lease = self.create_lease(
            authority_id,
            lease_owner_id,
            DeliveryKindV1::Manual,
            identity,
            None,
            now_ms,
        )?;
        self.commit_clock(now_ms);
        Ok(lease)
    }

    /// A native owner has proved that this exact active delivery was never
    /// admitted. Recover its custody even after a process restart, preserving
    /// every fencing identity. This is not a retry of an executed effect.
    pub fn renew_unadmitted_claim(
        &mut self,
        authority_id: &AuthorityIdV1,
        claim_id: &str,
        lease_owner_id: &str,
        absence_proof_id: &str,
        now_ms: i64,
    ) -> AuthorityResult<DeliveryLeaseV1> {
        validate_nonempty(absence_proof_id, "unadmitted_proof_invalid")?;
        let now_ms = self.live_lease_now(now_ms)?;
        let active = self.matching_active(authority_id, claim_id, lease_owner_id)?.clone();
        let record = self.record_mut(authority_id)?;
        // The same pending occurrence covers newer missed slots too. A new
        // owner-edited definition remains independent of this frozen delivery.
        if matches!(active.identity, DeliveryIdentityV1::Schedule { .. })
            && record.projection.definition_fingerprint == active.definition_fingerprint
        {
            if let Some(schedule) = &record.projection.schedule {
                let after = record.scheduled_through_ms
                    .unwrap_or(record.projection.created_at_ms.saturating_sub(1));
                if let Some(latest) = latest_due_occurrence(schedule, &record.projection.time_zone, after, now_ms)? {
                    record.scheduled_through_ms = Some(after.max(latest));
                }
                if record.deferred_occurrence_ms.is_some_and(|deferred|
                    record.scheduled_through_ms.is_some_and(|through| deferred <= through)) {
                    record.deferred_occurrence_ms = None;
                }
            }
        }
        let lease = self.state.active.as_mut().ok_or_else(||
            AuthorityError::new("active_lease_missing", "the proved active delivery is unavailable"))?;
        lease.heartbeat_at_ms = lease.heartbeat_at_ms.max(now_ms);
        lease.lease_expires_at_ms = lease.lease_expires_at_ms.max(now_ms.saturating_add(LEASE_DURATION_MS));
        let renewed = lease.clone();
        self.commit_clock(now_ms);
        Ok(renewed)
    }

    pub fn heartbeat(
        &mut self,
        authority_id: &AuthorityIdV1,
        claim_id: &str,
        lease_owner_id: &str,
        now_ms: i64,
    ) -> AuthorityResult<DeliveryLeaseV1> {
        let now_ms = self.live_lease_now(now_ms)?;
        let active = self
            .matching_active(authority_id, claim_id, lease_owner_id)?
            .clone();
        if now_ms > active.lease_expires_at_ms {
            return Err(AuthorityError::new(
                "lease_expired",
                "an expired claim cannot heartbeat",
            ));
        }
        #[expect(clippy::expect_used, reason = "matching_active succeeded above and no active lease mutation intervenes")]
        let lease = self.state.active.as_mut().expect("matching active exists");
        lease.heartbeat_at_ms = lease.heartbeat_at_ms.max(now_ms);
        lease.lease_expires_at_ms = lease
            .lease_expires_at_ms
            .max(now_ms.saturating_add(LEASE_DURATION_MS));
        let result = lease.clone();
        self.commit_clock(now_ms);
        Ok(result)
    }

    pub fn reconcile_expired(&mut self, now_ms: i64) -> AuthorityResult<ReconcileReceiptV1> {
        self.validate_clock(now_ms)?;
        let receipt = self.reconcile_expired_internal(now_ms)?;
        self.commit_clock(now_ms);
        Ok(receipt)
    }

    pub fn acknowledge_projection(
        &mut self,
        projection_id: &str,
        now_ms: i64,
    ) -> AuthorityResult<()> {
        validate_nonempty(projection_id, "projection_id_invalid")?;
        self.validate_clock(now_ms)?;
        let Some(index) = self
            .state
            .projections
            .iter()
            .position(|projection| projection.projection_id == projection_id)
        else {
            return Err(AuthorityError::new(
                "projection_not_found",
                "the projection is unavailable and is not guessed",
            ));
        };
        self.state.projections.remove(index);
        self.commit_clock(now_ms);
        Ok(())
    }

    fn ensure_admittable(
        &self,
        authority_id: &AuthorityIdV1,
        fingerprint: &str,
    ) -> AuthorityResult<()> {
        let record = self.record(authority_id)?;
        ensure_fingerprint(record, fingerprint)?;
        if !record.active {
            return Err(AuthorityError::new(
                "authority_disabled",
                "native delivery authority is disabled; no process-local fallback is allowed",
            ));
        }
        if !record.legacy_running_run_ids.is_empty() {
            return Err(AuthorityError::new(
                "legacy_reconciliation_required",
                "legacy running rows block admission",
            ));
        }
        Ok(())
    }

    fn ensure_claim_capacity(&self, authority_id: &AuthorityIdV1) -> AuthorityResult<()> {
        self.ensure_projection_capacity(2)?;
        let record = self.record(authority_id)?;
        let may_retry = record.projection.retry_policy.strategy != RetryStrategyV1::None
            && record.projection.retry_policy.max_attempts > 1;
        if may_retry
            && (record.retry_sources.len() >= MAX_RETRY_SOURCES_PER_AUTHORITY
                || self.retry_source_count() >= MAX_RETRY_SOURCES_GLOBAL)
        {
            return Err(AuthorityError::new(
                "retry_capacity_exhausted",
                "retry capacity is reserved before effects and never evicted",
            ));
        }
        Ok(())
    }

    fn create_lease(
        &mut self,
        authority_id: &AuthorityIdV1,
        lease_owner_id: &str,
        kind: DeliveryKindV1,
        identity: DeliveryIdentityV1,
        captured_retry: Option<(String, crate::contract::RetryPolicyV1, String)>,
        now_ms: i64,
    ) -> AuthorityResult<DeliveryLeaseV1> {
        if self.state.active.is_some() {
            return Err(AuthorityError::new(
                "active_lease_exists",
                "one global delivery is already leased",
            ));
        }
        self.state.generation = self.state.generation.checked_add(1).ok_or_else(|| {
            AuthorityError::new("generation_exhausted", "claim generation exhausted")
        })?;
        let generation = self.state.generation;
        let claim_id = format!("{}:{generation}", self.state.state_epoch);
        let delivery_id = format!("adelv1_{}_{generation}", self.state.state_epoch);
        let run_id = format!("arun_native_{}_{generation}", self.state.state_epoch);
        let (root_occurrence_id, retry_policy, definition_fingerprint) = captured_retry
            .unwrap_or_else(|| {
                #[expect(clippy::expect_used, reason = "all create_lease callers validated this authority; no authority removal intervenes")]
                let projection = &self
                    .record(authority_id)
                    .expect("claim authority was already validated")
                    .projection;
                (
                    identity.occurrence_id(),
                    projection.retry_policy.clone(),
                    projection.definition_fingerprint.clone(),
                )
            });
        let lease = DeliveryLeaseV1 {
            authority_id: authority_id.clone(),
            claim_id,
            lease_owner_id: lease_owner_id.to_owned(),
            delivery_id: delivery_id.clone(),
            run_id: run_id.clone(),
            kind,
            identity,
            root_occurrence_id,
            definition_fingerprint,
            retry_policy,
            claimed_at_ms: now_ms,
            heartbeat_at_ms: now_ms,
            lease_expires_at_ms: now_ms.saturating_add(LEASE_DURATION_MS),
        };
        self.state.active = Some(lease.clone());
        self.push_projection(
            "delivery_claimed",
            authority_id,
            Some(delivery_id),
            Some(run_id),
            lease.identity.scheduled_for_ms(),
            None,
            None,
            false,
            None,
            now_ms,
        )?;
        Ok(lease)
    }

    fn matching_active<'a>(
        &'a self,
        authority_id: &AuthorityIdV1,
        claim_id: &str,
        lease_owner_id: &str,
    ) -> AuthorityResult<&'a DeliveryLeaseV1> {
        let active = self.state.active.as_ref().ok_or_else(|| {
            AuthorityError::new("stale_fence", "there is no active delivery for this fence")
        })?;
        if &active.authority_id != authority_id
            || active.claim_id != claim_id
            || active.lease_owner_id != lease_owner_id
        {
            return Err(AuthorityError::new(
                "stale_fence",
                "authorityId, claimId and leaseOwnerId must all match",
            ));
        }
        Ok(active)
    }

    /// An absent native process may already have performed effects. Expire
    /// only the exact lease the host observed and never retry on absence alone.
    pub fn reconcile_observed(
        &mut self,
        absent: Option<&DeliveryLeaseV1>,
        now_ms: i64,
    ) -> AuthorityResult<ReconcileReceiptV1> {
        self.validate_clock(now_ms)?;
        if let Some(active) = &self.state.active {
            if now_ms > active.lease_expires_at_ms && absent != Some(active) {
                return Err(AuthorityError::new("stale_fence", "missing matching absence observation"));
            }
        }
        let receipt = self.expire(now_ms, false)?;
        self.commit_clock(now_ms);
        Ok(receipt)
    }

    fn reconcile_expired_internal(&mut self, now_ms: i64) -> AuthorityResult<ReconcileReceiptV1> {
        self.expire(now_ms, true)
    }

    fn expire(&mut self, now_ms: i64, retry_on_expiry: bool) -> AuthorityResult<ReconcileReceiptV1> {
        let expired_active = self
            .state
            .active
            .as_ref()
            .is_some_and(|lease| now_ms > lease.lease_expires_at_ms);
        // More than one outbox of retry roots can expire while offline.
        // Leave overflow roots durable for the next drain, including when
        // a live or expiring lease needs its reserved terminal slot.
        let remaining = MAX_PROJECTIONS.saturating_sub(self.occupied_projection_slots());
        if expired_active {
            self.ensure_terminal_projection_capacity(1)?;
        }

        let mut expired = 0;
        if let Some(lease) = self.state.active.take_if(|_| expired_active) {
            if retry_on_expiry {
                self.maybe_create_retry_source(
                    &lease.authority_id,
                    &lease,
                    &CompletionOutcomeV1::Failed,
                    now_ms,
                )?;
            }
            self.push_projection(
                "delivery_terminal",
                &lease.authority_id,
                Some(lease.delivery_id.clone()),
                Some(lease.run_id.clone()),
                lease.identity.scheduled_for_ms(),
                None,
                Some(CompletionOutcomeV1::Failed),
                true,
                Some("lease_expiry".to_owned()),
                now_ms,
            )?;
            expired = 1;
        }

        let expired_sources: Vec<(AuthorityIdV1, RetrySourceV1)> = self
            .state
            .authorities
            .values_mut()
            .flat_map(|record| {
                let id = &record.projection.authority_id;
                record
                    .retry_sources
                    .extract_if(.., move |source| now_ms > source.expires_at_ms)
                    .map(move |source| (id.clone(), source))
            })
            // Dropping the iterator leaves the unvisited sources in their original order.
            .take(remaining)
            .collect();
        for (authority_id, source) in &expired_sources {
            self.push_projection(
                "retry_expired",
                authority_id,
                Some(source.source_delivery_id.clone()),
                Some(source.source_run_id.clone()),
                None,
                Some("retry_source_ttl".to_owned()),
                None,
                false,
                Some("retry_expiry".to_owned()),
                now_ms,
            )?;
        }
        Ok(ReconcileReceiptV1 {
            expired,
            retry_expired: expired_sources.len(),
        })
    }

    fn maybe_create_retry_source(
        &mut self,
        authority_id: &AuthorityIdV1,
        lease: &DeliveryLeaseV1,
        outcome: &CompletionOutcomeV1,
        now_ms: i64,
    ) -> AuthorityResult<Option<i64>> {
        let record = self.record(authority_id)?;
        let policy = lease.retry_policy.clone();
        let retryable_outcome = *outcome == CompletionOutcomeV1::Failed
            || (*outcome == CompletionOutcomeV1::Canceled && policy.retry_canceled);
        let next_attempt = lease.identity.attempt().saturating_add(1);
        if !retryable_outcome
            || policy.strategy == RetryStrategyV1::None
            || next_attempt > policy.max_attempts
        {
            return Ok(None);
        }
        if record.retry_sources.len() >= MAX_RETRY_SOURCES_PER_AUTHORITY
            || self.retry_source_count() >= MAX_RETRY_SOURCES_GLOBAL
        {
            return Err(AuthorityError::new(
                "retry_capacity_exhausted",
                "retry sources are never evicted to make room",
            ));
        }
        let exponent = u32::from(next_attempt.saturating_sub(2)).min(62);
        let multiplier = match policy.strategy {
            RetryStrategyV1::Exponential => 1_i64.checked_shl(exponent).unwrap_or(i64::MAX),
            _ => 1,
        };
        let delay = policy
            .base_delay_ms
            .saturating_mul(multiplier)
            .min(policy.max_delay_ms);
        let source = RetrySourceV1 {
            source_delivery_id: match &lease.identity {
                DeliveryIdentityV1::Retry {
                    source_delivery_id, ..
                } => source_delivery_id.clone(),
                _ => lease.delivery_id.clone(),
            },
            source_run_id: match &lease.identity {
                DeliveryIdentityV1::Retry { source_run_id, .. } => source_run_id.clone(),
                _ => lease.run_id.clone(),
            },
            root_occurrence_id: lease.root_occurrence_id.clone(),
            definition_fingerprint: lease.definition_fingerprint.clone(),
            next_attempt,
            due_at_ms: now_ms.saturating_add(delay),
            expires_at_ms: now_ms.saturating_add(RETRY_SOURCE_TTL_MS),
            retry_policy: policy,
        };
        let retry_scheduled_for_ms = source.due_at_ms;
        self.record_mut(authority_id)?.retry_sources.push(source);
        Ok(Some(retry_scheduled_for_ms))
    }

    /// Discard only the exact pending attempt inspected by the native owner.
    /// A later failure of the same root can already have a different source.
    pub fn discard_pending_retry(
        &mut self,
        id: &AuthorityIdV1,
        observed: &RetrySourceV1,
    ) -> AuthorityResult<()> {
        self.record_mut(id)?.retry_sources.retain(|source| source != observed);
        Ok(())
    }

    fn due_retry_source_index(
        &self,
        authority_id: &AuthorityIdV1,
        now_ms: i64,
    ) -> AuthorityResult<Option<usize>> {
        Ok(self
            .record(authority_id)?
            .retry_sources
            .iter()
            .enumerate()
            .filter(|(_, source)| source.due_at_ms <= now_ms && now_ms <= source.expires_at_ms)
            .min_by_key(|(_, source)| (source.due_at_ms, source.next_attempt))
            .map(|(index, _)| index))
    }

    #[allow(clippy::too_many_arguments)]
    fn push_projection(
        &mut self,
        kind: &str,
        authority_id: &AuthorityIdV1,
        delivery_id: Option<String>,
        run_id: Option<String>,
        scheduled_for_ms: Option<i64>,
        skip_reason: Option<String>,
        outcome: Option<CompletionOutcomeV1>,
        interrupted_by_restart: bool,
        completion_source: Option<String>,
        now_ms: i64,
    ) -> AuthorityResult<()> {
        self.ensure_projection_capacity(1)?;
        self.state.projection_generation = self
            .state
            .projection_generation
            .checked_add(1)
            .ok_or_else(|| {
                AuthorityError::new("generation_exhausted", "projection generation exhausted")
            })?;
        let projection_id = format!(
            "aproj1_{}_{}",
            self.state.state_epoch, self.state.projection_generation
        );
        self.state.projections.push(AuthorityProjectionEventV1 {
            projection_id,
            kind: kind.to_owned(),
            authority_id: authority_id.clone(),
            delivery_id,
            run_id,
            scheduled_for_ms,
            skip_reason,
            outcome,
            interrupted_by_restart,
            completion_source,
            occurred_at_ms: now_ms,
            lease: (kind == "delivery_claimed")
                .then(|| self.state.active.clone())
                .flatten(),
        });
        Ok(())
    }

    /// New projections and expiry notifications cannot spend the active lease's terminal slot.
    fn occupied_projection_slots(&self) -> usize {
        self.state
            .projections
            .len()
            .saturating_add(usize::from(self.state.active.is_some()))
    }

    fn ensure_projection_capacity(&self, needed: usize) -> AuthorityResult<()> {
        if self.occupied_projection_slots().saturating_add(needed) > MAX_PROJECTIONS {
            return Err(AuthorityError::new(
                "projection_capacity_exhausted",
                "unacknowledged projections and the active terminal reservation are never evicted",
            ));
        }
        Ok(())
    }

    fn ensure_terminal_projection_capacity(&self, needed: usize) -> AuthorityResult<()> {
        if self.state.projections.len().saturating_add(needed) > MAX_PROJECTIONS {
            return Err(AuthorityError::new(
                "projection_capacity_exhausted",
                "the active terminal reservation cannot exceed the bounded outbox",
            ));
        }
        Ok(())
    }

    fn retry_source_count(&self) -> usize {
        self.state
            .authorities
            .values()
            .map(|record| record.retry_sources.len())
            .sum()
    }

    /// The live lease's heartbeat/complete (and Stop) absorb a clock step back of at most one
    /// lease: time stands still at the mark, never replayed or extended. Larger steps stay refused.
    fn live_lease_now(&self, now_ms: i64) -> AuthorityResult<i64> {
        let high_water = self.state.clock_high_water_ms;
        if now_ms < high_water && high_water - now_ms <= LEASE_DURATION_MS {
            return Ok(high_water);
        }
        self.validate_clock(now_ms).map(|()| now_ms)
    }

    fn validate_clock(&self, now_ms: i64) -> AuthorityResult<()> {
        if now_ms < self.state.clock_high_water_ms {
            return Err(AuthorityError::clock_regressed(self.state.clock_high_water_ms));
        }
        Ok(())
    }

    fn commit_clock(&mut self, now_ms: i64) {
        self.state.clock_high_water_ms = self.state.clock_high_water_ms.max(now_ms);
    }

    fn record(&self, authority_id: &AuthorityIdV1) -> AuthorityResult<&AuthorityRecordV1> {
        self.state
            .authorities
            .get(authority_id.as_str())
            .ok_or_else(|| {
                AuthorityError::new(
                    "authority_not_found",
                    "authority source is unavailable and cannot be reconstructed",
                )
            })
    }

    fn record_mut(
        &mut self,
        authority_id: &AuthorityIdV1,
    ) -> AuthorityResult<&mut AuthorityRecordV1> {
        self.state
            .authorities
            .get_mut(authority_id.as_str())
            .ok_or_else(|| {
                AuthorityError::new(
                    "authority_not_found",
                    "authority source is unavailable and cannot be reconstructed",
                )
            })
    }
}

pub(crate) fn validate_projection(projection: &AuthorityProjectionV1) -> AuthorityResult<()> {
    validate_nonempty(&projection.automation_id, "automation_id_invalid")?;
    if projection.revision == 0
        || projection.created_at_ms < 0
        || projection.cooldown_until_ms.is_some_and(|value| value < 0)
    {
        return Err(AuthorityError::new(
            "projection_invalid",
            "revision must be positive and projected timestamps must be nonnegative",
        ));
    }
    validate_digest(
        &projection.workspace_root_digest,
        "workspace_digest_invalid",
    )?;
    validate_digest(&projection.fingerprint, "fingerprint_invalid")?;
    validate_digest(
        &projection.definition_fingerprint,
        "definition_fingerprint_invalid",
    )?;
    validate_time_zone(&projection.time_zone)?;
    let expected = AuthorityIdV1::parse(&format!(
        "adv1:{}:{}",
        projection.workspace_root_digest, projection.automation_id
    ))?;
    if projection.authority_id != expected {
        return Err(AuthorityError::new(
            "authority_identity_mismatch",
            "authorityId must bind workspaceRootDigest and automationId",
        ));
    }
    if let Some(schedule) = &projection.schedule {
        validate_schedule(schedule, &projection.time_zone)?;
    }
    validate_retry_policy(&projection.retry_policy)?;
    Ok(())
}

pub(crate) fn validate_retry_policy(retry: &crate::contract::RetryPolicyV1) -> AuthorityResult<()> {
    if retry.max_attempts == 0
        || retry.max_attempts > 64
        || retry.base_delay_ms <= 0
        || retry.max_delay_ms < retry.base_delay_ms
        || retry.max_delay_ms > RETRY_SOURCE_TTL_MS
        || (retry.strategy == RetryStrategyV1::None && retry.max_attempts != 1)
    {
        return Err(AuthorityError::new(
            "retry_policy_invalid",
            "retry policy is outside bounded native limits",
        ));
    }
    Ok(())
}

fn ensure_fingerprint(record: &AuthorityRecordV1, supplied: &str) -> AuthorityResult<()> {
    if record.projection.fingerprint != supplied {
        return Err(AuthorityError::new(
            "projection_fingerprint_mismatch",
            "stored authority projection and caller fingerprint differ",
        ));
    }
    Ok(())
}

fn validate_digest(value: &str, code: &'static str) -> AuthorityResult<()> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(AuthorityError::new(code, "expected lowercase sha256 hex"));
    }
    Ok(())
}

fn validate_nonempty(value: &str, code: &'static str) -> AuthorityResult<()> {
    if value.trim().is_empty() || value.len() > 256 {
        return Err(AuthorityError::new(
            code,
            "value must be non-empty and bounded",
        ));
    }
    Ok(())
}

fn validate_string_list(values: &[String], code: &'static str) -> AuthorityResult<()> {
    if values.len() > 256 {
        return Err(AuthorityError::new(
            code,
            "list exceeds the migration bound",
        ));
    }
    for value in values {
        validate_nonempty(value, code)?;
    }
    Ok(())
}

fn canonical_strings(mut values: Vec<String>) -> Vec<String> {
    values.sort();
    values.dedup();
    values
}

pub fn state_epoch(seed: &str) -> String {
    let digest = Sha256::digest(seed.as_bytes());
    digest.iter().take(12)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

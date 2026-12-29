use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::authority::{state_epoch, validate_projection, validate_retry_policy};
use crate::contract::{
    AuthorityError, AuthorityProjectionEventV1, AuthorityResult, AuthorityStateV1,
    CompletionOutcomeV1, DeliveryIdentityV1, DeliveryKindV1, DeliveryLeaseV1, RetrySourceV1,
    RetryStrategyV1, LEASE_DURATION_MS, MAX_ANSWERS, MAX_ANSWER_BYTES, MAX_AUTHORITIES, MAX_PARKED, MAX_PROJECTIONS, MAX_RETRY_SOURCES_GLOBAL,
    MAX_RETRY_SOURCES_PER_AUTHORITY, MAX_STATE_BYTES,
};

const STATE_FILE: &str = "authority-v1.json";
const LOCK_FILE: &str = "authority-v1.lock";
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug)]
pub struct AuthorityStore {
    root: PathBuf,
    state_path: PathBuf,
    lock_path: PathBuf,
    session_busy: Arc<AtomicBool>,
}

impl AuthorityStore {
    pub fn open(root: &Path) -> AuthorityResult<Self> {
        if !root.is_absolute() {
            return Err(AuthorityError::new(
                "state_root_invalid",
                "state root must be an absolute launch argument",
            ));
        }
        fs::create_dir_all(root).map_err(|error| io_error("state_root_unavailable", error))?;
        let canonical =
            fs::canonicalize(root).map_err(|error| io_error("state_root_unavailable", error))?;
        if !canonical.is_absolute() || !canonical.is_dir() {
            return Err(AuthorityError::new(
                "state_root_invalid",
                "state root must resolve to a directory",
            ));
        }
        let state_path = canonical.join(STATE_FILE);
        Ok(Self {
            // Until the first normal read, only an absent state file proves
            // there is no previous delivery awaiting recovery.
            session_busy: Arc::new(AtomicBool::new(state_path.try_exists().unwrap_or(true))),
            state_path,
            lock_path: canonical.join(LOCK_FILE),
            root: canonical,
        })
    }

    /// Read by the session timer, never used to make delivery decisions.
    /// All clones publish their observations under the existing file lock.
    pub fn session_busy(&self) -> bool {
        self.session_busy.load(Ordering::Acquire)
    }

    fn lock(&self) -> AuthorityResult<FileLock> {
        FileLock::acquire(&self.lock_path, LOCK_TIMEOUT)
            .inspect_err(|_| self.session_busy.store(true, Ordering::Release))
    }

    pub fn read(&self) -> AuthorityResult<AuthorityStateV1> {
        let _lock = self.lock()?;
        self.read_locked().map(|(state, _)| state)
    }

    /// Opaque custody identity of this canonical store root, stable on reset.
    pub fn identity(&self) -> String {
        state_epoch(&format!("automation-store-v1:{}", self.root.display()))
    }

    pub fn transact<T>(
        &self,
        mutation: impl FnOnce(&mut AuthorityStateV1) -> AuthorityResult<T>,
    ) -> AuthorityResult<T> {
        let _lock = self.lock()?;
        let (mut state, _) = self.read_locked()?;
        let result = mutation(&mut state)?;
        self.write_locked(&state)?;
        Ok(result)
    }

    /// Keep the native lock for the entire decision. Compare with the
    /// validated snapshot already needed by the domain so repeated polls,
    /// unchanged staging and no-due checks do not replace the same file.
    pub fn transact_authority<T>(
        &self,
        mutation: impl FnOnce(&mut crate::AutomationDeliveryAuthority) -> AuthorityResult<T>,
    ) -> AuthorityResult<T> {
        let _lock = self.lock()?;
        let (prior, persisted) = self.read_locked()?;
        let mut authority = crate::AutomationDeliveryAuthority::new(prior.clone());
        let result = mutation(&mut authority)?;
        if !persisted || authority.state() != &prior {
            self.write_locked(authority.state())?;
        }
        Ok(result)
    }

    fn write_locked(&self, state: &AuthorityStateV1) -> AuthorityResult<()> {
        let result = self.persist_locked(state);
        self.session_busy.store(result.is_err() || state.leases().next().is_some(), Ordering::Release);
        result
    }

    fn persist_locked(&self, state: &AuthorityStateV1) -> AuthorityResult<()> {
        validate_state(state)?;
        let mut serialized = serde_json::to_vec(state)
            .map_err(|error| AuthorityError::new("state_serialize_failed", error.to_string()))?;
        serialized.push(b'\n');
        if serialized.len() > MAX_STATE_BYTES {
            return Err(AuthorityError::new(
                "state_capacity_exhausted",
                "authority document exceeds 8 MiB and is never truncated or evicted",
            ));
        }
        codevalanche_fs_atomic::atomic::replace_file(&self.state_path, &serialized)
            .map_err(|error| AuthorityError::new("state_write_failed", error.to_string()))?;
        Ok(())
    }

    fn read_locked(&self) -> AuthorityResult<(AuthorityStateV1, bool)> {
        let result = self.load_locked();
        let busy = result.as_ref().map_or(true, |(state, _)| state.leases().next().is_some());
        self.session_busy.store(busy, Ordering::Release);
        result
    }

    fn load_locked(&self) -> AuthorityResult<(AuthorityStateV1, bool)> {
        if !self.state_path.try_exists().map_err(|error| io_error("state_unavailable", error))? {
            let seed = format!(
                "{}:{}:{}",
                self.root.display(),
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            );
            return Ok((AuthorityStateV1::new(state_epoch(&seed)), false));
        }
        let metadata =
            fs::metadata(&self.state_path).map_err(|error| io_error("state_unavailable", error))?;
        if !metadata.is_file() || metadata.len() > MAX_STATE_BYTES as u64 {
            return Err(AuthorityError::new(
                "state_oversize",
                "authority state is not a bounded regular file",
            ));
        }
        let bytes = read_state_bytes(
            File::open(&self.state_path).map_err(|error| io_error("state_unavailable", error))?,
            metadata.len(),
        )?;
        let state: AuthorityStateV1 = serde_json::from_slice(&bytes)
            .map_err(|error| AuthorityError::new("state_corrupt", error.to_string()))?;
        validate_state(&state)?;
        Ok((state, true))
    }

}

// Kept separate so a stale filesystem size can be exercised deterministically.
fn read_state_bytes(reader: impl Read, metadata_len: u64) -> AuthorityResult<Vec<u8>> {
    let oversize = || {
        AuthorityError::new(
            "state_oversize",
            "authority state is not a bounded regular file",
        )
    };
    if metadata_len > MAX_STATE_BYTES as u64 {
        return Err(oversize());
    }
    let capacity = usize::try_from(metadata_len).map_err(|_| oversize())?;
    let mut bytes = Vec::with_capacity(capacity);
    // A concurrent writer may grow the open file after metadata was sampled.
    reader
        .take(MAX_STATE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| io_error("state_unavailable", error))?;
    if bytes.len() > MAX_STATE_BYTES {
        return Err(oversize());
    }
    Ok(bytes)
}

fn validate_state(state: &AuthorityStateV1) -> AuthorityResult<()> {
    if state.schema_version != 1
        || !is_lower_hex(&state.state_epoch, 24)
        || state.clock_high_water_ms < 0
        || state.projection_generation < state.generation
        || state.authorities.len() > MAX_AUTHORITIES
        || state.projections.len() > MAX_PROJECTIONS
        || state.parked.len() > MAX_PARKED
        || state.answers.len() > MAX_ANSWERS
        || state.answers.iter().any(|answer| answer.body.len() > MAX_ANSWER_BYTES)
        || state.projections.len().saturating_add(state.leases().count()) > MAX_PROJECTIONS
    {
        return Err(AuthorityError::new(
            "state_corrupt",
            "state header or a hard capacity invariant is invalid",
        ));
    }
    let retry_count: usize = state
        .authorities
        .values()
        .map(|record| record.retry_sources.len())
        .sum();
    if retry_count > MAX_RETRY_SOURCES_GLOBAL
        || state
            .authorities
            .values()
            .any(|record| record.retry_sources.len() > MAX_RETRY_SOURCES_PER_AUTHORITY)
    {
        return Err(AuthorityError::new(
            "state_corrupt",
            "retry source capacity invariant is invalid",
        ));
    }
    for (key, record) in &state.authorities {
        validate_projection(&record.projection).map_err(state_semantic_error)?;
        require_state(
            key == record.projection.authority_id.as_str(),
            "authority map key disagrees with its typed identity",
        )?;
        require_state(
            !record.active || record.projection.enabled,
            "active authority projection is disabled",
        )?;
        require_state(
            !record.active || record.legacy_running_run_ids.is_empty(),
            "active authority retains legacy running rows",
        )?;
        require_state(
            record
                .scheduled_through_ms
                .is_none_or(|value| value >= 0 && value <= state.clock_high_water_ms),
            "schedule high-water is outside the persisted clock",
        )?;
        require_state(
            record.deferred_occurrence_ms.is_none_or(|value| {
                value >= 0
                    && record.projection.schedule.is_some()
                    && record
                        .scheduled_through_ms
                        .is_some_and(|high_water| value <= high_water)
            }),
            "a deferred occurrence is outside the schedule it belongs to",
        )?;
        validate_canonical_strings(&record.legacy_running_run_ids)?;
        let mut source_deliveries = BTreeSet::new();
        for source in &record.retry_sources {
            validate_retry_source(state, key, source)?;
            require_state(
                source_deliveries.insert(&source.source_delivery_id),
                "retry source delivery is duplicated",
            )?;
        }
    }
    validate_projection_events(state)?;
    if let Some(active) = &state.active {
        validate_active_lease(state, active)?;
    }
    let mut held: BTreeSet<_> = state.active.iter().map(|active| &active.delivery_id).collect();
    let mut waiting = BTreeSet::new();
    for parked in &state.parked {
        validate_delivery_lease(state, &parked.lease)?;
        validate_claimed_lease(state, &parked.lease)?;
        require_state(
            held.insert(&parked.lease.delivery_id) && waiting.insert(parked.lease.authority_id.as_str()),
            "an automation has two waiting deliveries",
        )?;
    }
    Ok(())
}

fn validate_retry_source(
    state: &AuthorityStateV1,
    authority_id: &str,
    source: &RetrySourceV1,
) -> AuthorityResult<()> {
    validate_retry_policy(&source.retry_policy).map_err(state_semantic_error)?;
    require_state(
        source.retry_policy.strategy != RetryStrategyV1::None,
        "pending retry source has no retry strategy",
    )?;
    require_state(
        source.next_attempt >= 2 && source.next_attempt <= source.retry_policy.max_attempts,
        "retry attempt is outside its captured policy",
    )?;
    require_state(
        is_lower_hex(&source.definition_fingerprint, 64),
        "retry source definition fingerprint is invalid",
    )?;
    require_state(
        source.due_at_ms >= 0 && source.expires_at_ms >= source.due_at_ms,
        "retry timing is incoherent",
    )?;
    let generation = validate_native_delivery_pair(
        &state.state_epoch,
        &source.source_delivery_id,
        &source.source_run_id,
    )?;
    require_state(
        generation <= state.generation,
        "retry source references a future delivery generation",
    )?;
    validate_root_occurrence(&source.root_occurrence_id, authority_id)?;
    if let Some(claimed) = claimed_lease(state, &source.source_delivery_id) {
        require_state(
            claimed.run_id == source.source_run_id
                && claimed.root_occurrence_id == source.root_occurrence_id
                && claimed.definition_fingerprint == source.definition_fingerprint
                && claimed.retry_policy == source.retry_policy,
            "retry source disagrees with its durable source claim",
        )?;
    }
    Ok(())
}

fn validate_projection_events(state: &AuthorityStateV1) -> AuthorityResult<()> {
    let mut previous_sequence = 0_u64;
    let mut claimed_deliveries = BTreeSet::new();
    let mut terminal_deliveries = BTreeSet::new();
    for event in &state.projections {
        let sequence = parse_projection_sequence(&event.projection_id, &state.state_epoch)?;
        require_state(
            sequence > previous_sequence && sequence <= state.projection_generation,
            "projection ids are not monotonic",
        )?;
        previous_sequence = sequence;
        require_state(
            state.authorities.contains_key(event.authority_id.as_str()),
            "projection references an unavailable authority",
        )?;
        require_state(
            event.occurred_at_ms >= 0 && event.occurred_at_ms <= state.clock_high_water_ms,
            "projection time is outside the persisted clock",
        )?;
        validate_projection_event(state, event)?;
        if event.kind == "delivery_claimed" {
            let delivery_id = event.delivery_id.as_ref().ok_or_else(state_corrupt)?;
            require_state(
                claimed_deliveries.insert(delivery_id),
                "delivery has duplicate claimed projections",
            )?;
        }
        if event.kind == "delivery_terminal" {
            if let Some(delivery_id) = &event.delivery_id {
                require_state(
                    terminal_deliveries.insert(delivery_id),
                    "delivery has duplicate terminal projections",
                )?;
            }
        }
    }
    Ok(())
}

fn validate_projection_event(
    state: &AuthorityStateV1,
    event: &AuthorityProjectionEventV1,
) -> AuthorityResult<()> {
    require_state(
        event
            .scheduled_for_ms
            .is_none_or(|value| value >= 0 && value <= event.occurred_at_ms),
        "projection schedule time is incoherent",
    )?;
    match event.kind.as_str() {
        "delivery_claimed" => {
            let generation = validate_event_delivery_pair(state, event)?;
            let lease = event.lease.as_ref().ok_or_else(state_corrupt)?;
            let lease_generation = validate_delivery_lease(state, lease)?;
            require_state(
                generation == lease_generation
                    && event.authority_id == lease.authority_id
                    && event.delivery_id.as_deref() == Some(lease.delivery_id.as_str())
                    && event.run_id.as_deref() == Some(lease.run_id.as_str())
                    && event.scheduled_for_ms == lease.identity.scheduled_for_ms()
                    && event.occurred_at_ms == lease.claimed_at_ms
                    && lease.heartbeat_at_ms == lease.claimed_at_ms
                    && lease.lease_expires_at_ms
                        == lease.claimed_at_ms.saturating_add(LEASE_DURATION_MS),
                "claimed projection and recoverable lease disagree",
            )?;
            require_state(
                event.skip_reason.is_none()
                    && event.outcome.is_none()
                    && !event.interrupted_by_restart
                    && event.completion_source.is_none(),
                "claimed projection has terminal or skip fields",
            )
        }
        "occurrence_skipped" => require_state(
            event.delivery_id.is_none()
                && event.run_id.is_none()
                && event.scheduled_for_ms.is_some()
                && matches!(
                    event.skip_reason.as_deref(),
                    Some("previous_run_running" | "cooldown" | "misfire_policy")
                )
                && event.outcome.is_none()
                && !event.interrupted_by_restart
                && event.completion_source.is_none()
                && event.lease.is_none(),
            "skip projection fields are incoherent",
        ),
        "delivery_terminal" => {
            require_state(
                event.lease.is_none(),
                "terminal projection unexpectedly carries a lease",
            )?;
            require_state(
                event
                    .run_id
                    .as_deref()
                    .is_some_and(|value| is_bounded(value, 256)),
                "terminal projection has no bounded run id",
            )?;
            require_state(
                event.skip_reason.is_none() && event.outcome.is_some(),
                "terminal projection fields are incomplete",
            )?;
            match event.completion_source.as_deref() {
                Some("explicit_terminal") => {
                    validate_event_delivery_pair(state, event)?;
                    require_state(
                        !event.interrupted_by_restart,
                        "explicit terminal is marked interrupted",
                    )
                }
                Some("lease_expiry") => {
                    validate_event_delivery_pair(state, event)?;
                    require_state(
                        event.interrupted_by_restart
                            && event.outcome == Some(CompletionOutcomeV1::Failed),
                        "lease expiry terminal is incoherent",
                    )
                }
                Some("legacy_reconciliation") => require_state(
                    event.delivery_id.is_none()
                        && event.interrupted_by_restart
                        && event.outcome == Some(CompletionOutcomeV1::Failed),
                    "legacy terminal is incoherent",
                ),
                _ => require_state(
                    false,
                    "terminal projection has an unknown completion source",
                ),
            }
        }
        "retry_expired" => {
            validate_event_delivery_pair(state, event)?;
            require_state(
                event.scheduled_for_ms.is_none()
                    && event.skip_reason.as_deref() == Some("retry_source_ttl")
                    && event.outcome.is_none()
                    && !event.interrupted_by_restart
                    && event.completion_source.as_deref() == Some("retry_expiry")
                    && event.lease.is_none(),
                "retry expiry projection is incoherent",
            )
        }
        _ => require_state(false, "projection kind is outside the closed vocabulary"),
    }
}

fn validate_event_delivery_pair(
    state: &AuthorityStateV1,
    event: &AuthorityProjectionEventV1,
) -> AuthorityResult<u64> {
    let delivery_id = event.delivery_id.as_deref().ok_or_else(state_corrupt)?;
    let run_id = event.run_id.as_deref().ok_or_else(state_corrupt)?;
    let generation = validate_native_delivery_pair(&state.state_epoch, delivery_id, run_id)?;
    require_state(
        generation <= state.generation,
        "projection references a future delivery generation",
    )?;
    Ok(generation)
}

fn validate_active_lease(
    state: &AuthorityStateV1,
    active: &DeliveryLeaseV1,
) -> AuthorityResult<()> {
    let generation = validate_delivery_lease(state, active)?;
    require_state(
        generation == state.generation,
        "active fence does not match the current generation",
    )?;
    validate_claimed_lease(state, active)
}

fn validate_claimed_lease(state: &AuthorityStateV1, active: &DeliveryLeaseV1) -> AuthorityResult<()> {
    if let Some(claimed) = claimed_lease(state, &active.delivery_id) {
        require_state(
            active.authority_id == claimed.authority_id
                && active.claim_id == claimed.claim_id
                && active.lease_owner_id == claimed.lease_owner_id
                && active.delivery_id == claimed.delivery_id
                && active.run_id == claimed.run_id
                && active.kind == claimed.kind
                && active.identity == claimed.identity
                && active.root_occurrence_id == claimed.root_occurrence_id
                && active.definition_fingerprint == claimed.definition_fingerprint
                && active.retry_policy == claimed.retry_policy
                && active.claimed_at_ms == claimed.claimed_at_ms
                && active.heartbeat_at_ms >= claimed.heartbeat_at_ms
                && active.lease_expires_at_ms >= claimed.lease_expires_at_ms,
            "active lease disagrees with its durable claim",
        )?;
    }
    Ok(())
}

fn validate_delivery_lease(
    state: &AuthorityStateV1,
    active: &DeliveryLeaseV1,
) -> AuthorityResult<u64> {
    let record = state
        .authorities
        .get(active.authority_id.as_str())
        .ok_or_else(state_corrupt)?;
    require_state(
        is_bounded(&active.lease_owner_id, 256),
        "active lease owner is invalid",
    )?;
    validate_retry_policy(&active.retry_policy).map_err(state_semantic_error)?;
    require_state(
        is_lower_hex(&active.definition_fingerprint, 64),
        "lease definition fingerprint is invalid",
    )?;
    validate_root_occurrence(&active.root_occurrence_id, active.authority_id.as_str())?;
    let generation =
        validate_native_delivery_pair(&state.state_epoch, &active.delivery_id, &active.run_id)?;
    require_state(
        generation <= state.generation
            && active.claim_id == format!("{}:{generation}", state.state_epoch),
        "lease fence does not match its delivery generation",
    )?;
    require_state(
        active.claimed_at_ms >= 0
            && active.claimed_at_ms <= active.heartbeat_at_ms
            && active.heartbeat_at_ms <= state.clock_high_water_ms
            && active.lease_expires_at_ms > active.heartbeat_at_ms
            && active.lease_expires_at_ms - active.heartbeat_at_ms <= LEASE_DURATION_MS,
        "active lease timing is invalid",
    )?;
    match (&active.kind, &active.identity) {
        (
            DeliveryKindV1::Scheduled | DeliveryKindV1::CatchUp,
            DeliveryIdentityV1::Schedule {
                authority_id,
                scheduled_for_ms,
            },
        ) => {
            require_state(
                authority_id == &active.authority_id
                    && *scheduled_for_ms >= 0
                    && *scheduled_for_ms <= active.claimed_at_ms,
                "schedule lease identity is incoherent",
            )?;
            require_state(
                active.root_occurrence_id == active.identity.occurrence_id(),
                "schedule lease lost its root occurrence",
            )?;
            require_state(
                record
                    .scheduled_through_ms
                    .is_some_and(|value| value >= *scheduled_for_ms),
                "schedule lease is beyond its high-water",
            )
        }
        (
            DeliveryKindV1::Retry,
            DeliveryIdentityV1::Retry {
                authority_id,
                root_occurrence_id,
                source_delivery_id,
                source_run_id,
                attempt,
            },
        ) => {
            let source_generation = validate_native_delivery_pair(
                &state.state_epoch,
                source_delivery_id,
                source_run_id,
            )?;
            require_state(
                authority_id == &active.authority_id
                    && root_occurrence_id == &active.root_occurrence_id
                    && *attempt >= 2
                    && *attempt <= active.retry_policy.max_attempts
                    && active.retry_policy.strategy != RetryStrategyV1::None
                    && source_generation < generation,
                "retry lease identity is incoherent",
            )?;
            validate_root_occurrence(root_occurrence_id, active.authority_id.as_str())
        }
        (
            DeliveryKindV1::Manual,
            DeliveryIdentityV1::Manual {
                authority_id,
                invocation_sequence,
                manual_of_run_id,
            },
        ) => {
            require_state(
                active.root_occurrence_id == active.identity.occurrence_id(),
                "manual lease lost its root occurrence",
            )?;
            require_state(
                authority_id == &active.authority_id
                    && *invocation_sequence > 0
                    && *invocation_sequence <= record.next_manual_sequence
                    && manual_of_run_id
                        .as_deref()
                        .is_none_or(|value| is_bounded(value, 256)),
                "manual lease identity is incoherent",
            )
        }
        _ => require_state(false, "active delivery kind and identity disagree"),
    }?;
    Ok(generation)
}

fn claimed_lease<'a>(
    state: &'a AuthorityStateV1,
    delivery_id: &str,
) -> Option<&'a DeliveryLeaseV1> {
    state
        .projections
        .iter()
        .find(|event| {
            event.kind == "delivery_claimed" && event.delivery_id.as_deref() == Some(delivery_id)
        })
        .and_then(|event| event.lease.as_ref())
}

fn validate_native_delivery_pair(
    epoch: &str,
    delivery_id: &str,
    run_id: &str,
) -> AuthorityResult<u64> {
    let delivery_generation = parse_generation(delivery_id, &format!("adelv1_{epoch}_"))?;
    let run_generation = parse_generation(run_id, &format!("arun_native_{epoch}_"))?;
    require_state(
        delivery_generation == run_generation,
        "delivery and run generations disagree",
    )?;
    Ok(delivery_generation)
}

fn parse_generation(value: &str, prefix: &str) -> AuthorityResult<u64> {
    let suffix = value.strip_prefix(prefix).ok_or_else(state_corrupt)?;
    let generation = suffix.parse::<u64>().map_err(|_| state_corrupt())?;
    require_state(
        generation > 0 && suffix == generation.to_string(),
        "native generation must be positive canonical decimal",
    )?;
    Ok(generation)
}

fn parse_projection_sequence(value: &str, epoch: &str) -> AuthorityResult<u64> {
    parse_generation(value, &format!("aproj1_{epoch}_"))
}

fn validate_root_occurrence(value: &str, authority_id: &str) -> AuthorityResult<()> {
    let manual_prefix = format!("manual:{authority_id}:");
    let schedule_prefix = format!("sched:{authority_id}:");
    if let Some(sequence) = value.strip_prefix(&manual_prefix) {
        let sequence_number = sequence.parse::<u64>().map_err(|_| state_corrupt())?;
        return require_state(
            sequence_number > 0 && sequence == sequence_number.to_string(),
            "manual root occurrence is invalid",
        );
    }
    if let Some(scheduled_for) = value.strip_prefix(&schedule_prefix) {
        let scheduled_for_ms = scheduled_for.parse::<i64>().map_err(|_| state_corrupt())?;
        return require_state(
            scheduled_for_ms >= 0 && scheduled_for == scheduled_for_ms.to_string(),
            "schedule root occurrence is invalid",
        );
    }
    require_state(false, "retry root occurrence is not canonical")
}

fn validate_canonical_strings(values: &[String]) -> AuthorityResult<()> {
    require_state(
        values.len() <= MAX_PROJECTIONS,
        "legacy row list exceeds its bound",
    )?;
    let mut previous: Option<&str> = None;
    for value in values {
        require_state(is_bounded(value, 256), "legacy run id is invalid")?;
        require_state(
            previous.is_none_or(|item| item < value.as_str()),
            "legacy run ids are not canonical",
        )?;
        previous = Some(value);
    }
    Ok(())
}

fn is_lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn is_bounded(value: &str, maximum: usize) -> bool {
    !value.trim().is_empty() && value.len() <= maximum
}

fn require_state(condition: bool, detail: &'static str) -> AuthorityResult<()> {
    if condition {
        Ok(())
    } else {
        Err(AuthorityError::new("state_corrupt", detail))
    }
}

fn state_corrupt() -> AuthorityError {
    AuthorityError::new(
        "state_corrupt",
        "persisted state violates the closed semantic contract",
    )
}

fn state_semantic_error(error: AuthorityError) -> AuthorityError {
    AuthorityError::new("state_corrupt", error.to_string())
}

fn io_error(code: &'static str, error: std::io::Error) -> AuthorityError {
    AuthorityError::new(code, error.to_string())
}

struct FileLock {
    file: File,
    #[cfg(not(windows))]
    marker: PathBuf,
}

impl FileLock {
    #[cfg(windows)]
    fn acquire(path: &Path, timeout: Duration) -> AuthorityResult<Self> {
        let file = codevalanche_fs_atomic::atomic::open_lock_file(path)
            .map_err(|error| io_error("lock_unavailable", error))?;
        Self::acquire_opened(file, timeout, || {
            AuthorityError::new(
                "lock_timeout",
                "authority lock was not acquired within five seconds",
            )
        })
    }

    #[cfg(not(windows))]
    fn acquire(path: &Path, timeout: Duration) -> AuthorityResult<Self> {
        let file = codevalanche_fs_atomic::atomic::open_lock_file(path)
            .map_err(|error| io_error("lock_unavailable", error))?;
        let marker = path.with_extension("exclusive");
        let started = Instant::now();
        loop {
            match file.try_lock() {
                Ok(()) => {
                    if claim_compatible_marker(&marker)? {
                        return Ok(Self { file, marker });
                    }
                    file.unlock()
                        .map_err(|error| io_error("lock_unavailable", error))?;
                    if started.elapsed() >= timeout {
                        return Err(AuthorityError::new(
                            "lock_timeout",
                            "legacy authority lock timed out",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(std::fs::TryLockError::WouldBlock) => {
                    if started.elapsed() >= timeout {
                        return Err(AuthorityError::new(
                            "lock_timeout",
                            "authority lock timed out",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(std::fs::TryLockError::Error(error)) => {
                    return Err(io_error("lock_unavailable", error));
                }
            }
        }
    }
}

#[cfg(windows)]
#[path = "../../shared/windows_store_lock.rs"]
mod windows_store_lock;

#[cfg(not(windows))]
impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.marker);
        let _ = self.file.unlock();
    }
}

#[cfg(not(windows))]
fn claim_compatible_marker(marker: &Path) -> AuthorityResult<bool> {
    const CONTENT: &[u8] = b"codevalanche-automation-os-lock-v1\n";
    match fs::symlink_metadata(marker) {
        Ok(info) => {
            // A current writer also owns the OS lock. A complete versioned
            // marker with that lock available is an interrupted current writer;
            // an empty legacy marker may still belong to a live older binary.
            return Ok(info.is_file()
                && info.len() == CONTENT.len() as u64
                && fs::read(marker).map_err(|error| io_error("lock_unavailable", error))?
                    == CONTENT);
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(io_error("lock_unavailable", error)),
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let candidate = marker.with_extension(format!("candidate.{}.{nonce}", std::process::id()));
    let result = (|| {
        codevalanche_fs_atomic::atomic::create_new_file(&candidate, CONTENT)
            .map_err(|error| io_error("lock_unavailable", error))?;
        // Publish complete ownership bytes atomically and without overwriting
        // a legacy writer that raced us. A crash cannot publish an empty marker.
        match codevalanche_fs_atomic::atomic::link_new(&candidate, marker) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(io_error("lock_unavailable", error)),
        }
    })();
    let _ = fs::remove_file(candidate);
    result
}

#[cfg(test)]
mod bounded_read_tests {
    use super::*;
    use std::fs::OpenOptions;
    use std::io::Seek;

    #[test]
    fn state_read_rejects_growth_after_metadata() -> Result<(), Box<dyn std::error::Error>> {
        let root = std::env::temp_dir().join(format!("astra73-state-{}", std::process::id()));
        fs::create_dir_all(&root)?;
        let path = root.join("state");
        fs::write(&path, b"{}")?;
        let mut file = File::open(&path)?;
        let size = file.metadata()?.len();
        OpenOptions::new()
            .write(true)
            .open(&path)?
            .set_len((MAX_STATE_BYTES + 1) as u64)?;
        let result = read_state_bytes(&mut file, size);
        let consumed = file.stream_position()?;
        fs::remove_dir_all(&root)?;
        assert!(consumed <= MAX_STATE_BYTES as u64 + 1);
        assert!(
            matches!(result, Err(ref error) if error.code() == "state_oversize"),
            "growing state must be refused as oversize, got {} bytes",
            result.map_or(0, |bytes| bytes.len())
        );
        Ok(())
    }

    #[test]
    fn state_read_rejects_wide_sparse_metadata_before_reading(
    ) -> Result<(), Box<dyn std::error::Error>> {
        // The length a sparse file reports, without allocating it: NTFS
        // reserves the whole extent of `set_len`, so a real 4 GiB file would
        // need 4 GiB free on the test machine.
        let metadata_len = (1u64 << 32) + 7;
        let mut file = std::io::Cursor::new(b"{}".to_vec());
        let result = read_state_bytes(&mut file, metadata_len);
        let consumed = file.stream_position()?;
        assert!(matches!(result, Err(ref error) if error.code() == "state_oversize"));
        assert_eq!(consumed, 0);
        Ok(())
    }

    #[test]
    fn state_read_accepts_the_exact_limit() -> Result<(), Box<dyn std::error::Error>> {
        let bytes = read_state_bytes(std::io::repeat(b'x').take(MAX_STATE_BYTES as u64), 0)?;
        assert_eq!(bytes.len(), MAX_STATE_BYTES);
        Ok(())
    }
}

/// Ș1 (28 Nov 2026): the store writes through the single door. Many writes
/// in a row leave one whole document and no staging file beside it, and a
/// fresh open reads the last one back.
#[cfg(test)]
mod s1_single_door_tests {
    use super::*;

    #[test]
    fn s1_repeated_writes_leave_one_whole_state_and_no_staging_files() {
        let base = std::env::var_os("FN3_TEST_ROOT").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        let root = base.join(format!("s1-automation-door-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos()));
        let store = AuthorityStore::open(&root).unwrap();
        for _ in 0..30 {
            store.transact(|_| Ok(())).unwrap();
        }
        let written = fs::read(root.join(STATE_FILE)).unwrap();
        let state: AuthorityStateV1 = serde_json::from_slice(&written).expect("the state is whole");
        validate_state(&state).unwrap();
        let reopened = AuthorityStore::open(&root).unwrap().read().unwrap();
        assert_eq!(serde_json::to_value(&reopened).unwrap(), serde_json::to_value(&state).unwrap());
        let staging: Vec<_> = fs::read_dir(&root).unwrap().filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n != STATE_FILE && n != LOCK_FILE).collect();
        assert!(staging.is_empty(), "staging files left: {staging:?}");
        let _ = fs::remove_dir_all(&root);
    }
}

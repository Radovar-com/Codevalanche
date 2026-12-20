use codevalanche_automation_delivery::{
    AuthorityDecisionV1, AuthorityIdV1, AuthorityProjectionV1, AuthorityStateV1,
    AutomationDeliveryAuthority, CompletionOutcomeV1, DeliveryKindV1, DeliveryLeaseV1,
    MisfirePolicyV1, RetryPolicyV1, RetryStrategyV1, SchedulePresetV1, ScheduleSpecV1, UpsertModeV1,
};

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;

struct Clock { now: i64 }
impl Clock {
    fn at(iso: &str) -> Self { Self { now: chrono::DateTime::parse_from_rfc3339(iso).unwrap().timestamp_millis() } }
    fn advance(&mut self, ms: i64) { self.now += ms; }
}
fn projection(clock: &Clock, preset: SchedulePresetV1, hour: u8, minute: u8, zone: &str, policy: MisfirePolicyV1) -> AuthorityProjectionV1 {
    AuthorityProjectionV1 {
        authority_id: AuthorityIdV1::parse(&format!("adv1:{}:atm_clock", "a".repeat(64))).unwrap(),
        automation_id: "atm_clock".into(), workspace_root_digest: "a".repeat(64), revision: 1,
        fingerprint: "f".repeat(64), created_at_ms: clock.now, enabled: true, time_zone: zone.into(),
        schedule: Some(ScheduleSpecV1 { preset, hour, minute, weekday: None }), misfire_policy: policy,
        retry_policy: RetryPolicyV1 { strategy: RetryStrategyV1::None, max_attempts: 1, base_delay_ms: 1000, max_delay_ms: 4000, retry_canceled: false },
        cooldown_until_ms: None, definition_fingerprint: "d".repeat(64),
    }
}
fn active(clock: &Clock, p: &AuthorityProjectionV1) -> AutomationDeliveryAuthority {
    let mut authority = AutomationDeliveryAuthority::new(AuthorityStateV1::new("clock-epoch"));
    authority.upsert_authority(p.clone(), UpsertModeV1::Disabled, clock.now).unwrap();
    authority.activate_authority(&p.authority_id, p.fingerprint.clone(), &[], clock.now).unwrap();
    authority
}
fn claim(authority: &mut AutomationDeliveryAuthority, p: &AuthorityProjectionV1, clock: &Clock) -> AuthorityDecisionV1 {
    authority.claim_due(&p.authority_id, &p.fingerprint, "clock-owner", clock.now).unwrap()
}
fn leased(decision: AuthorityDecisionV1) -> DeliveryLeaseV1 {
    match decision { AuthorityDecisionV1::Leased(lease) => lease, other => panic!("expected a lease: {other:?}") }
}
fn complete(authority: &mut AutomationDeliveryAuthority, lease: &DeliveryLeaseV1, outcome: CompletionOutcomeV1, clock: &Clock) -> Option<i64> {
    authority.complete(&lease.authority_id, &lease.claim_id, &lease.lease_owner_id, outcome, clock.now).unwrap().retry_scheduled_for_ms
}
fn restart(authority: AutomationDeliveryAuthority) -> AutomationDeliveryAuthority {
    // Real serialized state, as when the short-lived native host exits between beats.
    AutomationDeliveryAuthority::new(serde_json::from_slice(&serde_json::to_vec(&authority.into_state()).unwrap()).unwrap())
}
fn drain(authority: &mut AutomationDeliveryAuthority, clock: &Clock) {
    let ids: Vec<_> = authority.state().projections.iter().map(|p| p.projection_id.clone()).collect();
    for id in ids { authority.acknowledge_projection(&id, clock.now).unwrap(); }
}

#[test]
fn daily_dst_missing_and_repeated_wall_time_survive_restart_without_duplicate() {
    for (start, due, repeated, next) in [
        ("2026-03-29T00:00:00Z", "2026-03-29T01:00:00Z", "2026-03-29T01:30:00Z", "2026-03-30T00:30:00Z"),
        ("2026-10-24T22:00:00Z", "2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z", "2026-10-26T01:30:00Z"),
    ] {
        let mut clock = Clock::at(start);
        let p = projection(&clock, SchedulePresetV1::Daily, 3, 30, "Europe/Helsinki", MisfirePolicyV1::Skip);
        let mut authority = active(&clock, &p);
        clock = Clock::at(due);
        let lease = leased(claim(&mut authority, &p, &clock));
        assert_eq!(lease.identity.scheduled_for_ms(), Some(clock.now));
        complete(&mut authority, &lease, CompletionOutcomeV1::Success, &clock);
        authority = restart(authority);
        clock = Clock::at(repeated);
        assert!(matches!(claim(&mut authority, &p, &clock), AuthorityDecisionV1::NoDue));
        clock = Clock::at(next);
        assert_eq!(leased(claim(&mut authority, &p, &clock)).identity.scheduled_for_ms(), Some(clock.now));
    }
}

#[test]
fn eight_hours_asleep_or_closed_collapse_to_one_catch_up_or_one_skip() {
    for policy in [MisfirePolicyV1::Skip, MisfirePolicyV1::RunOnce] {
        for closed in [false, true] {
            let mut clock = Clock::at("2026-08-10T00:01:00Z");
            let p = projection(&clock, SchedulePresetV1::Hourly, 0, 0, "UTC", policy.clone());
            let mut authority = active(&clock, &p);
            if closed { authority = restart(authority); }
            clock.advance(8 * HOUR + 10 * MINUTE);
            match (policy.clone(), claim(&mut authority, &p, &clock)) {
                (MisfirePolicyV1::RunOnce, AuthorityDecisionV1::Leased(lease)) => {
                    assert_eq!(lease.kind, DeliveryKindV1::CatchUp);
                    assert_eq!(lease.identity.scheduled_for_ms(), Some(Clock::at("2026-08-10T08:00:00Z").now));
                    complete(&mut authority, &lease, CompletionOutcomeV1::Success, &clock);
                },
                (MisfirePolicyV1::Skip, AuthorityDecisionV1::Skipped(skip)) => assert_eq!(skip.skip_reason, "misfire_policy"),
                other => panic!("wrong misfire result: {other:?}"),
            }
            for _ in 0..8 { assert!(matches!(claim(&mut authority, &p, &clock), AuthorityDecisionV1::NoDue)); }
        }
    }
}

#[test]
fn zone_change_during_runtime_uses_the_new_local_slot_and_keeps_spent_slots_spent() {
    let mut clock = Clock::at("2026-08-10T05:00:00Z");
    let mut p = projection(&clock, SchedulePresetV1::Daily, 9, 0, "Europe/Helsinki", MisfirePolicyV1::RunOnce);
    let mut authority = active(&clock, &p);
    clock.advance(HOUR);
    let lease = leased(claim(&mut authority, &p, &clock));
    complete(&mut authority, &lease, CompletionOutcomeV1::Success, &clock);
    clock.advance(MINUTE);
    p.time_zone = "America/New_York".into(); p.fingerprint = "b".repeat(64);
    authority.upsert_authority(p.clone(), UpsertModeV1::Disabled, clock.now).unwrap();
    authority.activate_authority(&p.authority_id, p.fingerprint.clone(), &[], clock.now).unwrap();
    assert!(matches!(claim(&mut authority, &p, &clock), AuthorityDecisionV1::NoDue));
    clock = Clock::at("2026-08-10T13:00:00Z");
    assert_eq!(leased(claim(&mut authority, &p, &clock)).identity.scheduled_for_ms(), Some(clock.now));
}

#[test]
fn long_run_renews_lease_and_defers_only_the_newest_slot_without_overlap() {
    let mut clock = Clock::at("2026-08-10T00:01:00Z");
    let p = projection(&clock, SchedulePresetV1::Hourly, 0, 0, "UTC", MisfirePolicyV1::RunOnce);
    let mut authority = active(&clock, &p);
    clock = Clock::at("2026-08-10T01:00:00Z");
    let lease = leased(claim(&mut authority, &p, &clock));
    for _ in 0..(2 * 60 * 3) {
        clock.advance(20_000);
        authority.heartbeat(&p.authority_id, &lease.claim_id, &lease.lease_owner_id, clock.now).unwrap();
        let result = claim(&mut authority, &p, &clock);
        assert!(!matches!(result, AuthorityDecisionV1::Leased(_)), "a live run cannot overlap");
    }
    complete(&mut authority, &lease, CompletionOutcomeV1::Success, &clock);
    let deferred = leased(claim(&mut authority, &p, &clock));
    assert_eq!(deferred.identity.scheduled_for_ms(), Some(Clock::at("2026-08-10T03:00:00Z").now));
    complete(&mut authority, &deferred, CompletionOutcomeV1::Success, &clock);
    assert!(matches!(claim(&mut authority, &p, &clock), AuthorityDecisionV1::NoDue));
}

#[test]
fn retry_storm_is_bounded_even_when_every_attempt_expires_and_the_host_restarts() {
    let mut clock = Clock::at("2026-08-10T00:01:00Z");
    let mut p = projection(&clock, SchedulePresetV1::Daily, 9, 0, "UTC", MisfirePolicyV1::RunOnce);
    p.schedule = None;
    p.retry_policy.strategy = RetryStrategyV1::Exponential; p.retry_policy.max_attempts = 4;
    let mut authority = active(&clock, &p);
    let first = authority.claim_manual(&p.authority_id, &p.fingerprint, "clock-owner", None, clock.now).unwrap();
    let root = first.root_occurrence_id;
    for attempt in 1..=4 {
        clock.advance(60_001);
        assert_eq!(authority.reconcile_expired(clock.now).unwrap().expired, 1);
        let sources = &authority.state().authorities[p.authority_id.as_str()].retry_sources;
        if attempt == 4 { assert!(sources.is_empty()); break; }
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].due_at_ms - clock.now, [1000, 2000, 4000][attempt - 1]);
        clock.now = sources[0].due_at_ms;
        authority = restart(authority);
        drain(&mut authority, &clock);
        let retry = leased(claim(&mut authority, &p, &clock));
        assert_eq!(retry.identity.attempt(), (attempt + 1) as u16);
        assert_eq!(retry.root_occurrence_id, root);
    }
    clock.advance(8 * HOUR);
    assert!(matches!(claim(&mut authority, &p, &clock), AuthorityDecisionV1::NoDue));
}

#[test]
fn backward_clock_fails_closed_then_recovers_without_replaying_the_spent_slot() {
    let mut clock = Clock::at("2026-08-10T08:59:00Z");
    let p = projection(&clock, SchedulePresetV1::Daily, 9, 0, "UTC", MisfirePolicyV1::RunOnce);
    let mut authority = active(&clock, &p);
    clock.advance(MINUTE);
    let lease = leased(claim(&mut authority, &p, &clock));
    complete(&mut authority, &lease, CompletionOutcomeV1::Success, &clock);
    authority = restart(authority);
    clock.advance(-2 * HOUR);
    assert_eq!(authority.claim_due(&p.authority_id, &p.fingerprint, "other", clock.now).unwrap_err().code(), "clock_regressed");
    clock.advance(2 * HOUR);
    assert!(matches!(claim(&mut authority, &p, &clock), AuthorityDecisionV1::NoDue));
    clock.advance(24 * HOUR);
    assert_eq!(leased(claim(&mut authority, &p, &clock)).identity.scheduled_for_ms(), Some(clock.now));
}

#[test]
fn delete_cannot_retire_a_live_delivery_and_removes_all_retry_sources_after_completion() {
    let mut clock = Clock::at("2026-08-10T08:59:00Z");
    let mut p = projection(&clock, SchedulePresetV1::Daily, 9, 0, "UTC", MisfirePolicyV1::RunOnce);
    p.retry_policy.strategy = RetryStrategyV1::Fixed; p.retry_policy.max_attempts = 3;
    let mut authority = active(&clock, &p);
    clock.advance(MINUTE);
    let lease = leased(claim(&mut authority, &p, &clock));
    assert_eq!(authority.retire_authority(&p.authority_id, &p.fingerprint, clock.now).unwrap_err().code(), "active_lease_exists");
    assert!(authority.state().active.is_some());
    assert!(complete(&mut authority, &lease, CompletionOutcomeV1::Failed, &clock).is_some());
    authority.retire_authority(&p.authority_id, &p.fingerprint, clock.now).unwrap();
    authority = restart(authority);
    clock.advance(HOUR);
    assert!(authority.state().authorities.is_empty());
    assert_eq!(authority.claim_due(&p.authority_id, &p.fingerprint, "other", clock.now).unwrap_err().code(), "authority_not_found");
}

#[test]
fn hourly_real_hours_include_both_folds_and_exclude_the_spring_gap() {
    for start in ["2026-03-28T22:00:00Z", "2026-10-24T22:00:00Z"] {
        let mut clock = Clock::at(start);
        let p = projection(&clock, SchedulePresetV1::Hourly, 0, 30, "Europe/Helsinki", MisfirePolicyV1::Skip);
        let mut authority = active(&clock, &p);
        let mut instants = Vec::new();
        for _ in 0..8 * 60 {
            clock.advance(MINUTE);
            if let AuthorityDecisionV1::Leased(lease) = claim(&mut authority, &p, &clock) {
                instants.push(lease.identity.scheduled_for_ms().unwrap());
                complete(&mut authority, &lease, CompletionOutcomeV1::Success, &clock);
            }
        }
        let expected: Vec<_> = (0..8).map(|i| Clock::at(start).now + 30 * MINUTE + i * HOUR).collect();
        assert_eq!(instants, expected);
    }
}

#[test]
fn half_hour_dst_gap_and_fold_use_the_first_valid_wall_instant() {
    for (start, due, after_fold) in [
        ("2026-04-04T14:00:00Z", "2026-04-04T14:45:00Z", "2026-04-04T15:15:00Z"),
        ("2026-10-03T14:00:00Z", "2026-10-03T15:30:00Z", "2026-10-03T15:45:00Z"),
    ] {
        let mut clock = Clock::at(start);
        let (hour, minute) = if start.contains("04-04") { (1, 45) } else { (2, 15) };
        let p = projection(&clock, SchedulePresetV1::Daily, hour, minute, "Australia/Lord_Howe", MisfirePolicyV1::Skip);
        let mut authority = active(&clock, &p);
        clock = Clock::at(due);
        let lease = leased(claim(&mut authority, &p, &clock));
        assert_eq!(lease.identity.scheduled_for_ms(), Some(clock.now));
        complete(&mut authority, &lease, CompletionOutcomeV1::Success, &clock);
        clock = Clock::at(after_fold);
        assert!(matches!(claim(&mut authority, &p, &clock), AuthorityDecisionV1::NoDue));
    }
}

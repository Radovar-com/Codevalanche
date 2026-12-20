use codevalanche_automation_delivery::{
    AuthorityDecisionV1, AuthorityIdV1, AuthorityProjectionEventV1, AuthorityProjectionV1,
    AuthorityStateV1, AutomationDeliveryAuthority, CompletionOutcomeV1, DeliveryIdentityV1,
    DeliveryKindV1, MisfirePolicyV1, RetryPolicyV1, RetryStrategyV1, SchedulePresetV1,
    ScheduleSpecV1, UpsertModeV1, MAX_PROJECTIONS,
};

const HOUR: i64 = 60 * 60 * 1_000;

#[test]
fn n10_i3_deferred_recovery_keeps_its_delayed_label_at_a_fresh_latest_slot() {
    let (mut authority,id)=active_authority();
    let other=AuthorityIdV1::parse(&format!("adv1:{}:other","b".repeat(64))).unwrap();
    let mut p=projection(other.as_str());p.automation_id="other".into();p.workspace_root_digest="b".repeat(64);
    authority.upsert_authority(p,UpsertModeV1::Disabled,3).unwrap();
    authority.activate_authority(&other,"f".repeat(64),&[],4).unwrap();
    let now=10*HOUR+3*24*HOUR; // several older due slots were missed while closed
    let first=authority.claim_manual(&other,&"f".repeat(64),"owner",None,now).unwrap();
    assert!(matches!(authority.claim_due_with_catch_up_context(&id,&"f".repeat(64),"owner",now).unwrap(),AuthorityDecisionV1::Skipped(_)));
    authority.complete(&other,&first.claim_id,&first.lease_owner_id,CompletionOutcomeV1::Success,now+1).unwrap();
    let AuthorityDecisionV1::Leased(delayed)=authority.claim_due_with_catch_up_context(&id,&"f".repeat(64),"owner",now+2).unwrap() else {panic!("deferred due")};
    assert_eq!(delayed.kind,DeliveryKindV1::CatchUp,"missed-slot recovery keeps its classification after waiting behind another delivery");
}

#[test]
fn n10_i3_catch_up_context_preserves_the_incumbent_fresh_slot_contract() {
    let (mut legacy,id)=active_authority();
    let mut p=projection(id.as_str());
    p.schedule=Some(ScheduleSpecV1{preset:SchedulePresetV1::Hourly,hour:0,minute:0,weekday:None});
    legacy.upsert_authority(p,UpsertModeV1::Disabled,3).unwrap();
    legacy.activate_authority(&id,"f".repeat(64),&[],4).unwrap();
    let mut contextual=AutomationDeliveryAuthority::new(legacy.state().clone());
    let AuthorityDecisionV1::Leased(old)=legacy.claim_due(&id,&"f".repeat(64),"owner",5*HOUR).unwrap() else {panic!("legacy due")};
    let AuthorityDecisionV1::Leased(new)=contextual.claim_due_with_catch_up_context(&id,&"f".repeat(64),"owner",5*HOUR).unwrap() else {panic!("contextual due")};
    assert_eq!(old.kind,DeliveryKindV1::Scheduled);
    assert_eq!(new.kind,DeliveryKindV1::CatchUp);
    assert_eq!(old.identity,new.identity,"only the recovery classification differs");
}

#[test]
fn n10_i3_pending_custody_preserves_fences_and_consumes_covered_schedule_slots() {
    let (mut authority,id)=active_authority();
    let due=10*HOUR;
    let AuthorityDecisionV1::Leased(first)=authority.claim_due(&id,&"f".repeat(64),"native-owner",due).unwrap() else {panic!("due lease")};
    let after=due+3*24*HOUR+1_000;
    assert!(authority.heartbeat(&id,&first.claim_id,&first.lease_owner_id,after).is_err(),"ordinary expiry policy remains unchanged");
    let before=authority.state().clone();
    assert!(authority.renew_unadmitted_claim(&id,&first.claim_id,&first.lease_owner_id,"",after).is_err());
    assert_eq!(authority.state(),&before);
    assert!(authority.renew_unadmitted_claim(&id,"stale-claim",&first.lease_owner_id,"native-absence",after).is_err());
    assert_eq!(authority.state(),&before);
    let renewed=authority.renew_unadmitted_claim(&id,&first.claim_id,&first.lease_owner_id,"native-absence",after).unwrap();
    assert_eq!(renewed.delivery_id,first.delivery_id);
    assert_eq!(renewed.run_id,first.run_id);
    assert_eq!(renewed.identity,first.identity);
    assert!(renewed.lease_expires_at_ms>after);
    assert_eq!(authority.state().authorities[id.as_str()].scheduled_through_ms,Some(due+3*24*HOUR));
    authority.complete(&id,&first.claim_id,&first.lease_owner_id,CompletionOutcomeV1::Success,after+1).unwrap();
    assert_eq!(authority.claim_due(&id,&"f".repeat(64),"native-owner",after+2).unwrap(),AuthorityDecisionV1::NoDue);
    assert!(authority.renew_unadmitted_claim(&id,&first.claim_id,&first.lease_owner_id,"native-absence",after+3).is_err(),"a terminal claim never reopens");
}

fn projection(id: &str) -> AuthorityProjectionV1 {
    AuthorityProjectionV1 {
        authority_id: AuthorityIdV1::parse(id).expect("authority id"),
        automation_id: "atm_daily".into(),
        workspace_root_digest: "a".repeat(64),
        revision: 1,
        fingerprint: "f".repeat(64),
        created_at_ms: 0,
        enabled: true,
        time_zone: "UTC".into(),
        schedule: Some(ScheduleSpecV1 {
            preset: SchedulePresetV1::Daily,
            hour: 10,
            minute: 0,
            weekday: None,
        }),
        misfire_policy: MisfirePolicyV1::RunOnce,
        retry_policy: RetryPolicyV1 {
            strategy: RetryStrategyV1::Fixed,
            max_attempts: 3,
            base_delay_ms: 1_000,
            max_delay_ms: 1_000,
            retry_canceled: false,
        },
        cooldown_until_ms: None,
        definition_fingerprint: "d".repeat(64),
    }
}

fn active_authority() -> (AutomationDeliveryAuthority, AuthorityIdV1) {
    let id =
        AuthorityIdV1::parse(&format!("adv1:{}:atm_daily", "a".repeat(64))).expect("authority id");
    let mut authority = AutomationDeliveryAuthority::new(AuthorityStateV1::new("epoch-a"));
    authority
        .upsert_authority(projection(id.as_str()), UpsertModeV1::Disabled, 1)
        .expect("upsert");
    authority
        .activate_authority(&id, "f".repeat(64), &[], 2)
        .expect("activate");
    (authority, id)
}

#[test]
fn schedule_high_water_and_lease_land_before_a_duplicate_can_claim() {
    let (mut authority, id) = active_authority();
    let due = 10 * HOUR;
    let first = authority
        .claim_due(&id, &"f".repeat(64), "owner-a", due + 1_000)
        .expect("first claim");
    let AuthorityDecisionV1::Leased(first) = first else {
        panic!("due slot should lease")
    };
    assert_eq!(first.identity.scheduled_for_ms(), Some(due));
    assert_eq!(first.kind, DeliveryKindV1::Scheduled);
    assert_eq!(first.lease_expires_at_ms, due + 61_000);
    assert_eq!(
        authority
            .state()
            .authorities
            .get(id.as_str())
            .and_then(|record| record.scheduled_through_ms),
        Some(due),
    );

    let duplicate = authority
        .claim_due(&id, &"f".repeat(64), "owner-b", due + 2_000)
        .expect("duplicate decision");
    assert!(matches!(duplicate, AuthorityDecisionV1::NoDue));
}

#[test]
fn identical_upsert_preserves_activation_and_schedule_high_water_while_change_requires_cutover() {
    let (mut authority, id) = active_authority();
    let due = 10 * HOUR;
    let lease = authority
        .claim_due(&id, &"f".repeat(64), "owner-a", due + 1_000)
        .expect("scheduled claim");
    let AuthorityDecisionV1::Leased(lease) = lease else {
        panic!("due slot should lease")
    };
    authority
        .complete(
            &id,
            &lease.claim_id,
            "owner-a",
            CompletionOutcomeV1::Success,
            due + 2_000,
        )
        .expect("terminal success");

    authority
        .upsert_authority(projection(id.as_str()), UpsertModeV1::Disabled, due + 3_000)
        .expect("identical upsert");
    let identical = &authority.state().authorities[id.as_str()];
    assert!(
        identical.active,
        "an identical projection must stay activated"
    );
    assert_eq!(identical.scheduled_through_ms, Some(due));

    let mut changed = projection(id.as_str());
    changed.revision = 2;
    changed.fingerprint = "b".repeat(64);
    authority
        .upsert_authority(changed, UpsertModeV1::Disabled, due + 4_000)
        .expect("changed upsert");
    let changed = &authority.state().authorities[id.as_str()];
    assert!(
        !changed.active,
        "a changed projection must require activation"
    );
    assert_eq!(changed.scheduled_through_ms, Some(due));
}

#[test]
fn claimed_projection_is_a_full_recoverable_lease_and_other_events_have_no_lease() {
    let (mut authority, id) = active_authority();
    let lease = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 1_000)
        .expect("manual claim");
    let claimed = serde_json::to_value(&authority.state().projections[0]).unwrap();
    assert_eq!(claimed["lease"], serde_json::to_value(&lease).unwrap());
    assert_eq!(claimed["lease"]["definitionFingerprint"], "d".repeat(64));

    authority
        .complete(
            &id,
            &lease.claim_id,
            "owner-a",
            CompletionOutcomeV1::Success,
            2_000,
        )
        .expect("terminal success");
    let terminal = serde_json::to_value(&authority.state().projections[1]).unwrap();
    assert!(terminal["lease"].is_null());
}

#[test]
fn skip_advances_the_same_high_water_without_creating_a_second_lease() {
    let (mut authority, id) = active_authority();
    let due = 10 * HOUR;
    let manual = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, due - 1_000)
        .expect("manual lease");
    let skipped = authority
        .claim_due(&id, &"f".repeat(64), "owner-b", due + 1_000)
        .expect("schedule classification");
    let AuthorityDecisionV1::Skipped(skipped) = skipped else {
        panic!("due schedule should be skipped while another delivery is active")
    };
    assert_eq!(skipped.scheduled_for_ms, due);
    assert_eq!(skipped.skip_reason.as_str(), "previous_run_running");
    assert_eq!(
        authority.state().active.as_ref().unwrap().claim_id,
        manual.claim_id
    );
    assert_eq!(
        authority.state().authorities[id.as_str()].scheduled_through_ms,
        Some(due),
    );
}

#[test]
fn worker_mutations_require_authority_claim_and_owner_and_heartbeat_never_shortens() {
    let (mut authority, id) = active_authority();
    let lease = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 1_000)
        .expect("manual lease");
    let original_expiry = lease.lease_expires_at_ms;
    assert!(authority
        .heartbeat(&id, &lease.claim_id, "owner-b", 2_000)
        .is_err());
    let extended = authority
        .heartbeat(&id, &lease.claim_id, "owner-a", 3_000)
        .expect("matching heartbeat");
    assert_eq!(extended.lease_expires_at_ms, 63_000);
    assert!(extended.lease_expires_at_ms >= original_expiry);
    assert!(authority
        .complete(
            &id,
            &lease.claim_id,
            "owner-b",
            CompletionOutcomeV1::Success,
            4_000,
        )
        .is_err());
}

#[test]
fn recovered_result_uses_original_deadlines_but_never_turns_back_the_clock() {
    let (mut authority, id) = active_authority();
    let first = authority
        .claim_manual(&id, &"f".repeat(64), "owner", None, 1_000)
        .unwrap();
    let finished = 2_000;
    let wake = finished + codevalanche_automation_delivery::RETRY_SOURCE_TTL_MS;
    let mut settle = |at| {
        authority.complete_observed_receipt(
            &first, "proof", CompletionOutcomeV1::Failed, false, Some(at), wake,
        )
    };
    assert!(settle(999).is_err());
    assert!(settle(wake + 1).is_err());
    assert_eq!(settle(finished).unwrap().retry_scheduled_for_ms, Some(3_000));
    assert!(settle(finished).is_err());
    let state = authority.state();
    assert_eq!(state.clock_high_water_ms, wake);
    let pending = &state.authorities[id.as_str()].retry_sources;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].expires_at_ms, wake);
    assert_eq!(state.projections.last().unwrap().occurred_at_ms, wake);
}

#[test]
fn explicit_failure_creates_one_retry_source_and_claim_consumes_it_with_the_child_lease() {
    let (mut authority, id) = active_authority();
    let first = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 1_000)
        .expect("first lease");
    let completed = authority
        .complete(
            &id,
            &first.claim_id,
            "owner-a",
            CompletionOutcomeV1::Failed,
            2_000,
        )
        .expect("terminal failure");
    assert_eq!(completed.lease, first);
    assert_eq!(completed.retry_scheduled_for_ms, Some(3_000));
    assert_eq!(
        authority.state().authorities[id.as_str()]
            .retry_sources
            .len(),
        1
    );

    let retry = authority
        .claim_due(&id, &"f".repeat(64), "owner-b", 3_001)
        .expect("retry claim");
    let AuthorityDecisionV1::Leased(retry) = retry else {
        panic!("retry should lease")
    };
    assert_eq!(retry.kind, DeliveryKindV1::Retry);
    assert_eq!(
        authority.state().authorities[id.as_str()]
            .retry_sources
            .len(),
        0
    );
    assert_eq!(retry.identity.attempt(), 2);
}

#[test]
fn expiry_is_one_interrupted_terminal_and_never_replays_the_claim() {
    let (mut authority, id) = active_authority();
    let lease = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 1_000)
        .expect("lease");
    let at_deadline = authority.reconcile_expired(lease.lease_expires_at_ms).unwrap();
    assert_eq!(at_deadline.expired, 0);
    assert_eq!(authority.state().active.as_ref(), Some(&lease));
    let reconciled = authority.reconcile_expired(61_001).expect("reconcile");
    assert_eq!(reconciled.expired, 1);
    assert!(authority.state().active.is_none());
    assert!(authority
        .complete(
            &id,
            &lease.claim_id,
            "owner-a",
            CompletionOutcomeV1::Success,
            61_002,
        )
        .is_err());
    assert_eq!(authority.reconcile_expired(61_003).unwrap().expired, 0);
}

#[test]
fn backward_clock_is_a_refusal_not_an_extension_or_replay() {
    let (mut authority, id) = active_authority();
    authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 10_000)
        .expect("lease");
    let before = authority.state().clone();
    let error = authority
        .reconcile_expired(9_999)
        .expect_err("clock must not regress");
    assert_eq!(error.code(), "clock_regressed");
    assert_eq!(error.resume_at_ms(), Some(10_000), "the refusal says when work resumes");
    assert_eq!(authority.state(), &before);
}

#[test]
fn a_small_clock_step_back_lets_the_live_lease_heartbeat_and_complete_at_the_mark() {
    // Windows time sync steps the clock back by seconds (47 steps in nine weeks
    // on the reference system, all <= 8.8 s). The running delivery must still land.
    let (mut authority, id) = active_authority();
    let lease = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 10_000)
        .expect("lease");
    let beat = authority
        .heartbeat(&id, &lease.claim_id, "owner-a", 7_000)
        .expect("a 3 s step back is absorbed");
    assert_eq!(beat.heartbeat_at_ms, 10_000, "time stands still at the mark");
    assert_eq!(beat.lease_expires_at_ms, lease.lease_expires_at_ms, "never extended by the step");
    assert_eq!(authority.state().clock_high_water_ms, 10_000);
    authority
        .complete(&id, &lease.claim_id, "owner-a", CompletionOutcomeV1::Success, 10_000 - 60_000)
        .expect("a step back of exactly one lease is absorbed");
    assert!(authority.state().active.is_none());
    assert_eq!(authority.state().clock_high_water_ms, 10_000, "the mark never moves back");
}

#[test]
fn a_clock_step_back_beyond_one_lease_still_refuses_the_live_lease() {
    let (mut authority, id) = active_authority();
    let lease = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 100_000)
        .expect("lease");
    let before = authority.state().clone();
    for error in [
        authority.heartbeat(&id, &lease.claim_id, "owner-a", 100_000 - 60_001).expect_err("heartbeat"),
        authority
            .complete(&id, &lease.claim_id, "owner-a", CompletionOutcomeV1::Success, 100_000 - 60_001)
            .expect_err("complete"),
        authority.cancel(&id, &lease.claim_id, "owner-a", 100_000 - 86_400_000).expect_err("cancel"),
    ] {
        assert_eq!(error.code(), "clock_regressed");
    }
    assert_eq!(authority.state(), &before);
}

#[test]
fn active_lease_reserves_the_last_projection_slot_for_its_terminal_event() {
    let (authority, id) = active_authority();
    let due = 10 * HOUR;
    let mut state = authority.into_state();
    while state.projections.len() < MAX_PROJECTIONS - 2 {
        state.projection_generation += 1;
        state.projections.push(AuthorityProjectionEventV1 {
            projection_id: format!(
                "aproj1_{}_{}",
                state.state_epoch, state.projection_generation
            ),
            kind: "occurrence_skipped".into(),
            authority_id: id.clone(),
            delivery_id: None,
            run_id: None,
            scheduled_for_ms: Some(due - 3_000),
            skip_reason: Some("cooldown".into()),
            outcome: None,
            interrupted_by_restart: false,
            completion_source: None,
            occurred_at_ms: due - 2_000,
            lease: None,
        });
    }
    let mut authority = AutomationDeliveryAuthority::new(state);
    assert_eq!(authority.state().projections.len(), 254);
    let lease = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, due - 1_000)
        .expect("claim #255 reserves the terminal slot");
    assert_eq!(authority.state().projections.len(), 255);
    let before = authority.state().clone();

    let error = authority
        .claim_due(&id, &"f".repeat(64), "owner-b", due + 1_000)
        .expect_err("a skipped occurrence must not consume the reserved terminal slot");
    assert_eq!(error.code(), "projection_capacity_exhausted");
    assert_eq!(authority.state(), &before);

    authority
        .complete(
            &id,
            &lease.claim_id,
            "owner-a",
            CompletionOutcomeV1::Success,
            due + 2_000,
        )
        .expect("the owning terminal consumes its reserved slot");
    assert_eq!(authority.state().projections.len(), MAX_PROJECTIONS);
    assert!(authority.state().active.is_none());
}

#[test]
fn retries_keep_the_original_policy_and_root_occurrence_across_upserts_and_attempts() {
    let (mut authority, id) = active_authority();
    let first = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 1_000)
        .expect("first lease");
    let root_occurrence_id = first.identity.occurrence_id();

    let mut replacement = projection(id.as_str());
    replacement.revision = 2;
    replacement.definition_fingerprint = "e".repeat(64);
    replacement.retry_policy = RetryPolicyV1 {
        strategy: RetryStrategyV1::None,
        max_attempts: 1,
        base_delay_ms: 1_000,
        max_delay_ms: 1_000,
        retry_canceled: false,
    };
    authority
        .upsert_authority(replacement, UpsertModeV1::Disabled, 1_500)
        .expect("replacement upsert");
    authority
        .activate_authority(&id, "f".repeat(64), &[], 1_600)
        .expect("replacement activation");
    authority
        .complete(
            &id,
            &first.claim_id,
            "owner-a",
            CompletionOutcomeV1::Failed,
            2_000,
        )
        .expect("first terminal failure");

    let first_source = &authority.state().authorities[id.as_str()].retry_sources[0];
    assert_eq!(first_source.root_occurrence_id, root_occurrence_id);
    assert_eq!(first_source.next_attempt, 2);
    assert_eq!(first_source.retry_policy.strategy, RetryStrategyV1::Fixed);
    assert_eq!(first_source.retry_policy.max_attempts, 3);
    let first_source_json = serde_json::to_value(first_source).unwrap();
    assert_eq!(first_source_json["sourceRunId"], first.run_id);
    assert_eq!(first_source_json["definitionFingerprint"], "d".repeat(64));

    let retry = authority
        .claim_due(&id, &"f".repeat(64), "owner-b", 3_001)
        .expect("retry claim");
    let AuthorityDecisionV1::Leased(retry) = retry else {
        panic!("retry should lease")
    };
    let DeliveryIdentityV1::Retry {
        root_occurrence_id: retry_root,
        attempt,
        ..
    } = &retry.identity
    else {
        panic!("retry identity")
    };
    assert_eq!(retry_root, &root_occurrence_id);
    assert_eq!(*attempt, 2);
    let retry_json = serde_json::to_value(&retry).unwrap();
    assert_eq!(retry_json["definitionFingerprint"], "d".repeat(64));
    assert_eq!(retry_json["identity"]["sourceRunId"], first.run_id);
    authority
        .complete(
            &id,
            &retry.claim_id,
            "owner-b",
            CompletionOutcomeV1::Failed,
            4_000,
        )
        .expect("retry terminal failure");

    let second_source = &authority.state().authorities[id.as_str()].retry_sources[0];
    assert_eq!(second_source.root_occurrence_id, root_occurrence_id);
    assert_eq!(second_source.next_attempt, 3);
    assert_eq!(second_source.retry_policy.strategy, RetryStrategyV1::Fixed);
    assert_eq!(second_source.retry_policy.max_attempts, 3);
    let second_source_json = serde_json::to_value(second_source).unwrap();
    assert_eq!(second_source_json["sourceDeliveryId"], first.delivery_id);
    assert_eq!(second_source_json["sourceRunId"], first.run_id);
    assert_eq!(second_source_json["definitionFingerprint"], "d".repeat(64));
}

/// The cooldown a failure streak produces is the ONLY thing that pauses a
/// schedule at this authority, and it is supplied by the caller rather than
/// derived here. So it has to behave the same way twice: hold the slot back
/// while it is in force, and hand the very next due slot over once it is not.
///
/// Both halves are asserted with a controlled clock, because the difference
/// between "paused" and "resumed" is a comparison against `now_ms` and a test
/// that could only observe one side of it would prove nothing.
#[test]
fn a_live_cooldown_skips_the_due_slot_and_an_expired_one_hands_over_the_next() {
    let id =
        AuthorityIdV1::parse(&format!("adv1:{}:atm_daily", "a".repeat(64))).expect("authority id");
    let mut paused = projection(id.as_str());
    // Daily 10:00 UTC, paused until 11:00 on the day of the first slot.
    paused.cooldown_until_ms = Some(11 * HOUR);
    let mut authority = AutomationDeliveryAuthority::new(AuthorityStateV1::new("epoch-a"));
    authority
        .upsert_authority(paused, UpsertModeV1::Disabled, 1)
        .expect("upsert");
    authority
        .activate_authority(&id, "f".repeat(64), &[], 2)
        .expect("activate");

    let decision = authority
        .claim_due(&id, &"f".repeat(64), "owner-a", 10 * HOUR + 1_000)
        .expect("cooldown decision");
    let AuthorityDecisionV1::Skipped(skipped) = decision else {
        panic!("a live cooldown must skip the due slot, not lease it")
    };
    assert_eq!(skipped.scheduled_for_ms, 10 * HOUR);
    assert_eq!(skipped.skip_reason, "cooldown");
    assert!(
        authority.state().active.is_none(),
        "a paused slot must not consume the single delivery slot"
    );

    // The pause never rewrites the schedule: the slot it declined is consumed
    // honestly, so the automation resumes at its NEXT slot rather than firing
    // yesterday's the moment the cooldown lifts.
    let stale = authority
        .claim_due(&id, &"f".repeat(64), "owner-a", 12 * HOUR)
        .expect("post-cooldown decision for the consumed slot");
    assert!(
        matches!(stale, AuthorityDecisionV1::NoDue),
        "an expired cooldown must not replay the slot it already skipped"
    );

    // The caller recomputes the deadline from durable history; once the streak
    // has aged out it projects an instant in the past.
    let mut resumed = projection(id.as_str());
    resumed.revision = 2;
    resumed.fingerprint = "b".repeat(64);
    resumed.cooldown_until_ms = Some(11 * HOUR);
    authority
        .upsert_authority(resumed, UpsertModeV1::Disabled, 30 * HOUR)
        .expect("upsert the recomputed projection");
    authority
        .activate_authority(&id, "b".repeat(64), &[], 30 * HOUR)
        .expect("reactivate");

    let next = authority
        .claim_due(&id, &"b".repeat(64), "owner-a", 34 * HOUR + 1_000)
        .expect("next day's slot");
    let AuthorityDecisionV1::Leased(lease) = next else {
        panic!("an expired cooldown must hand over the next due slot")
    };
    assert_eq!(lease.identity.scheduled_for_ms(), Some(34 * HOUR));
    assert_eq!(lease.kind, DeliveryKindV1::Scheduled);
}

/// One lease covers the whole install, so two automations in two different
/// projects whose slots land at the same instant collide by construction: the
/// second one is told a previous run is still running. A collision is a reason
/// to WAIT, not a reason to lose the occurrence: the slot has to survive the
/// running delivery and fire exactly once after it finishes.
///
/// The cooldown and misfire skips are different: those decline the slot on
/// purpose, so they keep consuming it. Only the collision is deferred, and the
/// deferral is recorded once rather than re-announced on every tick, because
/// the projection outbox is bounded and ticks are frequent.
#[test]
fn a_collision_defers_the_occurrence_and_fires_it_once_after_the_running_delivery_ends() {
    let running_id =
        AuthorityIdV1::parse(&format!("adv1:{}:atm_daily", "a".repeat(64))).expect("authority id");
    let colliding_id =
        AuthorityIdV1::parse(&format!("adv1:{}:atm_daily", "b".repeat(64))).expect("authority id");
    let mut authority = AutomationDeliveryAuthority::new(AuthorityStateV1::new("epoch-a"));
    for (index, id) in [&running_id, &colliding_id].into_iter().enumerate() {
        let mut projected = projection(id.as_str());
        projected.workspace_root_digest = id
            .as_str()
            .split(':')
            .nth(1)
            .expect("digest segment")
            .to_owned();
        let admitted_at = 1 + 2 * index as i64;
        authority
            .upsert_authority(projected, UpsertModeV1::Disabled, admitted_at)
            .unwrap_or_else(|error| panic!("upsert {index}: {error}"));
        authority
            .activate_authority(id, "f".repeat(64), &[], admitted_at + 1)
            .unwrap_or_else(|error| panic!("activate {index}: {error}"));
    }

    let due = 10 * HOUR;
    let running = authority
        .claim_due(&running_id, &"f".repeat(64), "owner-a", due + 1_000)
        .expect("first project's slot");
    let AuthorityDecisionV1::Leased(running) = running else {
        panic!("the first due slot should lease")
    };
    assert_eq!(running.identity.scheduled_for_ms(), Some(due));

    let collision = authority
        .claim_due(&colliding_id, &"f".repeat(64), "owner-b", due + 2_000)
        .expect("second project's slot");
    let AuthorityDecisionV1::Skipped(collision) = collision else {
        panic!("a slot that collides with a running delivery cannot lease")
    };
    assert_eq!(collision.scheduled_for_ms, due);
    assert_eq!(collision.skip_reason.as_str(), "previous_run_running");
    assert_eq!(
        authority.state().projections.len(),
        2,
        "the claim and one held-back receipt",
    );

    // A second tick while the same delivery is still running says the same
    // thing without writing a second receipt into the bounded outbox.
    let again = authority
        .claim_due(&colliding_id, &"f".repeat(64), "owner-b", due + 3_000)
        .expect("second tick during the same running delivery");
    let AuthorityDecisionV1::Skipped(again) = again else {
        panic!("the held-back slot is still held back")
    };
    assert_eq!(again.scheduled_for_ms, due);
    assert_eq!(again.skip_reason.as_str(), "previous_run_running");
    assert_eq!(
        authority.state().projections.len(),
        2,
        "a still-held occurrence must not re-announce itself every tick",
    );

    authority
        .complete(
            &running_id,
            &running.claim_id,
            "owner-a",
            CompletionOutcomeV1::Success,
            due + 4_000,
        )
        .expect("the running delivery finishes");

    let deferred = authority
        .claim_due(&colliding_id, &"f".repeat(64), "owner-b", due + 5_000)
        .expect("the held-back slot once the lease is free");
    let AuthorityDecisionV1::Leased(deferred) = deferred else {
        panic!("a slot held back by a collision must fire once the collision clears")
    };
    assert_eq!(
        deferred.identity.scheduled_for_ms(),
        Some(due),
        "the delivery is stamped with the instant it was scheduled for",
    );
    assert_eq!(deferred.kind, DeliveryKindV1::Scheduled);

    authority
        .complete(
            &colliding_id,
            &deferred.claim_id,
            "owner-b",
            CompletionOutcomeV1::Success,
            due + 6_000,
        )
        .expect("the deferred delivery finishes");

    // Fired once, and only once: neither project replays the slot afterwards.
    assert!(matches!(
        authority
            .claim_due(&colliding_id, &"f".repeat(64), "owner-b", due + 7_000)
            .expect("post-fire decision"),
        AuthorityDecisionV1::NoDue,
    ));
    assert!(matches!(
        authority
            .claim_due(&running_id, &"f".repeat(64), "owner-a", due + 8_000)
            .expect("post-fire decision"),
        AuthorityDecisionV1::NoDue,
    ));
}

#[test]
fn retiring_an_authority_removes_it_with_its_events_and_waits_for_a_leased_delivery() {
    let (mut authority, id) = active_authority();
    let neighbour_id =
        AuthorityIdV1::parse(&format!("adv1:{}:atm_neighbour", "a".repeat(64))).expect("id");
    let mut neighbour = projection(neighbour_id.as_str());
    neighbour.automation_id = "atm_neighbour".into();
    authority
        .upsert_authority(neighbour, UpsertModeV1::Disabled, 3)
        .expect("neighbour upsert");
    authority
        .activate_authority(&neighbour_id, "f".repeat(64), &[], 4)
        .expect("neighbour activate");

    let lease = authority
        .claim_manual(&id, &"f".repeat(64), "owner-a", None, 1_000)
        .expect("lease");
    let leased = authority
        .retire_authority(&id, &"f".repeat(64), 1_100)
        .expect_err("a leased delivery keeps its authority");
    assert_eq!(leased.code(), "active_lease_exists");
    assert!(authority.state().authorities.contains_key(id.as_str()));
    authority
        .complete(&id, &lease.claim_id, "owner-a", CompletionOutcomeV1::Failed, 2_000)
        .expect("terminal failure");
    assert_eq!(authority.state().authorities[id.as_str()].retry_sources.len(), 1);
    let neighbour_lease = authority
        .claim_manual(&neighbour_id, &"f".repeat(64), "owner-b", None, 2_100)
        .expect("neighbour lease");

    let mismatch = authority
        .retire_authority(&id, &"b".repeat(64), 2_200)
        .expect_err("a stale fingerprint is refused");
    assert_eq!(mismatch.code(), "projection_fingerprint_mismatch");

    let own_events = authority
        .state()
        .projections
        .iter()
        .filter(|event| event.authority_id == id)
        .count();
    assert_eq!(own_events, 2, "claimed and terminal events are pending");
    let dropped = authority
        .retire_authority(&id, &"f".repeat(64), 2_300)
        .expect("retire");
    assert_eq!(dropped, own_events);
    assert!(!authority.state().authorities.contains_key(id.as_str()));
    assert!(authority
        .state()
        .projections
        .iter()
        .all(|event| event.authority_id == neighbour_id));
    assert_eq!(authority.state().projections.len(), 1, "the neighbour's claim stays");
    assert_eq!(
        authority.state().active.as_ref().map(|active| &active.claim_id),
        Some(&neighbour_lease.claim_id),
        "another authority's delivery is untouched"
    );
    assert_eq!(authority.state().clock_high_water_ms, 2_300);

    let again = authority
        .retire_authority(&id, &"f".repeat(64), 2_400)
        .expect_err("a retired authority is gone");
    assert_eq!(again.code(), "authority_not_found");
}

#[test]
fn automatic_retry_respects_active_cooldown_without_losing_identity_or_manual_override() {
    let id = AuthorityIdV1::parse(&format!("adv1:{}:atm_daily", "a".repeat(64))).unwrap();
    let mut paused = projection(id.as_str());
    paused.cooldown_until_ms = Some(8_000);
    let mut authority = AutomationDeliveryAuthority::new(AuthorityStateV1::new("cooldown-retry"));
    authority
        .upsert_authority(paused, UpsertModeV1::Disabled, 1)
        .unwrap();
    authority
        .activate_authority(&id, "f".repeat(64), &[], 2)
        .unwrap();

    // Explicit Run now is deliberately allowed during cooldown. Its automatic
    // descendants do not inherit that manual exception.
    let root = authority
        .claim_manual(&id, &"f".repeat(64), "owner-root", None, 1_000)
        .unwrap();
    let failed = authority
        .complete(
            &id,
            &root.claim_id,
            "owner-root",
            CompletionOutcomeV1::Failed,
            2_000,
        )
        .unwrap();
    assert_eq!(failed.retry_scheduled_for_ms, Some(3_000));
    let preserved = authority.state().authorities[id.as_str()]
        .retry_sources
        .clone();
    let held = authority
        .claim_due(&id, &"f".repeat(64), "owner-retry", 3_001)
        .unwrap();
    assert!(
        matches!(held, AuthorityDecisionV1::NoDue),
        "automatic retry must wait for the automation cooldown"
    );
    assert!(authority.state().active.is_none());
    assert_eq!(
        authority.state().authorities[id.as_str()].retry_sources,
        preserved,
        "temporary ineligibility must preserve the same pending source"
    );

    let AuthorityDecisionV1::Leased(second) = authority
        .claim_due(&id, &"f".repeat(64), "owner-retry", 8_000)
        .unwrap()
    else {
        panic!("same retry must become eligible at cooldown end")
    };
    assert_eq!(second.kind, DeliveryKindV1::Retry);
    assert_eq!(second.identity.attempt(), 2);
    assert_eq!(second.definition_fingerprint, root.definition_fingerprint);
    assert_eq!(second.root_occurrence_id, root.root_occurrence_id);
    authority
        .complete(
            &id,
            &second.claim_id,
            "owner-retry",
            CompletionOutcomeV1::Failed,
            9_000,
        )
        .unwrap();
    let AuthorityDecisionV1::Leased(third) = authority
        .claim_due(&id, &"f".repeat(64), "owner-last", 10_001)
        .unwrap()
    else {
        panic!("last bounded attempt")
    };
    assert_eq!(third.identity.attempt(), 3);
    authority
        .complete(
            &id,
            &third.claim_id,
            "owner-last",
            CompletionOutcomeV1::Failed,
            11_000,
        )
        .unwrap();
    assert!(authority.state().authorities[id.as_str()]
        .retry_sources
        .is_empty());
    assert!(matches!(
        authority
            .claim_due(&id, &"f".repeat(64), "owner-extra", 12_001)
            .unwrap(),
        AuthorityDecisionV1::NoDue
    ));
}

#[test]
fn week_offline_drains_more_expired_retries_than_the_outbox_can_hold() {
    use codevalanche_automation_delivery::RETRY_SOURCE_TTL_MS;
    let (mut a, id) = active_authority();
    // 9 x 32 distinct failed deliveries, all inactive for over a week.
    for index in 0..9 {
        let name = format!("atm_queued_{index}");
        let mut p = projection(&format!("adv1:{}:{name}", "a".repeat(64)));
        p.automation_id = name;
        let key = p.authority_id.clone();
        a.upsert_authority(p, UpsertModeV1::Disabled, 3).unwrap();
        a.activate_authority(&key, "f".repeat(64), &[], 3).unwrap();
        for _ in 0..32 {
            let lease = a.claim_manual(&key, &"f".repeat(64), "owner", None, 3).unwrap();
            a.complete(&key, &lease.claim_id, "owner", CompletionOutcomeV1::Failed, 3).unwrap();
            while let Some(event) = a.state().projections.first().cloned() {
                a.acknowledge_projection(&event.projection_id, 3).unwrap();
            }
        }
    }
    let now = RETRY_SOURCE_TTL_MS + 4;
    let mut ids = std::collections::BTreeSet::new();
    for count in [MAX_PROJECTIONS, 288 - MAX_PROJECTIONS] {
        let receipt = a.reconcile_observed(None, now).unwrap();
        assert_eq!(receipt.retry_expired, count);
        assert_eq!(a.state().projections.len(), count);
        a = AutomationDeliveryAuthority::new(a.into_state());
        while let Some(event) = a.state().projections.first().cloned() {
            assert_eq!(event.kind, "retry_expired");
            assert!(ids.insert(event.delivery_id.unwrap()));
            a.acknowledge_projection(&event.projection_id, now).unwrap();
        }
    }
    assert_eq!(ids.len(), 288);
    assert_eq!(a.reconcile_observed(None, now).unwrap().retry_expired, 0);
    a.claim_manual(&id, &"f".repeat(64), "owner", None, now).unwrap();
}

#[test]
fn checking_unexpired_retries_keeps_the_queue_allocation() -> Result<(), Box<dyn std::error::Error>> {
    let (mut a, id) = active_authority();
    let lease = a.claim_manual(&id, &"f".repeat(64), "owner", None, 10)?;
    a.complete(&id, &lease.claim_id, "owner", CompletionOutcomeV1::Failed, 10)?;
    let before = a.state().clone();
    let retries = &a.state().authorities[id.as_str()].retry_sources;
    assert_eq!(retries.len(), 1);
    let queue = retries.as_ptr();
    assert_eq!(a.reconcile_observed(None, 10)?.retry_expired, 0);
    assert_eq!(a.state(), &before);
    assert!(std::ptr::eq(queue, a.state().authorities[id.as_str()].retry_sources.as_ptr()));
    Ok(())
}

#[test]
fn retry_expiry_uses_only_unreserved_slots_and_resumes_after_ack() -> Result<(), Box<dyn std::error::Error>> {
    use codevalanche_automation_delivery::RETRY_SOURCE_TTL_MS;
    let (mut a, id) = active_authority();
    let fingerprint = "f".repeat(64);
    let mut runs = Vec::new();
    for at in 10..=12 {
        let lease = a.claim_manual(&id, &fingerprint, "owner", None, at)?;
        a.complete(&id, &lease.claim_id, "owner", CompletionOutcomeV1::Failed, at)?;
        runs.push(lease.run_id);
    }
    let now = RETRY_SOURCE_TTL_MS + 12;
    let active = a.claim_manual(&id, &fingerprint, "owner", None, now - 3)?;
    let count = MAX_PROJECTIONS - 2 - a.state().projections.len();
    let legacy: Vec<_> = (0..count).map(|i| format!("legacy-{i}")).collect();
    a.set_legacy_running_run_ids(&id, legacy.clone())?;
    a.activate_authority(&id, fingerprint, &legacy, now - 3)?;

    assert_eq!(a.reconcile_observed(None, now - 2)?.retry_expired, 0);
    for expected in runs.iter().take(2) {
        assert_eq!(a.reconcile_observed(None, now)?.retry_expired, 1);
        assert_eq!(a.state().projections.len(), MAX_PROJECTIONS - 1);
        let event = a.state().projections.last().ok_or("missing expiry")?;
        assert_eq!(event.kind, "retry_expired");
        assert_eq!(event.run_id.as_ref(), Some(expected));
        let ack = event.projection_id.clone();
        let before = a.state().clone();
        assert_eq!(a.reconcile_observed(None, now)?.retry_expired, 0);
        assert_eq!(a.state(), &before);
        a.acknowledge_projection(&ack, now)?;
    }
    assert_eq!(a.reconcile_observed(None, now)?.retry_expired, 0);
    assert_eq!(a.state().authorities[id.as_str()].retry_sources.len(), 1);
    assert_eq!(a.reconcile_observed(None, now + 1)?.retry_expired, 1);
    assert_eq!(a.state().projections.last().and_then(|e| e.run_id.as_ref()), runs.last());
    assert_eq!(a.state().active.as_ref(), Some(&active));
    a.complete(&id, &active.claim_id, "owner", CompletionOutcomeV1::Success, now + 1)?;
    assert_eq!(a.state().projections.len(), MAX_PROJECTIONS);
    assert_eq!(a.state().projections.last().and_then(|e| e.run_id.as_ref()), Some(&active.run_id));
    Ok(())
}

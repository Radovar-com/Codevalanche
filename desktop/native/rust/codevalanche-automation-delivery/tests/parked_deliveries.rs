//! A delivery that waits outside the machine: what it leaves to the others and what it keeps.
use codevalanche_automation_delivery::{
    AuthorityDecisionV1, AuthorityIdV1, AuthorityProjectionV1, AuthorityStateV1, AuthorityStore,
    AutomationDeliveryAuthority, CompletionOutcomeV1, DeliveryLeaseV1, MisfirePolicyV1,
    RetryPolicyV1, RetryStrategyV1, SchedulePresetV1, ScheduleSpecV1, UpsertModeV1,
};

const NOW: i64 = 1_800_000_000_000;
const HOUR: i64 = 3_600_000;

fn definition(name: &str) -> AuthorityProjectionV1 {
    AuthorityProjectionV1 {
        authority_id: AuthorityIdV1::parse(&format!("adv1:{}:atm_{name}", "a".repeat(64))).unwrap(),
        automation_id: format!("atm_{name}"),
        workspace_root_digest: "a".repeat(64),
        revision: 1,
        fingerprint: "f".repeat(64),
        created_at_ms: NOW,
        enabled: true,
        time_zone: "UTC".into(),
        schedule: Some(ScheduleSpecV1 { preset: SchedulePresetV1::Hourly, hour: 0, minute: 0, weekday: None }),
        misfire_policy: MisfirePolicyV1::RunOnce,
        retry_policy: RetryPolicyV1 { strategy: RetryStrategyV1::None, max_attempts: 1, base_delay_ms: 1000, max_delay_ms: 4000, retry_canceled: false },
        cooldown_until_ms: None,
        definition_fingerprint: "d".repeat(64),
    }
}
fn scheduler(names: &[&str]) -> (AutomationDeliveryAuthority, Vec<AuthorityProjectionV1>) {
    let mut authority = AutomationDeliveryAuthority::new(AuthorityStateV1::new("0".repeat(24)));
    let all: Vec<_> = names.iter().map(|name| definition(name)).collect();
    for one in &all {
        authority.upsert_authority(one.clone(), UpsertModeV1::Disabled, NOW).unwrap();
        authority.activate_authority(&one.authority_id, one.fingerprint.clone(), &[], NOW).unwrap();
    }
    (authority, all)
}
fn run_now(authority: &mut AutomationDeliveryAuthority, one: &AuthorityProjectionV1, now: i64) -> Result<DeliveryLeaseV1, &'static str> {
    authority.claim_manual(&one.authority_id, &one.fingerprint, "owner", None, now).map_err(|error| error.code())
}
fn end(authority: &mut AutomationDeliveryAuthority, lease: &DeliveryLeaseV1, now: i64) -> Result<(), &'static str> {
    authority
        .on_lease(lease, |a| a.complete_observed(lease, "proof", CompletionOutcomeV1::Success, true, now))
        .map(|_| ())
        .map_err(|error| error.code())
}

#[test]
fn a_parked_delivery_leaves_the_working_place_and_keeps_its_own_automation() {
    let (mut authority, all) = scheduler(&["waits", "other"]);
    let waiting = run_now(&mut authority, &all[0], NOW + 1).unwrap();
    assert_eq!(run_now(&mut authority, &all[1], NOW + 2), Err("active_lease_exists"));
    assert!(authority.park(&waiting, NOW + 3).unwrap());
    assert_eq!(authority.park(&waiting, NOW + 4).unwrap_err().code(), "stale_fence", "it is parked once");

    let working = run_now(&mut authority, &all[1], NOW + HOUR - 1_000).unwrap();
    // Its own next slot waits for it, and its definition cannot be retired under it.
    let due = authority.claim_due(&all[0].authority_id, &all[0].fingerprint, "owner", NOW + HOUR).unwrap();
    assert!(matches!(due, AuthorityDecisionV1::Skipped(ref note) if note.skip_reason == "previous_run_running"), "{due:?}");
    assert_eq!(authority.retire_authority(&all[0].authority_id, &all[0].fingerprint, NOW + HOUR).unwrap_err().code(), "active_lease_exists");

    // Settling the parked one leaves the working one untouched, and cannot be repeated.
    let held = authority.state().parked[0].lease.clone();
    assert_eq!(end(&mut authority, &waiting, NOW + HOUR), Err("stale_fence"), "an older sight of it settles nothing");
    let before = authority.state().active.clone();
    assert_eq!(end(&mut authority, &held, NOW + HOUR), Ok(()));
    assert_eq!(authority.state().active, before);
    assert_eq!(end(&mut authority, &held, NOW + HOUR), Err("stale_fence"));
    assert_eq!(authority.state().leases().map(|lease| &lease.run_id).collect::<Vec<_>>(), before.iter().map(|lease| &lease.run_id).collect::<Vec<_>>());
    assert_eq!(before.unwrap().run_id, working.run_id);
}

#[test]
fn a_parked_delivery_that_works_again_is_waited_for() {
    let (mut authority, all) = scheduler(&["waits", "other"]);
    let waiting = run_now(&mut authority, &all[0], NOW + 1).unwrap();
    authority.park(&waiting, NOW + 2).unwrap();
    let mut held = authority.state().parked[0].lease.clone();
    authority.observe_parked(&held, true, true, NOW + 3).unwrap();
    assert_eq!(run_now(&mut authority, &all[1], NOW + 4), Err("active_lease_exists"));
    // Asleep for a day: its owner still sees it alive, so its custody goes on.
    held = authority.state().parked[0].lease.clone();
    authority.observe_parked(&held, true, false, NOW + 24 * HOUR).unwrap();
    assert!(authority.state().parked[0].lease.lease_expires_at_ms > NOW + 24 * HOUR);
    assert!(run_now(&mut authority, &all[1], NOW + 24 * HOUR + 1).is_ok());
}

#[test]
fn session_activity_tracks_active_and_parked_leases_and_read_errors_without_io_on_observation() {
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let root = std::env::temp_dir().join(format!("delivery-activity-{}-{nonce}", std::process::id()));
    let store = AuthorityStore::open(&root).unwrap();
    assert!(!store.session_busy(), "no authority state yet");
    let watch = store.clone();
    let (scheduled, all) = scheduler(&["waits"]);
    let lease = store.transact_authority(|authority| {
        *authority = scheduled;
        authority.claim_manual(&all[0].authority_id, &all[0].fingerprint, "owner", None, NOW + 1)
    }).unwrap();
    assert!(watch.session_busy());
    store.transact_authority(|authority| authority.park(&lease, NOW + 2)).unwrap();
    assert!(watch.session_busy(), "an automation awaiting an answer still owns a lease");
    store.transact_authority(|authority| {
        let held = authority.state().parked[0].lease.clone();
        end(authority, &held, NOW + 3).unwrap();
        Ok(())
    }).unwrap();
    assert!(!watch.session_busy());
    let file = root.join("authority-v1.json");
    std::fs::write(&file, "{").unwrap();
    assert!(!watch.session_busy(), "the guard does not reopen the file");
    assert!(store.read().is_err());
    assert!(watch.session_busy(), "a failed authoritative read is unknown");
    std::fs::remove_file(file).unwrap();
    store.read().unwrap();
    assert!(!watch.session_busy());
    std::fs::remove_file(root.join("authority-v1.lock")).unwrap();
    std::fs::remove_dir(&root).unwrap();
}

#[test]
fn parked_deliveries_are_stored_and_a_file_without_any_reads_as_before() {
    let root = std::env::temp_dir().join(format!("parked-deliveries-{}-{NOW}", std::process::id()));
    let store = AuthorityStore::open(&root).unwrap();
    let (scheduled, all) = scheduler(&["waits", "other"]);
    let lease = store
        .transact_authority(|authority| {
            *authority = scheduled;
            authority.claim_manual(&all[0].authority_id, &all[0].fingerprint, "owner", None, NOW + 1)
        })
        .unwrap();
    let file = root.join("authority-v1.json");
    assert!(!std::fs::read_to_string(&file).unwrap().contains("parked"), "an older app still reads this file");
    store.transact_authority(|authority| authority.park(&lease, NOW + 2)).unwrap();
    store
        .transact_authority(|authority| authority.claim_manual(&all[1].authority_id, &all[1].fingerprint, "owner", None, NOW + 3))
        .unwrap();
    let state = store.read().unwrap();
    assert_eq!((state.active.is_some(), state.parked.len()), (true, 1));
    let twice = std::fs::read_to_string(&file).unwrap().replace("\"parked\":[", &format!("\"parked\":[{},", serde_json::to_string(&state.parked[0]).unwrap()));
    std::fs::write(&file, twice).unwrap();
    assert_eq!(store.read().unwrap_err().code(), "state_corrupt", "one automation never waits twice");
    std::fs::remove_dir_all(&root).unwrap();
}

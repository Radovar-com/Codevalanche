//! Native scheduling and activation regressions with controlled clocks.

use chrono::{Datelike, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use codevalanche_automation_delivery::{
    latest_due_occurrence, AuthorityDecisionV1, AuthorityIdV1, AuthorityProjectionV1,
    AuthorityStateV1, AutomationDeliveryAuthority, CompletionOutcomeV1, MisfirePolicyV1,
    RetryPolicyV1, RetryStrategyV1, SchedulePresetV1, ScheduleSpecV1, UpsertModeV1,
};

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
const HELSINKI: &str = "Europe/Helsinki";

fn utc_ms(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
    Utc.with_ymd_and_hms(y, mo, d, h, mi, 0).unwrap().timestamp_millis()
}

fn spec(preset: SchedulePresetV1, hour: u8, minute: u8, weekday: Option<u8>) -> ScheduleSpecV1 {
    ScheduleSpecV1 { preset, hour, minute, weekday }
}

fn local(ms: i64, tz: &str) -> String {
    let zone: Tz = tz.parse().unwrap();
    let t = Utc.timestamp_millis_opt(ms).unwrap().with_timezone(&zone);
    format!("{} (UTC {})", t.format("%Y-%m-%d %H:%M %Z"), Utc.timestamp_millis_opt(ms).unwrap().format("%m-%d %H:%M"))
}

/// One minute-by-minute run of the authority's due logic: `after` is the
/// authority's `scheduled_through_ms` (the high-water mark), updated exactly as
/// `claim_due` updates it when a slot is leased.
fn simulate(s: &ScheduleSpecV1, tz: &str, from_ms: i64, to_ms: i64) -> Vec<i64> {
    let mut after = from_ms - 1;
    let mut fired = Vec::new();
    let mut t = from_ms;
    while t <= to_ms {
        if let Some(slot) = latest_due_occurrence(s, tz, after, t).expect("schedule resolves") {
            fired.push(slot);
            after = after.max(slot);
        }
        t += MINUTE;
    }
    fired
}

fn local_date(ms: i64, tz: &str) -> (i32, u32, u32) {
    let zone: Tz = tz.parse().unwrap();
    let t = Utc.timestamp_millis_opt(ms).unwrap().with_timezone(&zone);
    (t.year(), t.month(), t.day())
}

fn print_fires(label: &str, fires: &[i64], tz: &str) {
    println!("--- {label}: {} fire(s)", fires.len());
    for f in fires {
        println!("    {}", local(*f, tz));
    }
}

// ---------------------------------------------------------------- controls

/// CONTROL: an ordinary summer week fires exactly once per local day.
#[test]
fn control_ordinary_week_daily_once_per_day() {
    let s = spec(SchedulePresetV1::Daily, 3, 30, None);
    let fires = simulate(&s, HELSINKI, utc_ms(2026, 7, 6, 0, 0), utc_ms(2026, 7, 13, 0, 0));
    print_fires("control daily 03:30 (July)", &fires, HELSINKI);
    assert_eq!(fires.len(), 7);
    for pair in fires.windows(2) {
        assert_eq!(pair[1] - pair[0], DAY, "one fire per 24 h in July");
    }
}

// ------------------------------------------------- DST: the daily families

fn assert_once_per_local_day(label: &str, fires: &[i64], first_local_day: (i32, u32, u32), days: usize) {
    print_fires(label, fires, HELSINKI);
    let mut per_day = std::collections::BTreeMap::new();
    for f in fires {
        *per_day.entry(local_date(*f, HELSINKI)).or_insert(0usize) += 1;
    }
    println!("    per local day: {per_day:?}");
    assert!(per_day.values().all(|n| *n == 1), "{label}: a local day fired more than once: {per_day:?}");
    assert_eq!(fires.len(), days, "{label}: expected {days} fires from {first_local_day:?}, got {}", fires.len());
}

#[test]
fn daily_0330_fires_once_over_the_25_oct_2026_fall_back() {
    // 03:30 happens twice that night: first at 00:30Z (EEST), again at 01:30Z (EET).
    let s = spec(SchedulePresetV1::Daily, 3, 30, None);
    let fires = simulate(&s, HELSINKI, utc_ms(2026, 10, 23, 12, 0), utc_ms(2026, 10, 27, 12, 0));
    // 24, 25, 26 Oct (the 27th 03:30 is 01:30Z, still before the window end of 12:00Z)
    assert_once_per_local_day("daily 03:30 across 25 Oct 2026", &fires, (2026, 10, 24), 4);
    assert!(fires.contains(&utc_ms(2026, 10, 25, 0, 30)), "the repeated slot fires at its FIRST occurrence");
    assert!(!fires.contains(&utc_ms(2026, 10, 25, 1, 30)), "...and not again at the second one");
}

#[test]
fn daily_0330_fires_once_over_the_28_mar_2027_spring_forward() {
    let s = spec(SchedulePresetV1::Daily, 3, 30, None);
    let fires = simulate(&s, HELSINKI, utc_ms(2027, 3, 26, 12, 0), utc_ms(2027, 3, 30, 12, 0));
    assert_once_per_local_day("daily 03:30 across 28 Mar 2027", &fires, (2027, 3, 27), 4);
    assert!(fires.contains(&utc_ms(2027, 3, 28, 1, 0)), "the missing 03:30 fires at the first valid instant (04:00 EEST = 01:00Z)");
}

#[test]
fn weekdays_and_weekly_0330_over_the_fall_back_week() {
    // 25 Oct 2026 is a Sunday. Weekdays must skip it; weekly-Sunday must fire exactly once (first pass).
    let wd = spec(SchedulePresetV1::Weekdays, 3, 30, None);
    let fires = simulate(&wd, HELSINKI, utc_ms(2026, 10, 22, 12, 0), utc_ms(2026, 10, 28, 12, 0));
    print_fires("weekdays 03:30, 22-28 Oct 2026", &fires, HELSINKI);
    // Fri 23, Mon 26, Tue 27, Wed 28 (28th 03:30 = 01:30Z fits before 12:00Z)
    assert_eq!(fires.len(), 4, "weekdays skip Sat 24 and Sun 25");

    let wk = spec(SchedulePresetV1::Weekly, 3, 30, Some(7));
    let fires = simulate(&wk, HELSINKI, utc_ms(2026, 10, 18, 12, 0), utc_ms(2026, 11, 2, 12, 0));
    print_fires("weekly Sunday 03:30, 18 Oct - 2 Nov 2026", &fires, HELSINKI);
    assert_eq!(fires.len(), 2, "Sunday 25 Oct (once) and Sunday 1 Nov (once)");
    assert_eq!(fires[0], utc_ms(2026, 10, 25, 0, 30));
}

// ------------------------------------------------- DST: the hourly family

/// INFORMATIONAL (policy, not asserted as a defect): what an hourly :30
/// automation does over the repeated hour and the missing hour.
#[test]
fn hourly_0030_over_both_transitions_observed() {
    let s = spec(SchedulePresetV1::Hourly, 0, 30, None);
    let fall = simulate(&s, HELSINKI, utc_ms(2026, 10, 24, 20, 0), utc_ms(2026, 10, 25, 4, 0));
    print_fires("hourly :30 over fall-back (24 Oct 20:00Z - 25 Oct 04:00Z)", &fall, HELSINKI);
    let spring = simulate(&s, HELSINKI, utc_ms(2027, 3, 27, 20, 0), utc_ms(2027, 3, 28, 4, 0));
    print_fires("hourly :30 over spring-forward (27 Mar 20:00Z - 28 Mar 04:00Z)", &spring, HELSINKI);
    // double-fire check only: no two fires of one hourly automation closer than 25 minutes
    for w in fall.windows(2) {
        assert!(w[1] - w[0] >= 25 * MINUTE, "hourly fired twice within 25 minutes over fall-back");
    }
    // spring-forward: the nonexistent 03:30 slot is shifted to 04:00 (first valid instant), 30 minutes before the real 04:30 slot
    for w in spring.windows(2) {
        println!("    gap between consecutive fires: {} min", (w[1] - w[0]) / MINUTE);
    }
}

// ------------------------------------------------- the clock high-water mark

fn proj(id: &str) -> AuthorityProjectionV1 {
    AuthorityProjectionV1 {
        authority_id: AuthorityIdV1::parse(id).unwrap(),
        automation_id: "atm_l6".into(),
        workspace_root_digest: "a".repeat(64),
        revision: 1,
        fingerprint: "f".repeat(64),
        created_at_ms: 0,
        enabled: true,
        time_zone: HELSINKI.into(),
        schedule: Some(spec(SchedulePresetV1::Daily, 9, 0, None)),
        misfire_policy: MisfirePolicyV1::RunOnce,
        retry_policy: RetryPolicyV1 {
            strategy: RetryStrategyV1::None,
            max_attempts: 1,
            base_delay_ms: 1_000,
            max_delay_ms: 1_000,
            retry_canceled: false,
        },
        cooldown_until_ms: None,
        definition_fingerprint: "d".repeat(64),
    }
}

fn active() -> (AutomationDeliveryAuthority, AuthorityIdV1) {
    let id = AuthorityIdV1::parse(&format!("adv1:{}:atm_l6", "a".repeat(64))).unwrap();
    let mut a = AutomationDeliveryAuthority::new(AuthorityStateV1::new("epoch-l6"));
    let t0 = utc_ms(2026, 10, 1, 6, 0);
    a.upsert_authority(proj(id.as_str()), UpsertModeV1::Disabled, t0).unwrap();
    a.activate_authority(&id, "f".repeat(64), &[], t0 + MINUTE).unwrap();
    (a, id)
}

/// Activation (any edit, pause/resume or time-zone change re-activates the
/// authority) moves the schedule high-water mark to NOW. A slot that was due
/// but not yet claimed by the next tick is neither fired nor recorded as
/// skipped ("stale slots remain visible").
#[test]
fn an_edit_between_a_slot_and_the_next_tick_neither_fires_nor_records_the_slot() {
    let (mut a, id) = active();
    let slot = utc_ms(2026, 10, 2, 6, 0); // 09:00 EEST
    // the user edits the automation 20 s after its slot (before the minute tick): new projection + activation
    let mut edited = proj(id.as_str());
    edited.revision = 2;
    edited.fingerprint = "b".repeat(64);
    a.upsert_authority(edited, UpsertModeV1::Disabled, slot + 20_000).unwrap();
    a.activate_authority(&id, "b".repeat(64), &[], slot + 21_000).unwrap();
    let decision = a.claim_due(&id, &"b".repeat(64), "owner", slot + 40_000).unwrap();
    let recorded: Vec<_> = a.state().projections.iter().map(|p| p.kind.clone()).collect();
    println!("decision for the 09:00 slot after the edit: {decision:?}; projection events: {recorded:?}");
    let seen = matches!(decision, AuthorityDecisionV1::Leased(_) | AuthorityDecisionV1::Skipped(_));
    assert!(seen, "the 09:00 slot (20 s old) was silently dropped by the activation: no run, no skip row");
}

#[test]
fn control_new_automation_created_after_slot_does_not_replay_it() {
    let id = AuthorityIdV1::parse(&format!("adv1:{}:atm_l6", "a".repeat(64))).unwrap();
    let slot = utc_ms(2026, 10, 2, 6, 0);
    let mut projection = proj(id.as_str());
    projection.created_at_ms = slot + 20_000;
    let mut authority = AutomationDeliveryAuthority::new(AuthorityStateV1::new("new-after-slot"));
    authority.upsert_authority(projection, UpsertModeV1::Disabled, slot + 20_000).unwrap();
    authority.activate_authority(&id, "f".repeat(64), &[], slot + 21_000).unwrap();
    let decision = authority.claim_due(&id, &"f".repeat(64), "owner", slot + 40_000).unwrap();
    assert!(matches!(decision, AuthorityDecisionV1::NoDue), "new automation replayed a slot before creation: {decision:?}");
}

#[test]
fn control_resume_after_a_day_paused_does_not_replay_paused_slots() {
    let (mut authority, id) = active();
    let slot = utc_ms(2026, 10, 2, 6, 0);
    authority.disable_authority(&id, &"f".repeat(64), slot - DAY + 120_000).unwrap();
    authority.activate_authority(&id, "f".repeat(64), &[], slot + 20_000).unwrap();
    let decision = authority.claim_due(&id, &"f".repeat(64), "owner", slot + 40_000).unwrap();
    assert!(matches!(decision, AuthorityDecisionV1::NoDue), "resume replayed a paused slot: {decision:?}");
}

#[test]
fn control_resume_after_short_pause_does_not_replay_paused_slot() {
    let (mut authority, id) = active();
    let slot = utc_ms(2026, 10, 2, 6, 0);
    authority.disable_authority(&id, &"f".repeat(64), slot - 10_000).unwrap();
    authority.activate_authority(&id, "f".repeat(64), &[], slot + 20_000).unwrap();
    let decision = authority.claim_due(&id, &"f".repeat(64), "owner", slot + 40_000).unwrap();
    assert!(matches!(decision, AuthorityDecisionV1::NoDue), "short pause replayed a paused slot: {decision:?}");
}

// ------------------------------------------------------------- misfire / sleep

/// CONTROL (verde): un calculator adormit 7 zile peste un slot zilnic 09:00. Cu `run_once` produce O SINGURA rulare de
/// recuperare (cea mai noua) si niciun backlog; cu `skip` produce O singura omitere si niciun backlog.
#[test]
fn control_a_week_asleep_catches_up_once_with_run_once_and_skips_once_with_skip() {
    for policy in [MisfirePolicyV1::RunOnce, MisfirePolicyV1::Skip] {
        let id = AuthorityIdV1::parse(&format!("adv1:{}:atm_l6", "a".repeat(64))).unwrap();
        let mut p = proj(id.as_str());
        p.misfire_policy = policy.clone();
        let mut a = AutomationDeliveryAuthority::new(AuthorityStateV1::new("epoch-l6"));
        let t0 = utc_ms(2026, 10, 1, 6, 0);
        a.upsert_authority(p, UpsertModeV1::Disabled, t0).unwrap();
        a.activate_authority(&id, "f".repeat(64), &[], t0 + MINUTE).unwrap();
        let wake = utc_ms(2026, 10, 8, 12, 0);
        let first = a.claim_due(&id, &"f".repeat(64), "owner", wake).unwrap();
        println!("{policy:?}: first decision after 7 days asleep = {first:?}");
        match (&policy, &first) {
            (MisfirePolicyV1::RunOnce, AuthorityDecisionV1::Leased(l)) => {
                assert_eq!(l.identity.scheduled_for_ms(), Some(utc_ms(2026, 10, 8, 6, 0)), "the NEWEST missed slot only");
                a.complete(&id, &l.claim_id, "owner", CompletionOutcomeV1::Success, wake + 5_000).unwrap();
            }
            (MisfirePolicyV1::Skip, AuthorityDecisionV1::Skipped(s)) => {
                assert_eq!(s.scheduled_for_ms, utc_ms(2026, 10, 8, 6, 0));
            }
            other => panic!("unexpected decision {other:?}"),
        }
        let second = a.claim_due(&id, &"f".repeat(64), "owner", wake + 10_000).unwrap();
        assert!(matches!(second, AuthorityDecisionV1::NoDue), "no backlog replay, got {second:?}");
    }
}

// -------------------------------------------------- revision regress (rollback)

/// CONTROL (verde, proiectat): autoritatea refuza un `revision` mai mic decat cel stocat (`authority.rs:55-61`). De aici
/// H-L6-11: daca fisierul de definitii al proiectului (`.creator/automations/automations.json`, in folderul proiectului)
/// revine la o revizie mai veche (git checkout/restaurare), `upsertAuthority` pentru acea automatizare esueaza la FIECARE tick.
#[test]
fn control_projection_revision_cannot_move_backward() {
    let id = AuthorityIdV1::parse(&format!("adv1:{}:atm_l6", "a".repeat(64))).unwrap();
    let mut a = AutomationDeliveryAuthority::new(AuthorityStateV1::new("epoch-l6"));
    let t0 = utc_ms(2026, 10, 1, 6, 0);
    let mut newer = proj(id.as_str());
    newer.revision = 3;
    newer.fingerprint = "c".repeat(64);
    a.upsert_authority(newer, UpsertModeV1::Disabled, t0).unwrap();
    let mut older = proj(id.as_str());
    older.revision = 1;
    older.fingerprint = "d".repeat(64);
    let err = a.upsert_authority(older, UpsertModeV1::Disabled, t0 + MINUTE).unwrap_err();
    println!("upsert of revision 1 after revision 3 -> {}", err.code());
    assert_eq!(err.code(), "projection_regressed");
}

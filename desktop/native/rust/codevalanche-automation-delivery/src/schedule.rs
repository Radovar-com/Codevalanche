use chrono::{
    DateTime, Datelike, Duration, LocalResult, NaiveDate, NaiveDateTime, TimeZone, Timelike, Utc,
};
use chrono_tz::Tz;

use crate::contract::{AuthorityError, AuthorityResult, SchedulePresetV1, ScheduleSpecV1};
use crate::zone_rules::{zone_at, zone_for_wall};

const MAX_GAP_MINUTES: usize = 180;
const HOURLY_LOOKBACK_MINUTES: i64 = 4 * 60;

pub fn validate_schedule(spec: &ScheduleSpecV1, time_zone: &str) -> AuthorityResult<()> {
    if spec.hour > 23 || spec.minute > 59 {
        return Err(AuthorityError::new(
            "schedule_invalid",
            "hour must be 0..23 and minute must be 0..59",
        ));
    }
    match spec.preset {
        SchedulePresetV1::Weekly if !matches!(spec.weekday, Some(1..=7)) => {
            return Err(AuthorityError::new(
                "schedule_invalid",
                "weekly schedules require weekday 1..7 (Monday..Sunday)",
            ));
        }
        SchedulePresetV1::Weekly => {}
        _ if spec.weekday.is_some() => {
            return Err(AuthorityError::new(
                "schedule_invalid",
                "weekday is only valid for weekly schedules",
            ));
        }
        _ => {}
    }
    validate_time_zone(time_zone)?;
    Ok(())
}

pub(crate) fn validate_time_zone(time_zone: &str) -> AuthorityResult<()> {
    if time_zone.len() > 128 {
        return Err(AuthorityError::new(
            "time_zone_invalid",
            "timeZone exceeds the native bound",
        ));
    }
    time_zone
        .parse::<Tz>()
        .map_err(|_| AuthorityError::new("time_zone_invalid", "timeZone must name an IANA zone"))?;
    Ok(())
}

pub fn latest_due_occurrence(
    spec: &ScheduleSpecV1,
    time_zone: &str,
    after_ms: i64,
    now_ms: i64,
) -> AuthorityResult<Option<i64>> {
    validate_schedule(spec, time_zone)?;
    if now_ms <= after_ms {
        return Ok(None);
    }
    find_occurrence(spec, time_zone, now_ms, Some(after_ms))
}

/// The first strictly future slot uses the same minute and wall-clock rules
/// as delivery. Walk forward once instead of repeatedly bisecting nine days.
pub fn next_occurrence(
    spec: &ScheduleSpecV1,
    time_zone: &str,
    now_ms: i64,
) -> AuthorityResult<Option<i64>> {
    validate_schedule(spec, time_zone)?;
    find_occurrence(spec, time_zone, now_ms, None)
}

/// With a lower bound, scan backwards over (after, now]. Without one, scan
/// forwards from now (exclusive). Never advance local dates by 24 real hours.
fn find_occurrence(
    spec: &ScheduleSpecV1,
    time_zone: &str,
    now_ms: i64,
    after_ms: Option<i64>,
) -> AuthorityResult<Option<i64>> {
    let forward = after_ms.is_none();
    let zone = time_zone
        .parse::<Tz>()
        .map_err(|_| AuthorityError::new("time_zone_invalid", "unknown IANA time zone"))?;
    let now_utc = DateTime::<Utc>::from_timestamp_millis(now_ms)
        .ok_or_else(|| AuthorityError::new("clock_invalid", "clock is outside chrono range"))?;
    let local_now = now_utc.with_timezone(&zone_at(zone, now_ms));

    match spec.preset {
        SchedulePresetV1::Hourly => {
            // Hourly is every REAL hour at local minute M, not a wall-hour
            // mapping: the spring gap must not add a run (03:30 shifted to
            // 04:00 next to 04:30) and the repeated autumn hour must not lose
            // one. Scan whole real minutes over the same four-hour horizon.
            let minute = now_ms.div_euclid(60_000) * 60_000;
            for step in 0..HOURLY_LOOKBACK_MINUTES {
                let offset = if forward { step + 1 } else { -step };
                let candidate = minute + offset * 60_000;
                if after_ms.is_some_and(|lower| candidate <= lower) {
                    break;
                }
                let local = DateTime::<Utc>::from_timestamp_millis(candidate)
                    .ok_or_else(|| {
                        AuthorityError::new("clock_invalid", "clock is outside chrono range")
                    })?
                    .with_timezone(&zone_at(zone, candidate));
                if local.minute() == u32::from(spec.minute) && local.second() == 0 {
                    return Ok(Some(candidate));
                }
            }
            Ok(None)
        }
        SchedulePresetV1::Daily | SchedulePresetV1::Weekdays | SchedulePresetV1::Weekly => {
            for day_offset in 0..=8 {
                let date = local_now
                    .date_naive()
                    .checked_add_signed(Duration::days(if forward { day_offset } else { -day_offset }))
                    .ok_or_else(|| AuthorityError::new("clock_invalid", "date outside range"))?;
                if !date_matches(spec, date) {
                    continue;
                }
                let wall = date
                    .and_hms_opt(spec.hour.into(), spec.minute.into(), 0)
                    .ok_or_else(|| AuthorityError::new("schedule_invalid", "invalid wall slot"))?;
                let candidate = resolve_wall_slot(zone, wall)?;
                let matches = match after_ms {
                    Some(lower) => candidate > lower && candidate <= now_ms,
                    None => candidate > now_ms,
                };
                if matches {
                    return Ok(Some(candidate));
                }
            }
            Ok(None)
        }
    }
}

fn date_matches(spec: &ScheduleSpecV1, date: NaiveDate) -> bool {
    match spec.preset {
        SchedulePresetV1::Daily => true,
        SchedulePresetV1::Weekdays => date.weekday().number_from_monday() <= 5,
        SchedulePresetV1::Weekly => Some(date.weekday().number_from_monday()) == spec.weekday.map(u32::from),
        SchedulePresetV1::Hourly => true,
    }
}

fn resolve_wall_slot(zone: Tz, mut wall: NaiveDateTime) -> AuthorityResult<i64> {
    for _ in 0..=MAX_GAP_MINUTES {
        match zone_for_wall(zone, &wall).from_local_datetime(&wall) {
            LocalResult::Single(value) => return Ok(value.timestamp_millis()),
            LocalResult::Ambiguous(first, second) => {
                return Ok(first.timestamp_millis().min(second.timestamp_millis()));
            }
            LocalResult::None => wall += Duration::minutes(1),
        }
    }
    Err(AuthorityError::new(
        "schedule_unresolvable",
        "IANA wall slot gap exceeds the supported transition bound",
    ))
}

#[cfg(test)]
#[expect(clippy::unwrap_used, clippy::indexing_slicing, reason = "fixed schedule fixtures assert valid times and expected slot counts")]
mod tests {
    use chrono::{TimeZone, Utc};

    use super::*;

    fn daily(hour: u8, minute: u8) -> ScheduleSpecV1 {
        ScheduleSpecV1 {
            preset: SchedulePresetV1::Daily,
            hour,
            minute,
            weekday: None,
        }
    }

    #[test]
    fn helsinki_gap_moves_to_the_first_valid_instant_and_overlap_uses_first_occurrence() {
        let gap_now = Utc
            .with_ymd_and_hms(2026, 3, 29, 2, 0, 0)
            .unwrap()
            .timestamp_millis();
        let gap = latest_due_occurrence(&daily(3, 30), "Europe/Helsinki", 0, gap_now).unwrap();
        assert_eq!(
            gap,
            Some(
                Utc.with_ymd_and_hms(2026, 3, 29, 1, 0, 0)
                    .unwrap()
                    .timestamp_millis()
            )
        );

        let overlap_now = Utc
            .with_ymd_and_hms(2026, 10, 25, 2, 0, 0)
            .unwrap()
            .timestamp_millis();
        let overlap =
            latest_due_occurrence(&daily(3, 30), "Europe/Helsinki", 0, overlap_now).unwrap();
        assert_eq!(
            overlap,
            Some(
                Utc.with_ymd_and_hms(2026, 10, 25, 0, 30, 0)
                    .unwrap()
                    .timestamp_millis()
            )
        );
    }

    #[test]
    fn daily_slots_cross_leap_month_year_and_non_hour_offset_without_duplication() {
        let leap_now = Utc
            .with_ymd_and_hms(2024, 2, 29, 23, 59, 0)
            .unwrap()
            .timestamp_millis();
        let leap = latest_due_occurrence(&daily(23, 58), "UTC", 0, leap_now)
            .unwrap()
            .unwrap();
        assert_eq!(
            leap,
            Utc.with_ymd_and_hms(2024, 2, 29, 23, 58, 0)
                .unwrap()
                .timestamp_millis()
        );

        let rollover_now = Utc
            .with_ymd_and_hms(2025, 1, 1, 0, 0, 0)
            .unwrap()
            .timestamp_millis();
        let rollover = latest_due_occurrence(&daily(23, 59), "UTC", 0, rollover_now)
            .unwrap()
            .unwrap();
        assert_eq!(
            rollover,
            Utc.with_ymd_and_hms(2024, 12, 31, 23, 59, 0)
                .unwrap()
                .timestamp_millis()
        );

        let nepal_now = Utc
            .with_ymd_and_hms(2026, 8, 9, 4, 20, 0)
            .unwrap()
            .timestamp_millis();
        let nepal = latest_due_occurrence(&daily(10, 0), "Asia/Kathmandu", 0, nepal_now).unwrap();
        assert_eq!(
            nepal,
            Some(
                Utc.with_ymd_and_hms(2026, 8, 9, 4, 15, 0)
                    .unwrap()
                    .timestamp_millis()
            )
        );
    }

    fn weekly(weekday: u8, hour: u8, minute: u8) -> ScheduleSpecV1 {
        ScheduleSpecV1 {
            preset: SchedulePresetV1::Weekly,
            hour,
            minute,
            weekday: Some(weekday),
        }
    }

    fn weekdays(hour: u8, minute: u8) -> ScheduleSpecV1 {
        ScheduleSpecV1 {
            preset: SchedulePresetV1::Weekdays,
            hour,
            minute,
            weekday: None,
        }
    }

    /// The weekday a slot belongs to is the LOCAL weekday, and the two presets
    /// that select on it had no coverage at all: every schedule test here was
    /// daily. A zone far enough east that its local day is already tomorrow is
    /// where a UTC-weekday bug would hide, so that is where this looks.
    #[test]
    fn weekday_presets_select_on_the_local_day_not_the_utc_day() {
        // 2026-08-08 22:30 UTC is Saturday in UTC and already Sunday 08:30 in
        // Auckland. A Sunday weekly slot at 08:00 local has therefore passed.
        let now = Utc
            .with_ymd_and_hms(2026, 8, 8, 22, 30, 0)
            .unwrap()
            .timestamp_millis();
        assert_eq!(
            latest_due_occurrence(&weekly(7, 8, 0), "Pacific/Auckland", 0, now).unwrap(),
            Some(
                Utc.with_ymd_and_hms(2026, 8, 8, 20, 0, 0)
                    .unwrap()
                    .timestamp_millis()
            ),
            "a Sunday slot fires on the local Sunday",
        );
        assert_eq!(
            latest_due_occurrence(&weekly(1, 8, 0), "Pacific/Auckland", 0, now).unwrap(),
            Some(
                Utc.with_ymd_and_hms(2026, 8, 2, 20, 0, 0)
                    .unwrap()
                    .timestamp_millis()
            ),
            "the newest Monday slot is the one six days back, not the coming one",
        );
        // Weekdays skips the local weekend: the newest slot at that instant is
        // Friday, because local Saturday and Sunday are not weekdays.
        assert_eq!(
            latest_due_occurrence(&weekdays(8, 0), "Pacific/Auckland", 0, now).unwrap(),
            Some(
                Utc.with_ymd_and_hms(2026, 8, 6, 20, 0, 0)
                    .unwrap()
                    .timestamp_millis()
            ),
            "a weekdays schedule never fires on a local weekend day",
        );
    }

    /// A slot the automation already consumed must never be handed back. The
    /// `after_ms` floor is what the authority stores as its schedule high water
    /// mark, so this is the exact question a tick asks a second time.
    #[test]
    fn a_consumed_slot_is_not_returned_again_and_the_next_one_is() {
        let friday_slot = Utc
            .with_ymd_and_hms(2026, 8, 7, 9, 0, 0)
            .unwrap()
            .timestamp_millis();
        let monday_slot = Utc
            .with_ymd_and_hms(2026, 8, 10, 9, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert_eq!(
            latest_due_occurrence(&weekdays(9, 0), "UTC", friday_slot, friday_slot + 60_000)
                .unwrap(),
            None,
            "the slot already at the high water mark is spent",
        );
        assert_eq!(
            latest_due_occurrence(&weekdays(9, 0), "UTC", friday_slot, monday_slot + 60_000)
                .unwrap(),
            Some(monday_slot),
            "the weekend is skipped and Monday is the next slot",
        );
    }

    fn hourly(minute: u8) -> ScheduleSpecV1 {
        ScheduleSpecV1 {
            preset: SchedulePresetV1::Hourly,
            hour: 0,
            minute,
            weekday: None,
        }
    }

    fn at(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
        Utc.with_ymd_and_hms(y, mo, d, h, mi, 0)
            .unwrap()
            .timestamp_millis()
    }

    /// Fake clock: one tick a minute, the high-water mark advances to every
    /// slot that fires, exactly as `claim_due` stores `scheduled_through_ms`.
    fn walk(spec: &ScheduleSpecV1, zone: &str, from_ms: i64, to_ms: i64) -> Vec<i64> {
        let mut after = from_ms;
        let mut fired = Vec::new();
        let mut now = from_ms + 60_000;
        while now <= to_ms {
            if let Some(slot) = latest_due_occurrence(spec, zone, after, now).unwrap() {
                fired.push(slot);
                after = slot;
            }
            now += 60_000;
        }
        fired
    }

    /// Helsinki 2026: spring 29 March 03:00 EET -> 04:00 EEST (01:00 UTC),
    /// autumn 25 October 04:00 EEST -> 03:00 EET (01:00 UTC). Hourly means
    /// every real hour: the gap must not add a run, the overlap must not lose one.
    #[test]
    fn hourly_fires_once_per_real_hour_across_both_helsinki_dst_changes() {
        for (from, to, first) in [
            (at(2026, 3, 28, 21, 0), at(2026, 3, 29, 5, 0), at(2026, 3, 28, 21, 30)),
            (at(2026, 10, 24, 21, 0), at(2026, 10, 25, 5, 0), at(2026, 10, 24, 21, 30)),
        ] {
            let fired = walk(&hourly(30), "Europe/Helsinki", from, to);
            let expected: Vec<i64> = (0..8).map(|hour| first + hour * 3_600_000).collect();
            assert_eq!(fired, expected, "hourly slots from {from}");
        }
        for (from, to) in [
            (at(2026, 3, 28, 22, 0), at(2026, 3, 29, 4, 0)),
            (at(2026, 10, 24, 22, 0), at(2026, 10, 25, 4, 0)),
        ] {
            let fired = walk(&hourly(0), "Europe/Helsinki", from, to);
            assert_eq!(fired.len(), 6, "minute 00 from {from}: {fired:?}");
            assert!(fired.windows(2).all(|pair| pair[1] - pair[0] == 3_600_000));
        }
    }

    #[test]
    fn daily_weekdays_weekly_fire_once_per_local_day_across_both_helsinki_dst_changes() {
        for (hour, minute) in [(3, 30), (9, 0), (0, 15), (4, 0)] {
            let spring = walk(&daily(hour, minute), "Europe/Helsinki", at(2026, 3, 27, 12, 0), at(2026, 3, 31, 12, 0));
            assert_eq!(spring.len(), 4, "spring {hour}:{minute} {spring:?}");
            let autumn = walk(&daily(hour, minute), "Europe/Helsinki", at(2026, 10, 23, 12, 0), at(2026, 10, 27, 12, 0));
            assert_eq!(autumn.len(), 4, "autumn {hour}:{minute} {autumn:?}");
        }
        assert_eq!(
            walk(&daily(3, 30), "Europe/Helsinki", at(2026, 3, 28, 12, 0), at(2026, 3, 29, 12, 0)),
            vec![at(2026, 3, 29, 1, 0)],
            "the missing 03:30 runs once, at 04:00 EEST",
        );
        assert_eq!(
            walk(&daily(3, 30), "Europe/Helsinki", at(2026, 10, 24, 12, 0), at(2026, 10, 25, 12, 0)),
            vec![at(2026, 10, 25, 0, 30)],
            "the repeated 03:30 runs once, at its first occurrence",
        );
        assert_eq!(
            walk(&weekly(7, 3, 30), "Europe/Helsinki", at(2026, 10, 24, 12, 0), at(2026, 10, 26, 12, 0)),
            vec![at(2026, 10, 25, 0, 30)],
        );
        assert_eq!(
            walk(&weekdays(3, 30), "Europe/Helsinki", at(2026, 3, 28, 12, 0), at(2026, 3, 30, 12, 0)),
            vec![at(2026, 3, 30, 0, 30)],
        );
    }

    /// catch_up: closed across the change, one delivery for the newest slot,
    /// and the consumed slot is never handed back.
    #[test]
    fn catch_up_across_the_autumn_change_is_one_newest_slot() {
        let reopened = at(2026, 10, 26, 10, 0);
        let newest = latest_due_occurrence(&daily(3, 30), "Europe/Helsinki", at(2026, 10, 24, 9, 0), reopened)
            .unwrap();
        assert_eq!(newest, Some(at(2026, 10, 26, 1, 30)));
        assert_eq!(
            latest_due_occurrence(&daily(3, 30), "Europe/Helsinki", newest.unwrap(), reopened + 300_000).unwrap(),
            None,
        );
    }
}

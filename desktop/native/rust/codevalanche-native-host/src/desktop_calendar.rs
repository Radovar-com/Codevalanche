//! Numeric calendar fields for native Profile projections, independent of ICU.
use chrono::{Datelike, FixedOffset, Timelike, Utc};
use chrono_tz::Tz;

// One list of changed zones for schedules and calendars.
#[path = "../../codevalanche-automation-delivery/src/zone_rules.rs"]
mod zone_rules;
use zone_rules::{zone_at, zone_for_wall};

/// Local calendar fields encoded in the projection's existing UTC-shaped wire
/// format. The trailing Z describes that wire shape, not the original instant.
pub fn fields(timestamp_ms: i64, zone: &str) -> Option<String> {
    let utc = chrono::DateTime::<Utc>::from_timestamp_millis(timestamp_ms)?;
    let local = if let Ok(zone) = zone.parse::<Tz>() {
        utc.with_timezone(&zone_at(zone, timestamp_ms)).naive_local()
    } else {
        let bytes = zone.as_bytes();
        if bytes.len() != 6 || bytes[3] != b':' || !matches!(bytes[0], b'+' | b'-')
            || !bytes[1..3].iter().chain(&bytes[4..6]).all(u8::is_ascii_digit) { return None; }
        let hours: i32 = zone.get(1..3)?.parse().ok()?;
        let minutes: i32 = zone.get(4..6)?.parse().ok()?;
        if hours > 23 || minutes > 59 { return None; }
        let sign = if bytes[0] == b'-' { -1 } else { 1 };
        utc.with_timezone(&FixedOffset::east_opt(sign * (hours * 3600 + minutes * 60))?).naive_local()
    };
    if !(1583..=9999).contains(&local.year()) { return None; }
    Some(format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z",
        local.year(), local.month(), local.day(), local.hour(), local.minute(), local.second()))
}

/// The instant of a local wall-clock time in `zone`, as V8's date cache
/// reads a date without an offset (`new Date("2026-07-08 12:30:00")`).
/// `wall_ms` is that wall-clock time counted as if it were UTC. A time a
/// spring gap skips is read with the offset before the gap, so it lands that
/// much later; a time an autumn fold repeats is the earlier of the two. An
/// unknown zone is UTC, as ICU's Etc/Unknown.
pub fn local_ms(wall_ms: i64, zone: &str) -> Option<i64> {
    use chrono::{LocalResult, TimeZone};
    let naive = chrono::DateTime::<Utc>::from_timestamp_millis(wall_ms)?.naive_utc();
    let Ok(zone) = zone.parse::<Tz>() else {
        return Some(wall_ms);
    };
    let zone = zone_for_wall(zone, &naive);
    match zone.from_local_datetime(&naive) {
        LocalResult::Single(at) | LocalResult::Ambiguous(at, _) => Some(at.timestamp_millis()),
        LocalResult::None => {
            // The offset a day before the gap is the one in force before it.
            let before = zone.offset_from_utc_datetime(&(naive - chrono::Duration::days(1)));
            let offset = chrono::Offset::fix(&before).local_minus_utc();
            Some(wall_ms - i64::from(offset) * 1000)
        }
    }
}

#[cfg(test)]
mod tests {
    include!("../../../../../tests/_helpers/single_icu_zone.rs");
    use super::fields;

    /// The profile's hours follow the clock law of 2026, as the page's own dates do.
    #[test]
    fn zones_that_stopped_changing_their_clock_keep_one_offset() {
        // 23 Dec 2026, 17:00 UTC.
        for (zone, local) in [
            ("America/Vancouver", "2026-12-23T10:00:00.000Z"),
            ("America/Edmonton", "2026-12-23T11:00:00.000Z"),
            ("America/Winnipeg", "2026-12-23T12:00:00.000Z"),
            ("Africa/Casablanca", "2026-12-23T17:00:00.000Z"),
            ("America/New_York", "2026-12-23T12:00:00.000Z"),
        ] {
            assert_eq!(fields(1_798_045_200_000, zone).as_deref(), Some(local), "{zone}");
        }
        // The year before, Vancouver was still on winter time.
        assert_eq!(fields(1_766_509_200_000, "America/Vancouver").as_deref(), Some("2025-12-23T09:00:00.000Z"));
        assert_eq!(super::local_ms(1_798_020_000_000, "America/Vancouver"), Some(1_798_045_200_000));
    }

    #[test]
    fn helsinki_calendar_uses_winter_and_summer_rules() {
        assert_eq!(fields(946_765_800_000, "Europe/Helsinki").as_deref(), Some("2000-01-02T00:30:00.000Z"));
        assert_eq!(fields(962_487_000_000, "Europe/Helsinki").as_deref(), Some("2000-07-02T00:30:00.000Z"));
        assert_eq!(fields(954_030_600_000, "Europe/Helsinki").as_deref(), Some("2000-03-26T02:30:00.000Z"));
        assert_eq!(fields(954_034_200_000, "Europe/Helsinki").as_deref(), Some("2000-03-26T04:30:00.000Z"));
    }

    #[test]
    fn fixed_zones_and_invalid_names_keep_their_existing_contract() {
        assert_eq!(fields(946_684_800_000, "UTC").as_deref(), Some("2000-01-01T00:00:00.000Z"));
        assert_eq!(fields(946_684_800_000, "-03:30").as_deref(), Some("1999-12-31T20:30:00.000Z"));
        for invalid in ["Invalid/NotAZone", "+24:00", "+01:60", "+-1:30", ""] {
            assert_eq!(fields(946_684_800_000, invalid), None, "{invalid}");
        }
    }

    /// `TZ=<zone> node -e 'new Date("<local>").getTime()'`, Node 24.18.1.
    #[test]
    fn local_wall_clock_times_are_read_as_v8_reads_them() {
        use super::local_ms;
        let wall = |text: &str| chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").unwrap().and_utc().timestamp_millis();
        let ro_zone = single_icu_zone("ro-RO");
        let eastern = ro_zone.as_str();
        let new_york = "America/New_York";
        assert_eq!(local_ms(wall("2026-07-08 12:30"), eastern), Some(1_783_503_000_000));
        assert_eq!(local_ms(wall("2026-07-08 12:30"), new_york), Some(1_783_528_200_000));
        assert_eq!(local_ms(wall("1900-01-01 00:00"), eastern), Some(-2_208_995_064_000));
        // Spring gaps: 03:30 in Romania and 02:30 New York do not exist.
        assert_eq!(local_ms(wall("2026-03-29 03:30"), eastern), Some(1_774_747_800_000));
        assert_eq!(local_ms(wall("2026-03-08 02:30"), new_york), Some(1_772_955_000_000));
        // Autumn folds: 03:30 in Romania and 01:30 New York happen twice.
        assert_eq!(local_ms(wall("2026-10-25 03:30"), eastern), Some(1_792_888_200_000));
        assert_eq!(local_ms(wall("2026-11-01 01:30"), new_york), Some(1_793_511_000_000));
        assert_eq!(local_ms(wall("2026-07-08 12:30"), "UTC"), Some(1_783_513_800_000));
        assert_eq!(local_ms(wall("2026-07-08 12:30"), "Not/AZone"), Some(1_783_513_800_000));
        assert_eq!(local_ms(wall("2026-07-08 12:30"), ""), Some(1_783_513_800_000));
    }
}

//! Numeric calendar fields for native Profile projections, independent of ICU.
use chrono::{Datelike, FixedOffset, Timelike, Utc};
use chrono_tz::Tz;

/// Local calendar fields encoded in the projection's existing UTC-shaped wire
/// format. The trailing Z describes that wire shape, not the original instant.
pub fn fields(timestamp_ms: i64, zone: &str) -> Option<String> {
    let utc = chrono::DateTime::<Utc>::from_timestamp_millis(timestamp_ms)?;
    let local = if let Ok(zone) = zone.parse::<Tz>() {
        utc.with_timezone(&zone).naive_local()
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

#[cfg(test)]
mod tests {
    use super::fields;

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
}

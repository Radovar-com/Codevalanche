//! The runtime primitives Node's ICU and V8 supply to the kernel host on the
//! phase-2 routes, answered by the shell only inside a subset pinned against
//! that exact runtime (tests/fixtures/astra131/icu-vectors.json). Every
//! function returns `None` outside its subset, and the caller relays.
use serde_json::Value;
use std::cmp::Ordering;

/// The runtime the subset was pinned against; any other one relays.
pub const ICU_NODE: &str = "v24.18.1";
pub const ICU_VERSION: &str = "78.3";
pub const CLDR_VERSION: &str = "48.0";
pub const UNICODE_VERSION: &str = "17.0";

/// The resolved default collator locales whose order of printable ASCII is
/// root's (`sameAsRoot` with default options in the vectors). Danish, Thai,
/// Turkish, Czech, Slovak, Hungarian, Lithuanian, Estonian, Latvian,
/// Croatian, Bosnian, Welsh, Hawaiian and Azerbaijani tailor it and relay.
pub const COLLATION_LOCALES: [&str; 33] = [
    "en", "en-US", "de", "de-AT", "fr", "fr-CA", "es", "it", "pt", "ro", "ru", "ja", "ko", "zh",
    "zh-CN", "zh-Hans", "zh-Hant", "zh-TW", "ar", "ar-SA", "hi", "id", "id-ID", "vi", "nl", "pl",
    "sv", "fi", "uk", "el", "he", "sr", "kk",
];

/// Root primary order of printable ASCII: each letter stands for both cases,
/// every other character for itself. Uppercase sorts after lowercase only at
/// the tertiary level.
const PRIMARY_ORDER: &str =
    " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz";

/// `Intl.DateTimeFormat` switches to the Julian calendar before 1582-10-15.
const FIRST_GREGORIAN_YEAR: i64 = 1583;
const MS_PER_DAY: i64 = 86_400_000;

/// The published runtime is the one the vectors were generated with.
pub fn runtime_pinned(runtime: &Value) -> bool {
    runtime["node"] == ICU_NODE
        && runtime["icu"] == ICU_VERSION
        && runtime["cldr"] == CLDR_VERSION
        && runtime["unicode"] == UNICODE_VERSION
}

/// The process's default collator (`localeCompare` without arguments) orders
/// printable ASCII as root does.
pub fn collator_in_subset(collator: &Value) -> bool {
    collator["locale"]
        .as_str()
        .is_some_and(|locale| COLLATION_LOCALES.contains(&locale))
        && collator["usage"] == "sort"
        && collator["sensitivity"] == "variant"
        && collator["ignorePunctuation"] == false
        && collator["collation"] == "default"
        && collator["numeric"] == false
        && collator["caseFirst"] == "false"
}

/// `Date.parse(text)` as Node reads it: a date-time without an offset is
/// local time in `zone` (an IANA name; unknown is UTC). The exact UTC forms
/// take a fast path; everything else goes through V8's own grammar.
pub fn date_ms_in(text: &str, zone: &str) -> Option<i64> {
    utc_date_ms(text).or_else(|| {
        super::v8_date::parse(text, |wall| codevalanche_native_host::desktop_calendar::local_ms(wall, zone))
    })
}

/// The zone Node takes as local, from the environment it was started with:
/// `TZ` when it is set (a leading `:` as in POSIX is dropped; set but empty,
/// or unknown, is UTC), else the system's zone, else UTC.
pub fn local_zone(tz: Option<&str>) -> String {
    match tz {
        Some(zone) => zone.trim().trim_start_matches(':').to_owned(),
        None => iana_time_zone::get_timezone().ok().filter(|zone| !zone.is_empty()).unwrap_or_else(|| "UTC".into()),
    }
}

fn utc_date_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let number = |range: std::ops::Range<usize>| -> Option<i64> {
        let digits = bytes.get(range)?;
        digits.iter().all(u8::is_ascii_digit).then(|| {
            digits
                .iter()
                .fold(0, |value, digit| value * 10 + i64::from(digit - b'0'))
        })
    };
    if bytes.len() < 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let date = days_from_civil(year, month, day) * MS_PER_DAY;
    if bytes.len() == 10 {
        return Some(date);
    }
    let rest = &bytes[10..];
    if rest.first() != Some(&b'T') || rest.last() != Some(&b'Z') {
        return None;
    }
    let (hour, minute) = (number(11..13)?, number(14..16)?);
    if bytes[13] != b':' || hour > 23 || minute > 59 {
        return None;
    }
    let (second, millis) = match bytes.len() {
        17 => (0, 0),
        20 if bytes[16] == b':' => (number(17..19)?, 0),
        24 if bytes[16] == b':' && bytes[19] == b'.' => (number(17..19)?, number(20..23)?),
        _ => return None,
    };
    if second > 59 {
        return None;
    }
    Some(date + ((hour * 60 + minute) * 60 + second) * 1000 + millis)
}

/// `Date.prototype.toISOString`: four-digit years, else a signed six-digit
/// year; `None` past the time value's range, where it throws.
pub fn iso_string(ms: i64) -> Option<String> {
    if ms.abs() > 8_640_000_000_000_000 {
        return None;
    }
    let (year, month, day) = civil_from_days(ms.div_euclid(MS_PER_DAY));
    let year = match year {
        0..=9999 => format!("{year:04}"),
        _ if year < 0 => format!("-{:06}", -year),
        _ => format!("+{year:06}"),
    };
    let time = ms.rem_euclid(MS_PER_DAY);
    Some(format!(
        "{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        time / 3_600_000,
        time / 60_000 % 60,
        time / 1000 % 60,
        time % 1000
    ))
}

/// The fixed UTC offset, in minutes, of a time zone ICU accepts and never
/// shifts: the UTC spellings and `±HH:MM` offsets. Every IANA region relays.
pub fn time_zone_offset(zone: &str) -> Option<i64> {
    if matches!(zone, "UTC" | "Etc/UTC" | "GMT" | "Etc/GMT") {
        return Some(0);
    }
    let bytes = zone.as_bytes();
    let sign = match bytes.first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    if bytes.len() != 6
        || bytes[3] != b':'
        || !bytes[1..3]
            .iter()
            .chain(&bytes[4..])
            .all(u8::is_ascii_digit)
    {
        return None;
    }
    let digits = |at: usize| i64::from(bytes[at] - b'0') * 10 + i64::from(bytes[at + 1] - b'0');
    let (hours, minutes) = (digits(1), digits(4));
    (hours <= 23 && minutes <= 59).then_some(sign * (hours * 60 + minutes))
}

/// The Profile route's calendar primitive: the `en-US`, `h23` calendar fields
/// of `new Date(timestamp)` at a fixed offset, as `YYYY-MM-DDTHH:mm:ss.000Z`.
pub fn calendar(timestamp: &str, offset_minutes: i64) -> Option<String> {
    let local = date_ms_in(timestamp, "UTC")? + offset_minutes * 60_000;
    let (year, month, day) = civil_from_days(local.div_euclid(MS_PER_DAY));
    if !(FIRST_GREGORIAN_YEAR..=9999).contains(&year) {
        return None;
    }
    let time = local.rem_euclid(MS_PER_DAY);
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
        time / 3_600_000,
        time / 60_000 % 60,
        time / 1000 % 60
    ))
}

/// `usageCollationGroups`: the values in `localeCompare` order, equal ones
/// grouped. Only printable ASCII is ordered here.
pub fn collation_groups(values: &[String]) -> Option<Vec<Vec<String>>> {
    let mut keys = Vec::with_capacity(values.len());
    for value in values {
        keys.push((collation_key(value)?, value));
    }
    // Array.prototype.sort is stable, and so is this.
    keys.sort_by(|(a, _), (b, _)| compare_keys(a, b));
    let mut groups: Vec<(Vec<(u8, bool)>, Vec<String>)> = Vec::new();
    for (key, value) in keys {
        match groups.last_mut() {
            Some((first, group)) if compare_keys(first, &key) == Ordering::Equal => {
                group.push(value.clone())
            }
            _ => groups.push((key, vec![value.clone()])),
        }
    }
    Some(groups.into_iter().map(|(_, group)| group).collect())
}

/// The order the shell answers in where no Node is left to agree with: root's
/// for printable ASCII, every other character after it by code point. It
/// ignores the Windows region and never refuses, so neither the region nor an
/// accented name can take a list away. Equal values share a group.
pub fn shell_order_groups(mut values: Vec<String>) -> Vec<Vec<String>> {
    values.sort_by_cached_key(|value| shell_order_key(value));
    values.chunk_by(|a, b| a == b).map(<[String]>::to_vec).collect()
}

fn shell_order_key(value: &str) -> (Vec<u32>, Vec<bool>) {
    value
        .chars()
        .map(|character| {
            let lower = character.to_ascii_lowercase();
            let primary = PRIMARY_ORDER
                .chars()
                .position(|primary| primary == lower)
                .map_or(0x80 + character as u32, |rank| rank as u32);
            (primary, character.is_ascii_uppercase())
        })
        .unzip()
}

/// `localeCompare` between two printable ASCII strings.
pub fn compare(a: &str, b: &str) -> Option<Ordering> {
    Some(compare_keys(&collation_key(a)?, &collation_key(b)?))
}

/// One collation element per character: its primary rank and whether it is
/// an uppercase letter (the only tertiary difference in printable ASCII).
fn collation_key(value: &str) -> Option<Vec<(u8, bool)>> {
    value
        .bytes()
        .map(|byte| {
            let rank = PRIMARY_ORDER
                .bytes()
                .position(|primary| primary == byte.to_ascii_lowercase())?;
            Some((rank as u8, byte.is_ascii_uppercase()))
        })
        .collect()
}

fn compare_keys(a: &[(u8, bool)], b: &[(u8, bool)]) -> Ordering {
    let primary = |key: &[(u8, bool)]| key.iter().map(|(rank, _)| *rank).collect::<Vec<_>>();
    primary(a).cmp(&primary(b)).then_with(|| {
        a.iter()
            .map(|(_, upper)| *upper)
            .cmp(b.iter().map(|(_, upper)| *upper))
    })
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let days = days + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    (year_of_era + era * 400 + i64::from(month <= 2), month, day)
}

#[cfg(test)]
mod native_timestamp_tests {
    include!("../../../../../tests/_helpers/single_icu_zone.rs");
    use super::date_ms_in;

    /// The vectors were taken with Node in UTC.
    fn date_ms(text: &str) -> Option<i64> {
        date_ms_in(text, "UTC")
    }

    /// `TZ=<zone> node -e 'new Date("<input>").getTime()'`, Node 24.18.1 on
    /// Linux: a date-time without an offset is local time, an ISO date alone
    /// and anything with an offset is not.
    #[test]
    fn a_date_without_an_offset_is_local_time_in_two_zones_and_across_dst() {
        let zone_name = single_icu_zone("ro-RO");
        let eastern = zone_name.as_str();
        for (zone, input, node) in [
            (eastern, "2026-07-08 12:30:00", 1_783_503_000_000),
            (eastern, "2026-07-08T12:30:00", 1_783_503_000_000),
            (eastern, "2026-07-08 12:30", 1_783_503_000_000),
            (eastern, "Jul 8 2026", 1_783_458_000_000),
            (eastern, "0000-01-01 12:30:00", 946_722_600_000),
            (eastern, "2026-07-08T24:00:00", 1_783_544_400_000),
            (eastern, "1900-01-01T00:00:00", -2_208_995_064_000),
            ("America/New_York", "2026-07-08 12:30:00", 1_783_528_200_000),
            ("America/New_York", "2026-07-08T12:30:00", 1_783_528_200_000),
            ("America/New_York", "Jul 8 2026", 1_783_483_200_000),
            ("America/New_York", "0000-01-01 12:30:00", 946_747_800_000),
            ("America/New_York", "2026-07-08T24:00:00", 1_783_569_600_000),
            ("America/New_York", "1900-01-01T00:00:00", -2_208_970_800_000),
            // Spring gap: the skipped hour is read with the offset before it.
            (eastern, "2026-03-29 03:30:00", 1_774_747_800_000),
            (eastern, "2026-03-29T03:30:00", 1_774_747_800_000),
            ("America/New_York", "2026-03-08 02:30:00", 1_772_955_000_000),
            ("America/New_York", "2026-03-08T02:30:00", 1_772_955_000_000),
            // Autumn fold: the repeated hour is the earlier one.
            (eastern, "2026-10-25 03:30:00", 1_792_888_200_000),
            (eastern, "2026-10-25T03:30:00", 1_792_888_200_000),
            ("America/New_York", "2026-11-01 01:30:00", 1_793_511_000_000),
            ("America/New_York", "2026-11-01T01:30:00", 1_793_511_000_000),
            // Not local: an ISO date alone, and an explicit offset.
            (eastern, "2026-07-08", 1_783_468_800_000),
            ("America/New_York", "2026-07-08", 1_783_468_800_000),
            (eastern, "2026-07", 1_782_864_000_000),
            ("America/New_York", "2026", 1_767_225_600_000),
            (eastern, "2026-07-08T12:30:00Z", 1_783_513_800_000),
            ("America/New_York", "2026-07-08T12:30:00Z", 1_783_513_800_000),
        ] {
            assert_eq!(date_ms_in(input, zone), Some(node), "{zone} {input}");
        }
        // V8's legacy forms, Romanian local time.
        for (input, node) in [
            ("Jul 8 2026 12:30:00 PM", Some(1_783_503_000_000)),
            ("7/8/2026", Some(1_783_458_000_000)),
            ("8 Jul 26 12:30:00", Some(1_783_503_000_000)),
            ("July_8 2026", Some(1_783_458_000_000)),
            ("Feb 30 2026", Some(1_772_402_400_000)),
            ("2026-07-08 12:30:00.123", Some(1_783_503_000_123)),
            ("2026-07-08 12:30:00 GMT", Some(1_783_513_800_000)),
            ("2026-07-08 12:30:00 +0200", Some(1_783_506_600_000)),
            ("Jul 8 2026 12:30:00 EST", Some(1_783_531_800_000)),
            ("Wed Jul 08 2026 12:30:00 GMT+0300 (Eastern European Summer Time)", Some(1_783_503_000_000)),
            ("Jul 8 2026 24:00:00", Some(1_783_544_400_000)),
            ("2026-07-08 24:00:01", None),
            ("2026-07-08 12:30:00 +99:99", None),
            ("13/8/2026", None),
            ("garbage", None),
        ] {
            assert_eq!(date_ms_in(input, eastern), node, "{input}");
        }
    }

    /// Node takes `TZ` as it is set (`TZ=:Area/City` is that zone;
    /// an empty or unknown one is UTC); only an unset one is the system's.
    #[test]
    fn the_local_zone_is_tz_as_node_reads_it() {
        use super::local_zone;
        let eastern = single_icu_zone("ro-RO");
        assert_eq!(local_zone(Some(&format!(":{eastern}"))), eastern);
        assert_eq!(local_zone(Some("America/New_York")), "America/New_York");
        for zone in ["", "Not/AZone"] {
            assert_eq!(date_ms_in("2026-07-08 12:30:00", &local_zone(Some(zone))), Some(1_783_513_800_000), "{zone:?}");
        }
        assert!(!local_zone(None).is_empty());
    }

    #[test]
    fn installer_precision_and_offsets_preserve_millisecond_dates() {
        for input in [
            "2000-01-01T00:00:00.123456Z",
            "2000-01-01T00:00:00.1234567Z",
            "2000-01-01T02:00:00.1234567+02:00",
            "2000-01-01t00:00:00.1234567z",
        ] {
            assert_eq!(date_ms(input), Some(946_684_800_123), "{input}");
        }
        assert_eq!(date_ms("2000-01-01T00:00:00.9999999Z"), Some(946_684_800_999));
        assert_eq!(date_ms("1969-12-31T23:59:59.9999999Z"), Some(-1));
        assert_eq!(date_ms("Jan 1 2000"), Some(946_684_800_000));
        assert_eq!(date_ms("2000-02-31T00:00:00Z"), Some(951_955_200_000));
        assert_eq!(date_ms("2000-01-01T24:00:00Z"), Some(946_771_200_000));
    }

    #[test]
    fn a_two_digit_year_without_the_iso_t_is_read_as_node_reads_it() {
        // Node 24.18.1: Date.parse of these inputs (tests/fixtures/astra131/icu-vectors.json).
        assert_eq!(date_ms("0000-01-01 12:30:00Z"), Some(946_729_800_000));
        assert_eq!(date_ms("0000-12-31 12:30:00Z"), Some(978_265_800_000));
        assert_eq!(date_ms("0000-01-28T12:30:00Z"), Some(-62_164_841_400_000));
    }

    #[test]
    fn invalid_dates_and_leap_seconds_are_not_admitted_as_audit_dates() {
        for input in ["garbage", "2000-02-32T00:00:00.1234567Z", "2000-01-01T25:00:00.1234567Z", "2000-01-01T00:00:60.1234567Z", "2000-01-01T00:00:00.1234567+25:00"] {
            assert_eq!(date_ms(input), None, "{input}");
        }
    }
}

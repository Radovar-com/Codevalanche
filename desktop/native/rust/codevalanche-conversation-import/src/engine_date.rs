//! Normalized source dates use ECMAScript's full ±8.64e15 millisecond range,
//! which extends past chrono's representable calendar. Retain chrono's RFC3339
//! handling for ordinary offsets and handle expanded UTC ISO years directly.
pub(super) fn parse_date_ms(value: &str) -> Option<i64> {
    if let Ok(date) = chrono::DateTime::parse_from_rfc3339(value) {
        return Some(date.timestamp_millis());
    }
    let bytes = value.as_bytes();
    if bytes.first() != Some(&b'+') && bytes.first() != Some(&b'-') {
        return None;
    }
    if bytes.get(7) != Some(&b'-')
        || bytes.get(10) != Some(&b'-')
        || bytes.get(13) != Some(&b'T')
        || bytes.get(16) != Some(&b':')
        || bytes.get(19) != Some(&b':')
    {
        return None;
    }
    let mut year = decimal(bytes.get(1..7)?)?;
    if bytes[0] == b'-' {
        if year == 0 {
            return None;
        }
        year = -year;
    }
    let month = decimal(bytes.get(8..10)?)?;
    let day = decimal(bytes.get(11..13)?)?;
    let hour = decimal(bytes.get(14..16)?)?;
    let minute = decimal(bytes.get(17..19)?)?;
    let second = decimal(bytes.get(20..22)?)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 24
        || minute > 59
        || second > 59
    {
        return None;
    }
    let tail = value.get(22..)?;
    let fraction = if tail == "Z" {
        ""
    } else {
        tail.strip_prefix('.')?.strip_suffix('Z')?
    };
    if !fraction.bytes().all(|b| b.is_ascii_digit()) || (tail != "Z" && fraction.is_empty()) {
        return None;
    }
    let millis = fraction
        .bytes()
        .take(3)
        .chain(std::iter::repeat(b'0'))
        .take(3)
        .fold(0i64, |n, b| n * 10 + (b - b'0') as i64);
    if hour == 24 && (minute != 0 || second != 0 || millis != 0) {
        return None;
    }
    let adjusted = year - i64::from(month <= 2);
    let era = adjusted.div_euclid(400);
    let year_of_era = adjusted - era * 400;
    let shifted_month = month + if month > 2 { -3 } else { 9 };
    let day_of_year = (153 * shifted_month + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146097 + day_of_era - 719468;
    let result = days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1_000 + millis;
    (result.abs() <= 8_640_000_000_000_000).then_some(result)
}
fn decimal(bytes: &[u8]) -> Option<i64> {
    if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    Some(bytes.iter().fold(0, |n, b| n * 10 + (b - b'0') as i64))
}

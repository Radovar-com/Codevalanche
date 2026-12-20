use chrono::{DateTime, Duration, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};

// Persisted timestamps are retained verbatim, just as the previous store did.
// Parsing exists only to validate and sort. ISO dates without a time are UTC;
// legacy human dates and ISO local times use the host timezone (Date.parse).
pub(crate) fn timestamp(text: &str) -> Option<i64> {
    if let Ok(date) = DateTime::parse_from_rfc3339(text) {
        return Some(date.timestamp_millis());
    }
    if let Ok(date) = DateTime::parse_from_rfc2822(text) {
        return Some(date.timestamp_millis());
    }
    let s = text.trim();
    // V8 accepts calendar overflow through day 31, and missing month/day.
    if let Some(date) = iso_date(s) {
        return Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
    }
    for format in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(date) = NaiveDateTime::parse_from_str(s, format) {
            return local_millis(date);
        }
    }
    for format in [
        "%m/%d/%Y",
        "%Y/%m/%d",
        "%B %d, %Y",
        "%b %d, %Y",
        "%B %d %Y",
        "%b %d %Y",
        "%m-%d-%Y",
        "%m/%d/%y",
    ] {
        if let Ok(date) = NaiveDate::parse_from_str(s, format) {
            return local_millis(date.and_hms_opt(0, 0, 0)?);
        }
    }
    // The old reader accepts V8's numeric legacy month / two digit year forms.
    if s.len() <= 2 && !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
        let n = s.parse::<u32>().ok()?;
        let (year, month) = match n {
            0 => (2000, 1),
            1..=12 => (2001, n),
            50..=99 => (1900 + n as i32, 1),
            32..=49 => (2000 + n as i32, 1),
            _ => return None,
        };
        return local_millis(NaiveDate::from_ymd_opt(year, month, 1)?.and_hms_opt(0, 0, 0)?);
    }
    None
}
fn local_millis(date: NaiveDateTime) -> Option<i64> {
    Local
        .from_local_datetime(&date)
        .earliest()
        .map(|d| d.timestamp_millis())
        .or_else(|| {
            // A skipped wall clock time moves forward across the DST gap, as Date does.
            let before = Local
                .from_local_datetime(&(date - Duration::hours(3)))
                .earliest()?;
            Some(
                (date.and_utc().timestamp() - i64::from(before.offset().local_minus_utc())) * 1000
                    + i64::from(date.and_utc().timestamp_subsec_millis()),
            )
        })
}
fn iso_date(s: &str) -> Option<NaiveDate> {
    let mut split = s.split('-');
    let year = split.next()?;
    if year.len() != 4 || !year.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let month = split.next().unwrap_or("01");
    let day = split.next().unwrap_or("01");
    if split.next().is_some() || month.len() != 2 || day.len() != 2 {
        return None;
    }
    let year = year.parse().ok()?;
    let month = month.parse().ok()?;
    let day = day.parse::<u32>().ok()?;
    if !(1..=31).contains(&day) {
        return None;
    }
    NaiveDate::from_ymd_opt(year, month, 1)?.checked_add_signed(Duration::days(i64::from(day - 1)))
}
pub(crate) fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

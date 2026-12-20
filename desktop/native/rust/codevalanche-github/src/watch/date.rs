//! Date validity for the watch document boundary. ISO dates intentionally allow
//! day 29..31 to overflow short months, matching JavaScript Date.parse rather
//! than chrono's stricter calendar parser. No timestamp is changed on read.
use regex::Regex;
use std::sync::OnceLock;

pub(super) fn valid_date(raw: &str) -> bool {
    let value = super::js_trim(raw);
    if value.is_empty() {
        return false;
    }
    static ISO: OnceLock<Regex> = OnceLock::new();
    let iso=ISO.get_or_init(||Regex::new(r"(?i)^([+-][0-9]{6}|[0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:?[0-9]{2})?)?$").unwrap());
    if let Some(parts) = iso.captures(value) {
        if parts.get(4).is_some() && value != raw {
            return false;
        }
        if &parts[1] == "-000000" {
            return false;
        }
        let number = |index, default| {
            parts
                .get(index)
                .and_then(|v| v.as_str().parse::<i64>().ok())
                .unwrap_or(default)
        };
        let (year, month, day, hour, minute, second) = (
            number(1, 0),
            number(2, 1),
            number(3, 1),
            number(4, 0),
            number(5, 0),
            number(6, 0),
        );
        let millis = parts
            .get(7)
            .map(|part| {
                format!("{:0<3}", part.as_str().chars().take(3).collect::<String>())
                    .parse::<i64>()
                    .unwrap_or(0)
            })
            .unwrap_or(0);
        let offset = match parts.get(8).map(|p| p.as_str()) {
            None | Some("Z") | Some("z") => 0,
            Some(zone) => {
                let digits = zone[1..].replace(':', "");
                let hours = digits[..2].parse::<i64>().unwrap();
                let minutes = digits[2..].parse::<i64>().unwrap();
                if hours > 23 || minutes > 59 {
                    return false;
                }
                (hours * 60 + minutes) * if zone.starts_with('-') { -1 } else { 1 }
            }
        };
        return valid_components(year, month, day, hour, minute, second, millis, offset);
    }
    // A malformed ISO time cannot fall back to the legacy date parser.
    if value.as_bytes().windows(3).any(|part| {
        part[0].is_ascii_digit() && matches!(part[1], b'T' | b't') && part[2].is_ascii_digit()
    }) {
        return false;
    }
    legacy(value)
}

fn valid_components(
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
    millis: i64,
    offset: i64,
) -> bool {
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=24).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
        || (hour == 24 && (minute != 0 || second != 0 || millis != 0))
        || !(-271821..=275760).contains(&year)
    {
        return false;
    }
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let adjusted_month = month + if month > 2 { -3 } else { 9 };
    let days =
        era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + (153 * adjusted_month + 2) / 5 + day
            - 1
            - 719468;
    let timestamp = days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1000 + millis
        - offset * 60_000;
    timestamp.abs() <= 8_640_000_000_000_000
}

fn legacy(raw: &str) -> bool {
    let mut value = String::new();
    let mut depth = 0;
    for ch in raw.chars() {
        match ch {
            '(' => depth += 1,
            ')' => {
                if depth == 0 {
                    return false;
                }
                depth -= 1;
            }
            _ if depth == 0 => value.push(ch),
            _ => {}
        }
    }
    if depth != 0 {
        return false;
    }
    value = value.to_ascii_lowercase();
    let mut offset = 0;
    let mut hour = 0;
    let mut minute = 0;
    let mut second = 0;
    let mut millis = 0;
    static ZONE: OnceLock<Regex> = OnceLock::new();
    let zone = ZONE
        .get_or_init(|| Regex::new(r"(?:gmt|utc)?([+-])([0-9]{1,2})(?::?([0-9]{2}))\s*$").unwrap());
    if let Some(parts) = zone.captures(&value) {
        let hours = parts[2].parse::<i64>().unwrap();
        let minutes = parts[3].parse::<i64>().unwrap();
        if hours > 23 || minutes > 59 {
            return false;
        }
        offset = (hours * 60 + minutes) * if &parts[1] == "-" { -1 } else { 1 };
        value.replace_range(parts.get(0).unwrap().range(), "");
    }
    static TIME: OnceLock<Regex> = OnceLock::new();
    let time = TIME.get_or_init(|| {
        Regex::new(r"\b([0-9]{1,2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?\s*(am|pm)?").unwrap()
    });
    if let Some(parts) = time.captures(&value) {
        hour = parts[1].parse::<i64>().unwrap();
        minute = parts[2].parse::<i64>().unwrap();
        second = parts
            .get(3)
            .map(|p| p.as_str().parse::<i64>().unwrap())
            .unwrap_or(0);
        millis = parts
            .get(4)
            .map(|p| {
                format!("{:0<3}", p.as_str().chars().take(3).collect::<String>())
                    .parse::<i64>()
                    .unwrap()
            })
            .unwrap_or(0);
        if let Some(period) = parts.get(5) {
            if !(1..=12).contains(&hour) {
                return false;
            }
            hour %= 12;
            if period.as_str() == "pm" {
                hour += 12;
            }
        }
        value.replace_range(parts.get(0).unwrap().range(), "");
    }
    let mut numbers = Vec::<i64>::new();
    let mut month = None;
    let mut after_number = false;
    let tokens = value
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty());
    for token in tokens {
        if token.bytes().all(|ch| ch.is_ascii_digit()) {
            let Ok(number) = token.parse::<i64>() else {
                return false;
            };
            numbers.push(number);
            after_number = true;
            continue;
        }
        if !token.bytes().all(|ch| ch.is_ascii_alphabetic()) {
            return false;
        }
        let prefix = token.get(..3).unwrap_or(token);
        if let Some(index) = [
            "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
        ]
        .iter()
        .position(|candidate| *candidate == prefix)
        {
            if month.is_some() {
                return false;
            }
            month = Some(index as i64 + 1);
        } else if ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].contains(&prefix)
            || ["gmt", "utc", "z"].contains(&token)
        {
        } else if let Some(index) = ["est", "edt", "cst", "cdt", "mst", "mdt", "pst", "pdt"]
            .iter()
            .position(|candidate| *candidate == token)
        {
            offset = [-300, -240, -360, -300, -420, -360, -480, -420][index];
        } else if after_number {
            return false;
        }
    }
    if numbers.is_empty() || numbers.len() > 3 {
        return false;
    }
    let year_month_day = if let Some(month) = month {
        match numbers.as_slice() {
            [single] if *single > 31 => (*single, month, 1),
            [single] => (2001, month, *single),
            [first, second] if *first > 31 => (*first, month, *second),
            [first, second] => (*second, month, *first),
            _ => return false,
        }
    } else {
        match numbers.as_slice() {
            [single] if *single == 0 => (2000, 1, 1),
            [single] if *single <= 12 => (2001, *single, 1),
            [single] if *single >= 32 => (*single, 1, 1),
            [first, second] if *first > 31 || *first == 0 => (*first, *second, 1),
            [first, second] => (2001, *first, *second),
            [first, second, third] if *first > 31 || *first == 0 => (*first, *second, *third),
            [first, second, third] => (*third, *first, *second),
            _ => return false,
        }
    };
    let (mut year, month, day) = year_month_day;
    if (0..=49).contains(&year) {
        year += 2000;
    } else if (50..=99).contains(&year) {
        year += 1900;
    }
    valid_components(year, month, day, hour, minute, second, millis, offset)
}

//! ECMAScript string, number and date semantics the steps owners rely on.
//!
//! The Node owners measure, cut and trim strings in UTF-16 code units. A cut
//! through a surrogate pair leaves a lone surrogate, which `JSON.stringify`
//! writes as a `\udXXX` escape. Rust strings cannot hold one, so a lone
//! surrogate is carried as one supplementary private-use character
//! (`U+F0000 + (unit - 0xD800)`), counted here as ONE unit, and written back
//! as the escape when the answer is encoded (`encode_lone_surrogates`).
use serde_json::{Map, Value};

const LONE_BASE: u32 = 0xF0000;

pub(crate) fn lone(c: char) -> Option<u16> {
    let v = c as u32;
    (LONE_BASE..LONE_BASE + 0x800)
        .contains(&v)
        .then(|| (v - LONE_BASE + 0xD800) as u16)
}
fn lone_char(unit: u16) -> char {
    char::from_u32(LONE_BASE + (unit as u32 - 0xD800)).unwrap()
}
/// UTF-16 units of one character, a carried lone surrogate being one.
pub(crate) fn units(c: char) -> usize {
    if lone(c).is_some() {
        1
    } else {
        c.len_utf16()
    }
}
/// `string.length`.
pub(crate) fn ulen(s: &str) -> usize {
    s.chars().map(units).sum()
}
/// The UTF-16 units of a string, lone surrogates restored.
pub(crate) fn to_units(s: &str) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    let mut buf = [0u16; 2];
    for c in s.chars() {
        if let Some(u) = lone(c) {
            out.push(u)
        } else {
            out.extend_from_slice(c.encode_utf16(&mut buf))
        }
    }
    out
}
/// Units back to a string; a lone surrogate becomes its carried character.
pub(crate) fn from_units(units: &[u16]) -> String {
    char::decode_utf16(units.iter().copied())
        .map(|r| r.unwrap_or_else(|e| lone_char(e.unpaired_surrogate())))
        .collect()
}
/// `string.slice(start, end)` with non-negative, clamped indices.
pub(crate) fn uslice(s: &str, start: usize, end: usize) -> String {
    // Fast path: nothing but BMP characters below the cut.
    let u = to_units(s);
    let end = end.min(u.len());
    let start = start.min(end);
    from_units(&u[start..end])
}
/// `string.slice(0, n)`.
pub(crate) fn uprefix(s: &str, n: usize) -> String {
    let mut count = 0;
    for (i, c) in s.char_indices() {
        let w = units(c);
        if count + w > n {
            if count < n {
                // A cut through a pair keeps its high half.
                let mut buf = [0u16; 2];
                let high = c.encode_utf16(&mut buf)[0];
                return format!("{}{}", &s[..i], lone_char(high));
            }
            return s[..i].to_string();
        }
        count += w;
    }
    s.to_string()
}
/// ECMAScript WhiteSpace and LineTerminator (`\s`, `trim`).
pub(crate) fn is_ws(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}
/// The `\s` class body for the regex crate.
pub(crate) const WS: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";
/// Characters `.` does not match (no `s` flag).
pub(crate) const LT: &str = r"\n\r\x{2028}\x{2029}";
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(is_ws)
}
pub(crate) fn trim_end(s: &str) -> &str {
    s.trim_end_matches(is_ws)
}
/// `text.replace(/\s+/g, " ")`.
pub(crate) fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_ws = false;
    for c in s.chars() {
        if is_ws(c) {
            if !in_ws {
                out.push(' ');
            }
            in_ws = true;
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    out
}
/// `bound`: `text.length > limit ? text.slice(0, limit - 1).trimEnd() + "…" : text`.
pub(crate) fn bound_ellipsis(text: &str, limit: usize) -> String {
    if ulen(text) > limit {
        format!("{}…", trim_end(&uprefix(text, limit.saturating_sub(1))))
    } else {
        text.to_string()
    }
}

// ── values ────────────────────────────────────────────────────────────────

/// `typeof v === "string" ? v.trim() : ""`.
pub(crate) fn read_string(v: &Value) -> String {
    v.as_str().map(|s| trim(s).to_string()).unwrap_or_default()
}
pub(crate) fn finite(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite())
}
/// `Number.isInteger(v)`.
pub(crate) fn integer(v: &Value) -> Option<f64> {
    finite(v).filter(|n| n.fract() == 0.0)
}
/// `typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null`.
pub(crate) fn count(v: &Value) -> Option<f64> {
    finite(v).filter(|n| *n >= 0.0).map(f64::round)
}
/// `Number.isSafeInteger(v)`.
pub(crate) fn safe_integer(v: &Value) -> Option<f64> {
    integer(v).filter(|n| n.abs() <= 9007199254740991.0)
}
pub(crate) fn num(n: f64) -> Value {
    serde_json::Number::from_f64(n)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}
/// `JSON.parse(text)` when the result is an object.
pub(crate) fn parse_record(text: &str) -> Option<Value> {
    parse(text).filter(|v| v.is_object())
}
pub(crate) fn parse(text: &str) -> Option<Value> {
    match serde_json::from_str::<Value>(text) {
        Ok(v) => Some(v),
        // `JSON.parse` keeps a lone surrogate escape; serde refuses it.
        Err(_) if text.contains("\\u") => serde_json::from_str::<Value>(&carry_lone_escapes(text)?).ok(),
        Err(_) => None,
    }
}
/// A JSON text whose lone `\udXXX` escapes inside strings are written as the
/// carried lone-surrogate characters (raw characters are valid in a JSON string).
fn carry_lone_escapes(text: &str) -> Option<String> {
    let c: Vec<char> = text.chars().collect();
    let hex = |i: usize| -> Option<u16> {
        if i + 4 > c.len() {
            return None;
        }
        u16::from_str_radix(&c[i..i + 4].iter().collect::<String>(), 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut in_string = false;
    let mut i = 0;
    let mut changed = false;
    while i < c.len() {
        let ch = c[i];
        if !in_string {
            if ch == '"' {
                in_string = true;
            }
            out.push(ch);
            i += 1;
            continue;
        }
        if ch == '"' {
            in_string = false;
            out.push(ch);
            i += 1;
            continue;
        }
        if ch == '\\' && i + 1 < c.len() {
            if c[i + 1] == 'u' {
                if let Some(unit) = hex(i + 2) {
                    if (0xD800..0xDC00).contains(&unit) {
                        let low = (i + 7 < c.len() && c[i + 6] == '\\' && c[i + 7] == 'u')
                            .then(|| hex(i + 8))
                            .flatten()
                            .filter(|u| (0xDC00..0xE000).contains(u));
                        if low.is_some() {
                            out.extend(&c[i..i + 12]);
                            i += 12;
                            continue;
                        }
                    }
                    if (0xD800..0xE000).contains(&unit) {
                        out.push(lone_char(unit));
                        changed = true;
                        i += 6;
                        continue;
                    }
                }
            }
            out.push(ch);
            out.push(c[i + 1]);
            i += 2;
            continue;
        }
        out.push(ch);
        i += 1;
    }
    changed.then_some(out)
}
/// `JSON.stringify(value)`.
pub(crate) fn stringify(v: &Value) -> String {
    codevalanche_projects::fs::json_stringify(v, false)
}
/// `Object.entries(record)` order: array-index keys ascending, then the rest in insertion order.
pub(crate) fn entries(m: &Map<String, Value>) -> Vec<(&String, &Value)> {
    fn index(key: &str) -> Option<u32> {
        let n = key.parse::<u32>().ok()?;
        (n < u32::MAX && n.to_string() == key).then_some(n)
    }
    let mut numeric: Vec<_> = m
        .iter()
        .filter_map(|(k, v)| index(k).map(|n| (n, k, v)))
        .collect();
    numeric.sort_by_key(|(n, _, _)| *n);
    numeric
        .into_iter()
        .map(|(_, k, v)| (k, v))
        .chain(m.iter().filter(|(k, _)| index(k).is_none()))
        .collect()
}
/// Writes every carried lone surrogate of an encoded JSON text as `JSON.stringify` does.
pub(crate) fn encode_lone_surrogates(json: String) -> String {
    if !json.chars().any(|c| lone(c).is_some()) {
        return json;
    }
    let mut out = String::with_capacity(json.len());
    for c in json.chars() {
        match lone(c) {
            Some(u) => out.push_str(&format!("\\u{u:04x}")),
            None => out.push(c),
        }
    }
    out
}

// ── dates ─────────────────────────────────────────────────────────────────

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}
fn days_in_month(y: i64, m: i64) -> i64 {
    match m {
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}
/// `Date.parse(value)` for the ECMAScript date-time string format (what every
/// journal and harness timestamp is), and RFC 2822 through V8's fallback.
/// A date-time without an offset is read as UTC (the desktop journal's own
/// clock is always UTC; V8 would use the local zone). `None` is NaN.
pub(crate) fn date_parse(s: &str) -> Option<f64> {
    if let Some(ms) = iso_parse(s) {
        return Some(ms);
    }
    let t = trim(s);
    chrono::DateTime::parse_from_rfc2822(t)
        .ok()
        .map(|d| d.timestamp_millis() as f64)
        .filter(|ms| ms.abs() <= 8.64e15)
}
fn iso_parse(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    let mut i = 0;
    let digits = |i: &mut usize, n: usize| -> Option<i64> {
        if *i + n > b.len() || !b[*i..*i + n].iter().all(u8::is_ascii_digit) {
            return None;
        }
        let v = std::str::from_utf8(&b[*i..*i + n]).ok()?.parse().ok()?;
        *i += n;
        Some(v)
    };
    let year = if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        let neg = b[i] == b'-';
        i += 1;
        let y = digits(&mut i, 6)?;
        if neg && y == 0 {
            return None;
        }
        if neg {
            -y
        } else {
            y
        }
    } else {
        digits(&mut i, 4)?
    };
    let mut month = 1;
    let mut day = 1;
    if i < b.len() && b[i] == b'-' {
        i += 1;
        month = digits(&mut i, 2)?;
        if i < b.len() && b[i] == b'-' {
            i += 1;
            day = digits(&mut i, 2)?;
        }
    }
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let (mut h, mut mi, mut sec, mut ms) = (0, 0, 0, 0.0);
    let mut offset_min = 0i64;
    if i < b.len() && (b[i] == b'T' || b[i] == b't') {
        i += 1;
        h = digits(&mut i, 2)?;
        if i >= b.len() || b[i] != b':' {
            return None;
        }
        i += 1;
        mi = digits(&mut i, 2)?;
        if i < b.len() && b[i] == b':' {
            i += 1;
            sec = digits(&mut i, 2)?;
            if i < b.len() && b[i] == b'.' {
                i += 1;
                let start = i;
                while i < b.len() && b[i].is_ascii_digit() {
                    i += 1;
                }
                if i == start {
                    return None;
                }
                let frac = &s[start..i];
                let three: String = frac.chars().chain("000".chars()).take(3).collect();
                ms = three.parse::<f64>().ok()?;
            }
        }
        if h > 24 || mi > 59 || sec > 59 || (h == 24 && (mi > 0 || sec > 0 || ms > 0.0)) {
            return None;
        }
        if i < b.len() {
            match b[i] {
                b'Z' | b'z' => i += 1,
                b'+' | b'-' => {
                    let sign = if b[i] == b'-' { -1 } else { 1 };
                    i += 1;
                    let oh = digits(&mut i, 2)?;
                    if i >= b.len() || b[i] != b':' {
                        return None;
                    }
                    i += 1;
                    let om = digits(&mut i, 2)?;
                    if oh > 23 || om > 59 {
                        return None;
                    }
                    offset_min = sign * (oh * 60 + om);
                }
                _ => return None,
            }
        }
    }
    if i != b.len() {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let t = (days * 86_400_000 + h * 3_600_000 + mi * 60_000 + sec * 1000 - offset_min * 60_000)
        as f64
        + ms;
    (t.abs() <= 8.64e15).then_some(t)
}
/// `new Date(ms).toISOString()`; Err is the RangeError's message.
pub(crate) fn iso(ms: f64) -> Result<String, String> {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return Err("Invalid time value".into());
    }
    let t = ms.trunc() as i64;
    let days = t.div_euclid(86_400_000);
    let rem = t.rem_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    let year = if (0..=9999).contains(&y) {
        format!("{y:04}")
    } else if y < 0 {
        format!("-{:06}", -y)
    } else {
        format!("+{y:06}")
    };
    Ok(format!(
        "{year}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000
    ))
}
/// `readTimestampMs`: `Date.parse` of a non-empty string, else null.
pub(crate) fn timestamp_ms(v: &Value) -> Option<f64> {
    v.as_str().filter(|s| !s.is_empty()).and_then(date_parse)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn units_and_dates() {
        assert_eq!(ulen("a😀b"), 4);
        let cut = uprefix("a😀b", 2);
        assert_eq!(ulen(&cut), 2);
        assert_eq!(encode_lone_surrogates(stringify(&Value::String(cut))), "\"a\\ud83d\"");
        assert_eq!(date_parse("2026-10-29T09:00:00.000Z"), Some(1793264400000.0));
        assert_eq!(iso(1793264400000.0).unwrap(), "2026-10-29T09:00:00.000Z");
        assert_eq!(iso(-1.0).unwrap(), "1969-12-31T23:59:59.999Z");
        assert_eq!(date_parse("2026-10-29"), Some(1793232000000.0));
        assert_eq!(collapse_ws(" a \n\t b "), " a b ");
        let v = parse(r#"{"a":"x\ud83d"}"#).unwrap();
        assert_eq!(encode_lone_surrogates(stringify(&v)), r#"{"a":"x\ud83d"}"#);
    }
}

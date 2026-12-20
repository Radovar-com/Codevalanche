//! Entire read-only release-history domain. The HTTP session and audit stay in
//! the server; source selection, parsing, chain verification and errors live here.
use crate::studio_app_ui_state::js_json::{self, JsValue as J};
use chrono::{Datelike, Duration, NaiveDate, TimeZone, Utc};
use chrono_tz::Tz;
use codevalanche_sha256::sha256_hex;
use regex::Regex;
use serde_json::{json, Value};
use std::{
    cmp::Ordering,
    collections::HashSet,
    fs,
    path::{Component, Path, PathBuf},
    sync::{LazyLock, Mutex},
};

const AUDIT_SCHEMA: &str = "codevalanche-desktop-update-audit-v1";
const CHECK_SCHEMA: &str = "codevalanche-desktop-update-check-audit-v1";
const WS: &str =
    r"[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]";
fn rx(pattern: &str) -> Regex {
    static CACHE: LazyLock<Mutex<std::collections::HashMap<String, Regex>>> =
        LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));
    let mut cache = CACHE.lock().unwrap();
    cache
        .entry(pattern.to_owned())
        .or_insert_with(|| {
            let mut translated = String::new();
            let mut escaped = false;
            let mut class = false;
            for c in pattern.chars() {
                if escaped {
                    translated.push(c);
                    escaped = false;
                    continue;
                }
                match c {
                    '\\' => {
                        translated.push(c);
                        escaped = true
                    }
                    '[' => {
                        class = true;
                        translated.push(c)
                    }
                    ']' => {
                        class = false;
                        translated.push(c)
                    }
                    '.' if !class => translated.push_str(r"[^\n\r\u2028\u2029]"),
                    '$' if !class => translated.push_str(r"(?:\r?\n|[\r\u2028\u2029])?$"),
                    _ => translated.push(c),
                }
            }
            Regex::new(&translated).expect("fixed release regex")
        })
        .clone()
}
fn js_ws(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
fn trim(s: &str) -> &str {
    s.trim_matches(js_ws)
}
// One scalar per UTF-16 unit makes JS regex, length and slice semantics exact,
// including a slice ending between the two units of an astral character.
fn units_string(units: &[u16]) -> String {
    units
        .iter()
        .map(|u| {
            char::from_u32(if (0xd800..=0xdfff).contains(u) {
                0x100000 + *u as u32
            } else {
                *u as u32
            })
            .unwrap()
        })
        .collect()
}
fn string(s: &str) -> J {
    J::String(
        s.chars()
            .map(|c| {
                if c as u32 >= 0x100000 {
                    (c as u32 - 0x100000) as u16
                } else {
                    c as u16
                }
            })
            .collect(),
    )
}
fn text(s: &str) -> J {
    J::String(s.encode_utf16().collect())
}
fn as_string(j: &J) -> Option<String> {
    if let J::String(s) = j {
        Some(units_string(s))
    } else {
        None
    }
}
fn num(j: &J) -> Option<f64> {
    if let J::Number(n) = j {
        Some(*n)
    } else {
        None
    }
}
fn n(n: usize) -> J {
    J::Number(n as f64)
}
fn obj(fields: Vec<(&str, J)>) -> J {
    J::Object(
        fields
            .into_iter()
            .map(|(k, v)| (k.encode_utf16().collect(), v))
            .collect(),
    )
}
fn get_string(j: &J, k: &str) -> Option<String> {
    j.get(k).and_then(as_string)
}
fn is_safe(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0
}
fn read(path: &Path) -> Result<String, ()> {
    fs::read(path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .map_err(|_| ())
}
fn normalize(path: &Path) -> PathBuf {
    let mut p = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(p.components().next_back(), Some(Component::Normal(_))) {
                    p.pop();
                } else if !p.has_root() {
                    p.push(c.as_os_str());
                }
            }
            _ => p.push(c.as_os_str()),
        }
    }
    p
}
fn hash(s: &str) -> String {
    sha256_hex(s.as_bytes())
}

pub fn handle(input: &Value) -> Value {
    if input["operation"].as_str() == Some("finalize") {
        return finalize_date_snapshot(input);
    }
    let mut install_dates: Vec<Vec<u16>> = Vec::new();
    let mut check_dates: Vec<Vec<u16>> = Vec::new();
    let cwd = Path::new(input["cwd"].as_str().unwrap_or("."));
    let version = input["currentVersionUnits"]
        .as_array()
        .map(|a| {
            units_string(
                &a.iter()
                    .filter_map(|v| v.as_u64().map(|v| v as u16))
                    .collect::<Vec<_>>(),
            )
        })
        .unwrap_or_else(|| {
            units_string(
                &input["currentVersion"]
                    .as_str()
                    .unwrap_or("")
                    .encode_utf16()
                    .collect::<Vec<_>>(),
            )
        });
    let version = trim(&version);
    let version_parts = rx(r"^v?([0-9]+\.[0-9]+\.[0-9]+)(?:-[0-9A-Za-z.-]+)?(?:\+([0-9A-Za-z.-]+))?$")
        .captures(version);
    let release = version_parts.as_ref().and_then(|parts| parts.get(1)).map_or(version, |value| value.as_str());
    let numbered_build = version_parts.as_ref().and_then(|parts| parts.get(2)).map(|value| value.as_str())
        .filter(|value| value.len() <= 5 && !value.starts_with('0') && value.bytes().all(|byte| byte.is_ascii_digit()));
    let mut extras = Vec::new();
    if let Some(profile) = input["userDataDir"].as_str().filter(|p| !p.is_empty()) {
        let profile = normalize(&cwd.join(profile));
        let audit = verify_install(
            &profile.join("updates/update-audit.jsonl"),
            &mut install_dates,
        );
        extras.extend(audit);
        let checks = read_checks(
            &profile.join("updates/update-check-audit.jsonl"),
            &mut check_dates,
        );
        extras.extend(checks);
    }
    let mut readable = false;
    let mut entries = Vec::new();
    for candidate in [
        cwd.join("CHANGELOG.md"),
        cwd.join("lib/desktop/release-history.generated.json"),
        normalize(&cwd.join("../../lib/desktop/release-history.generated.json")),
    ] {
        let Ok(source) = read(&candidate) else {
            continue;
        };
        readable = true;
        let markdown = if candidate
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("json"))
        {
            if source.encode_utf16().count() > 600_000 {
                continue;
            }
            let Ok(parsed) = js_json::parse(&source) else {
                continue;
            };
            if get_string(&parsed, "schemaVersion").as_deref()
                != Some("codevalanche-desktop-release-history-v1")
            {
                continue;
            }
            let Some(s) = get_string(&parsed, "changelog") else {
                continue;
            };
            s
        } else {
            units_string(&source.encode_utf16().collect::<Vec<_>>())
        };
        entries = parse_history(&markdown, &input["datePresentation"]);
        if !entries.is_empty() {
            break;
        }
    }
    let ok = !entries.is_empty();
    let status = if ok {
        200
    } else if readable {
        422
    } else {
        503
    };
    let mut fields = vec![
        ("ok", J::Bool(ok)),
        ("statusCode", n(status)),
        ("currentVersion", string(release)),
        ("entries", J::Array(entries)),
        (
            "error",
            if ok {
                J::Null
            } else {
                text(if readable {
                    "release_history_invalid"
                } else {
                    "release_history_unavailable"
                })
            },
        ),
    ];
    if let Some(number) = numbered_build {
        fields.insert(3, ("displayVersion", string(&format!("{release}.{number}"))));
    }
    fields.extend(extras);
    let body_json = js_json::stringify(&obj(fields), false);
    if install_dates.is_empty() && check_dates.is_empty() {
        return json!({"status":status,"bodyJson":body_json});
    }
    json!({"phase":"dateValidation","snapshot":{"status":status,"bodyJson":body_json,"dateCandidateCounts":{"install":install_dates.len(),"checks":check_dates.len()}},"dateCandidates":{"install":install_dates,"checks":check_dates}})
}

#[derive(Clone)]
struct Version {
    major: f64,
    minor: f64,
    patch: f64,
    /// A test build's fourth number (1.1.71.3); 0 for a release.
    build: f64,
    pre: Vec<String>,
    normalized: String,
}
fn parse_version(s: &str) -> Option<Version> {
    let c = rx(r"^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:\.([0-9]+))?(?:-([0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*))?$")
        .captures(trim(s))?;
    let major = c[1].parse::<f64>().ok()?;
    let minor = c[2].parse::<f64>().ok()?;
    let patch = c[3].parse::<f64>().ok()?;
    let build_text = c.get(4).map(|m| m.as_str());
    let build = build_text.map_or(Some(0.0), |b| b.parse::<f64>().ok())?;
    if [major, minor, patch, build].iter().any(|v| !is_safe(*v)) {
        return None;
    }
    let pre = c.get(5).map(|m| m.as_str()).unwrap_or("");
    Some(Version {
        major,
        minor,
        patch,
        build,
        pre: if pre.is_empty() {
            vec![]
        } else {
            pre.split('.').map(str::to_owned).collect()
        },
        normalized: format!(
            "{major:.0}.{minor:.0}.{patch:.0}{}{}",
            if build_text.is_some() {
                format!(".{build:.0}")
            } else {
                String::new()
            },
            if pre.is_empty() {
                String::new()
            } else {
                format!("-{pre}")
            }
        ),
    })
}
fn locale_cmp(a: &str, b: &str) -> Ordering {
    let lower = a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase());
    if lower != Ordering::Equal {
        return lower;
    }
    // ICU's default case tertiary weight puts lowercase before uppercase.
    for (a, b) in a.bytes().zip(b.bytes()) {
        if a != b {
            return b.cmp(&a);
        }
    }
    Ordering::Equal
}
fn version_cmp(a: &Version, b: &Version) -> Ordering {
    for (a, b) in [
        (a.major, b.major),
        (a.minor, b.minor),
        (a.patch, b.patch),
        (a.build, b.build),
    ] {
        let c = a.partial_cmp(&b).unwrap();
        if c != Ordering::Equal {
            return c;
        }
    }
    if a.pre.is_empty() || b.pre.is_empty() {
        return if a.pre.is_empty() == b.pre.is_empty() {
            Ordering::Equal
        } else if a.pre.is_empty() {
            Ordering::Greater
        } else {
            Ordering::Less
        };
    }
    for i in 0..a.pre.len().max(b.pre.len()) {
        let (Some(x), Some(y)) = (a.pre.get(i), b.pre.get(i)) else {
            return a.pre.len().cmp(&b.pre.len());
        };
        if x == y {
            continue;
        }
        let digits = rx(r"^[0-9]+$");
        let c = match (digits.is_match(x), digits.is_match(y)) {
            (true, true) => x
                .parse::<f64>()
                .unwrap_or(f64::INFINITY)
                .partial_cmp(&y.parse::<f64>().unwrap_or(f64::INFINITY))
                .unwrap_or(Ordering::Equal),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            _ => locale_cmp(x, y),
        };
        if c != Ordering::Equal {
            return c;
        }
    }
    Ordering::Equal
}
fn normalized_lines(s: &str) -> Vec<String> {
    s.replace("\r\n", "\n")
        .replace('\r', "\n")
        .split('\n')
        .map(str::to_owned)
        .collect()
}
fn parse_history(source: &str, presentation: &Value) -> Vec<J> {
    if source.is_empty() || source.chars().count() > 512_000 {
        return vec![];
    }
    let lines = normalized_lines(source);
    let mut headings = Vec::new();
    let mut versions = HashSet::new();
    let pattern = format!(
        r"^##{WS}+\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)(?-u:\b)\]?{WS}*(.*)$"
    );
    for (i, line) in lines.iter().enumerate() {
        if let Some(c) = rx(&pattern).captures(line) {
            if let Some(v) = parse_version(&c[1]) {
                if !versions.insert(v.normalized.clone()) {
                    return vec![];
                }
                let date = rx(r"(?-u:\b)([0-9]{4}-[0-9]{2}-[0-9]{2})(?-u:\b)")
                    .captures(&c[2])
                    .map(|c| c[1].to_owned())
                    .unwrap_or_default();
                headings.push((i, v, date));
            }
        }
    }
    let mut entries = Vec::new();
    for (i, v, date) in headings {
        let end = ((i + 1)..lines.len())
            .find(|j| rx(&format!(r"^##{WS}+")).is_match(&lines[*j]))
            .unwrap_or(lines.len());
        let sections = parse_notes(&lines[i + 1..end].join("\n"));
        let empty = sections.is_empty();
        let entry = obj(vec![
            ("version", text(&v.normalized)),
            ("releaseDate", text(&date)),
            ("title", text(&format!("v{} Release Notes", v.normalized))),
            ("dateLabel", text(&date_label(&date, presentation))),
            ("sections", J::Array(sections)),
            ("isEmpty", J::Bool(empty)),
        ]);
        entries.push((v, entry));
    }
    entries.sort_by(|(a, _), (b, _)| version_cmp(b, a));
    entries.into_iter().take(100).map(|(_, e)| e).collect()
}
fn strip_inline(s: &str) -> String {
    let mut s = s.to_owned();
    for (pattern, replacement) in [
        (r"\[([^\]]+)\]\((?:[^)]+)\)", "$1"),
        (r"\*\*([^*]+)\*\*", "$1"),
        (r"__([^_]+)__", "$1"),
        (r"\*([^*]+)\*", "$1"),
        (r"`([^`]+)`", "$1"),
    ] {
        s = rx(pattern).replace_all(&s, replacement).into_owned()
    }
    trim(&s).to_owned()
}
fn parse_notes(notes: &str) -> Vec<J> {
    let mut sections: Vec<(String, Vec<J>)> = Vec::new();
    let mut current = None;
    fn open(title: String, sections: &mut Vec<(String, Vec<J>)>, current: &mut Option<usize>) {
        if sections.len() >= 12 {
            *current = None;
            return;
        }
        sections.push((
            if title.is_empty() {
                "What's new".into()
            } else {
                title
            },
            vec![],
        ));
        *current = Some(sections.len() - 1)
    }
    for line in normalized_lines(notes) {
        let line = trim(&line);
        if line.is_empty() || rx(r"^[-*_]{3,}$").is_match(line) {
            continue;
        }
        if let Some(c) = rx(&format!(r"^#{{1,6}}{WS}+(.*)$")).captures(line) {
            let title = strip_inline(&c[1]);
            if rx(r"^v?[0-9]+\.[0-9]").is_match(&title)
                || rx(&format!(r"^release{WS}+notes$")).is_match(&title.to_ascii_lowercase())
            {
                continue;
            }
            open(title, &mut sections, &mut current);
            continue;
        }
        let bold = rx(r"^\*\*(.+?)\*\*:?$")
            .captures(line)
            .map(|c| trim(&c[1]).to_owned())
            .or_else(|| {
                rx(r"^__(.+?)__:?$")
                    .captures(line)
                    .map(|c| trim(&c[1]).to_owned())
            });
        if let Some(title) = bold {
            open(strip_inline(&title), &mut sections, &mut current);
            continue;
        }
        let (raw, mut warning) = if let Some(c) = rx(&format!(r"^>{WS}?(.*)$")).captures(line) {
            (c[1].to_owned(), true)
        } else {
            (
                rx(&format!(r"^(?:[-*+•‣·]|[0-9]+[.)]){WS}+(.*)$"))
                    .captures(line)
                    .map(|c| c[1].to_owned())
                    .unwrap_or_else(|| line.to_owned()),
                false,
            )
        };
        let raw = if warning {
            raw
        } else {
            let pattern = format!(
                r"^(?:⚠\u{{100000}}?|:warning:|!{WS}+|warning{WS}*[:-]|important{WS}*[:-]|attention{WS}*[:-]){WS}*"
            );
            // The variation selector is a BMP code unit, not an astral marker.
            let pattern = pattern.replace("⚠\\u{100000}?", "⚠\u{fe0f}?");
            if rx(&pattern).is_match(&raw.to_ascii_lowercase()) {
                warning = true;
                let matched = rx(&pattern)
                    .find(&raw.to_ascii_lowercase())
                    .map(|m| m.end())
                    .unwrap_or(0);
                let cleaned = raw[matched..].to_owned();
                if trim(&cleaned).is_empty() {
                    trim(&raw).to_owned()
                } else {
                    trim(&cleaned).to_owned()
                }
            } else {
                trim(&raw).to_owned()
            }
        };
        let clean = strip_inline(&raw);
        let clean: String = clean.chars().take(400).collect();
        let clean = trim(&clean);
        if clean.is_empty() {
            continue;
        }
        if current.is_none() {
            open("What's new".into(), &mut sections, &mut current)
        }
        if let Some(index) = current {
            if sections[index].1.len() < 40 {
                sections[index].1.push(obj(vec![
                    ("text", string(clean)),
                    ("tone", text(if warning { "warning" } else { "normal" })),
                ]))
            }
        }
    }
    sections
        .into_iter()
        .filter(|(_, items)| !items.is_empty())
        .map(|(title, items)| obj(vec![("title", string(&title)), ("items", J::Array(items))]))
        .collect()
}
fn parsed_iso_date(date: &str) -> Option<NaiveDate> {
    let parts: Vec<_> = date.split('-').collect();
    if parts.len() != 3 {
        return None;
    }
    let y = parts[0].parse::<i32>().ok()?;
    let m = parts[1].parse::<u32>().ok()?;
    let d = parts[2].parse::<u32>().ok()?;
    if !(1..=31).contains(&d) {
        return None;
    }
    NaiveDate::from_ymd_opt(y, m, 1)?.checked_add_signed(Duration::days(d as i64 - 1))
}
fn date_label(date: &str, p: &Value) -> String {
    let Some(date) = parsed_iso_date(date) else {
        return String::new();
    };
    let utc = Utc.from_utc_datetime(&date.and_hms_opt(0, 0, 0).unwrap());
    let zone = p["timeZone"].as_str().unwrap_or("UTC");
    let date = if let Ok(zone) = zone.parse::<Tz>() {
        utc.with_timezone(&zone).date_naive()
    } else if let Some(sign) = zone.chars().next().filter(|c| *c == '+' || *c == '-') {
        let nums = zone[1..].replace(':', "");
        let seconds = if nums.len() == 4 {
            nums[..2].parse::<i64>().unwrap_or(0) * 3600
                + nums[2..].parse::<i64>().unwrap_or(0) * 60
        } else {
            0
        };
        (utc + Duration::seconds(if sign == '-' { -seconds } else { seconds })).date_naive()
    } else {
        date
    };
    let year = if date.year() <= 0 {
        1 - date.year()
    } else {
        date.year()
    };
    let digits = |n: u32| -> String {
        n.to_string()
            .chars()
            .map(|c| {
                p["digits"][c.to_digit(10).unwrap() as usize]
                    .as_str()
                    .unwrap_or_else(|| "?")
            })
            .collect()
    };
    p["months"][date.month0() as usize]
        .as_str()
        .unwrap_or("")
        .replace("{year}", &digits(year as u32))
        .replace("{day}", &digits(date.day()))
}

#[derive(Clone, Copy)]
enum AuditError {
    Invalid,
    Unavailable,
}
fn size(path: &Path) -> Result<Option<u64>, AuditError> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => Ok(Some(m.len())),
        Ok(_) => Err(AuditError::Invalid),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(AuditError::Unavailable),
    }
}
fn bounded(path: &Path, max: u64) -> Result<Option<String>, AuditError> {
    let Some(n) = size(path)? else {
        return Ok(None);
    };
    if n > max {
        return Err(AuditError::Invalid);
    }
    let s = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(AuditError::Unavailable),
    };
    if s.len() as u64 > max {
        return Err(AuditError::Invalid);
    }
    let decoded = String::from_utf8_lossy(&s).into_owned();
    if decoded.len() as u64 > max {
        return Err(AuditError::Invalid);
    }
    Ok(Some(decoded))
}
fn field_str(j: &J, k: &str) -> bool {
    matches!(j.get(k), Some(J::String(_)))
}
// Date.parse is the incumbent runtime primitive, like Intl above. Rust owns
// collection admission and the complete immutable result snapshot. No source
// file is consulted again when the primitive results arrive.
fn capture_date(row: &J, dates: &mut Vec<Vec<u16>>) -> bool {
    if let Some(J::String(units)) = row.get("occurredAt") {
        dates.push(units.clone());
        true
    } else {
        false
    }
}
fn finalize_date_snapshot(input: &Value) -> Value {
    let invalid = || json!({"protocolError":"invalid_release_date_snapshot"});
    let snapshot = &input["snapshot"];
    let Some(status) = snapshot["status"]
        .as_u64()
        .filter(|s| [200, 422, 503].contains(s))
    else {
        return invalid();
    };
    let Some(body) = snapshot["bodyJson"].as_str() else {
        return invalid();
    };
    let Ok(mut parsed) = js_json::parse(body) else {
        return invalid();
    };
    let J::Object(fields) = &mut parsed else {
        return invalid();
    };
    for (group, array_key, state_key) in [
        ("install", "updateAudit", "updateAuditState"),
        ("checks", "updateChecks", "updateChecksState"),
    ] {
        let Some(count) = snapshot["dateCandidateCounts"][group].as_u64() else {
            return invalid();
        };
        let Some(validity) = input["dateValidity"][group]
            .as_array()
            .filter(|a| a.len() as u64 == count && a.iter().all(Value::is_boolean))
        else {
            return invalid();
        };
        if validity.iter().any(|v| v.as_bool() == Some(false)) {
            let mut found_array = false;
            let mut found_state = false;
            for (key, value) in fields.iter_mut() {
                if *key == js_json::utf16(array_key) {
                    *value = J::Array(Vec::new());
                    found_array = true
                }
                if *key == js_json::utf16(state_key) {
                    *value = text("invalid");
                    found_state = true
                }
            }
            if !found_array || !found_state {
                return invalid();
            }
            if group == "install" {
                fields.retain(|(key, _)| *key != js_json::utf16("updateAuditRetention"))
            }
        }
    }
    json!({"status":status,"bodyJson":js_json::stringify(&parsed,false)})
}

fn verify_install(path: &Path, dates: &mut Vec<Vec<u16>>) -> Vec<(&'static str, J)> {
    let result = (|| -> Result<(Vec<J>, J), AuditError> {
        let parent = path.parent().unwrap_or(Path::new("."));
        for marker in [
            "update-audit-rotation.json",
            "update-audit-rotation.committed.json",
        ] {
            if fs::symlink_metadata(parent.join(marker)).is_ok() {
                return Err(AuditError::Unavailable);
            }
        }
        let anchor = bounded(&parent.join("update-audit-anchor.json"), 4096)?
            .map(|s| js_json::parse(&s).map_err(|_| AuditError::Invalid))
            .transpose()?;
        let anchor = if let Some(a) = anchor {
            let sequence = a
                .get("firstSequence")
                .and_then(num)
                .filter(|n| is_safe(*n) && *n > 0.0)
                .ok_or(AuditError::Invalid)?;
            let hash = get_string(&a, "firstHash")
                .filter(|s| s.chars().count() == 64)
                .ok_or(AuditError::Invalid)?;
            if get_string(&a, "schema").as_deref()
                != Some("codevalanche-desktop-update-audit-anchor-v1")
            {
                return Err(AuditError::Invalid);
            }
            Some((sequence, hash))
        } else {
            None
        };
        if fs::symlink_metadata(
            path.with_file_name(format!("{}.5", path.file_name().unwrap().to_string_lossy())),
        )
        .is_ok()
        {
            return Err(AuditError::Invalid);
        }
        let mut generations = Vec::new();
        let mut missing = false;
        for g in 1..5 {
            let p = PathBuf::from(format!("{}.{g}", path.to_string_lossy()));
            match fs::symlink_metadata(&p) {
                Ok(_) if missing => return Err(AuditError::Invalid),
                Ok(_) => generations.push((p, true)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => missing = true,
                Err(_) => return Err(AuditError::Unavailable),
            }
        }
        generations.reverse();
        generations.push((path.to_path_buf(), false));
        let mut first = None;
        let mut last = None;
        let mut previous = None;
        let mut found = false;
        let mut presented = Vec::new();
        let mut omitted = 0;
        for (generation, rotated) in generations {
            let Some(source) = bounded(&generation, 20 * 1024 * 1024)? else {
                if rotated {
                    return Err(AuditError::Unavailable);
                }
                continue;
            };
            found = true;
            if rotated && (source.is_empty() || !source.ends_with('\n')) {
                return Err(AuditError::Invalid);
            }
            let committed = if source.ends_with('\n') {
                source.as_str()
            } else {
                &source[..source.rfind('\n').map(|i| i + 1).unwrap_or(0)]
            };
            for line in committed.split('\n') {
                let line = line.strip_suffix('\r').unwrap_or(line);
                if trim(line).is_empty() {
                    continue;
                }
                if line.len() + 1 > 20 * 1024 * 1024 {
                    return Err(AuditError::Invalid);
                }
                let mut row = js_json::parse(line).map_err(|_| AuditError::Invalid)?;
                if !matches!(&row, J::Object(_)) {
                    return Err(AuditError::Invalid);
                }
                let seq = row
                    .get("sequence")
                    .and_then(num)
                    .filter(|v| is_safe(*v))
                    .ok_or(AuditError::Invalid)?;
                let h = get_string(&row, "hash").ok_or(AuditError::Invalid)?;
                let position = if let Some(last) = last {
                    seq == last + 1.0 && get_string(&row, "previousHash") == previous
                } else if let Some((seq0, hash0)) = &anchor {
                    seq == *seq0 && h == *hash0
                } else {
                    seq == 1.0 && matches!(row.get("previousHash"), Some(J::Null))
                };
                let trimmed = line.trim_end_matches(js_ws);
                let marker = trimmed.rfind(",\"hash\":\"").ok_or(AuditError::Invalid)?;
                let raw_hash = hash(&format!("{}}}", &trimmed[..marker]));
                let schema = get_string(&row, "schema").unwrap_or_default();
                let event = get_string(&row, "event").unwrap_or_default();
                if !position
                    || !matches!(
                        schema.as_str(),
                        AUDIT_SCHEMA | "creator-desktop-update-audit-v1"
                    )
                    || !matches!(row.get("previousHash"), Some(J::Null | J::String(_)))
                    || !capture_date(&row, dates)
                    || !rx(r"^[a-z][a-z0-9_]{0,63}$").is_match(&event)
                    || !["fromVersion", "toVersion", "reason", "installerPath"]
                        .iter()
                        .all(|k| field_str(&row, k))
                    || !get_string(&row, "rolloutStage")
                        .is_some_and(|s| matches!(s.as_str(), "canary" | "staged" | "general"))
                    || !matches!(row.get("updaterVerification"), Some(J::Null | J::Object(_)))
                    || !trimmed.ends_with("\"}")
                    || h != raw_hash
                {
                    return Err(AuditError::Invalid);
                }
                if first.is_none() {
                    first = Some(seq)
                }
                if matches!(
                    event.as_str(),
                    "installer_launch_authorized"
                        | "installer_launch_refused"
                        | "installer_launch_failed"
                ) {
                    if let J::Object(ref mut fields) = row {
                        if let Some((_, value)) = fields
                            .iter_mut()
                            .find(|(k, _)| *k == js_json::utf16("schema"))
                        {
                            *value = text(AUDIT_SCHEMA)
                        }
                    }
                    presented.push(row);
                    if presented.len() > 100 {
                        presented.remove(0);
                        omitted += 1
                    }
                }
                last = Some(seq);
                previous = Some(h);
            }
        }
        if !found && anchor.is_none() {
            return Err(AuditError::Unavailable);
        }
        if anchor.is_some() && first.is_none() {
            return Err(AuditError::Invalid);
        }
        presented.reverse();
        let retention = obj(vec![
            ("firstSequence", first.map(J::Number).unwrap_or(J::Null)),
            ("lastSequence", last.map(J::Number).unwrap_or(J::Null)),
            ("pruned", J::Bool(first.is_some_and(|s| s > 1.0))),
            ("omittedEntries", n(omitted)),
            ("presentationLimit", n(100)),
        ]);
        Ok((presented, retention))
    })();
    match result {
        Ok((rows, retention)) => vec![
            ("updateAudit", J::Array(rows)),
            ("updateAuditState", text("ready")),
            ("updateAuditRetention", retention),
        ],
        Err(e) => vec![
            ("updateAudit", J::Array(vec![])),
            (
                "updateAuditState",
                text(match e {
                    AuditError::Invalid => "invalid",
                    AuditError::Unavailable => "unavailable",
                }),
            ),
        ],
    }
}
fn read_checks(path: &Path, dates: &mut Vec<Vec<u16>>) -> Vec<(&'static str, J)> {
    let result = (|| -> Result<Vec<J>, AuditError> {
        let source = read(path).map_err(|_| AuditError::Unavailable)?;
        if trim(&source).is_empty() {
            return Ok(vec![]);
        }
        if source.encode_utf16().count() > 1_000_000 {
            return Err(AuditError::Invalid);
        }
        let lines: Vec<_> = source
            .split('\n')
            .map(|s| s.strip_suffix('\r').unwrap_or(s))
            .filter(|s| !s.is_empty())
            .collect();
        if lines.len() > 500 {
            return Err(AuditError::Invalid);
        }
        let mut rows = Vec::new();
        let mut previous = None;
        for (i, line) in lines.into_iter().enumerate() {
            let row = js_json::parse(line).map_err(|_| AuditError::Invalid)?;
            let J::Object(fields) = &row else {
                return Err(AuditError::Invalid);
            };
            let h = get_string(&row, "hash").ok_or(AuditError::Invalid)?;
            let unsigned = J::Object(
                fields
                    .iter()
                    .filter(|(k, _)| *k != js_json::utf16("hash"))
                    .cloned()
                    .collect(),
            );
            if get_string(&row, "schema").as_deref() != Some(CHECK_SCHEMA)
                || row.get("sequence").and_then(num) != Some((i + 1) as f64)
                || if i == 0 {
                    !matches!(row.get("previousHash"), Some(J::Null | J::String(_)))
                } else {
                    get_string(&row, "previousHash") != previous
                }
                || !capture_date(&row, dates)
                || !get_string(&row, "event").is_some_and(|s| {
                    matches!(s.as_str(), "update_check_succeeded" | "update_check_failed")
                })
                || !["outcome", "fromVersion", "toVersion", "reason"]
                    .iter()
                    .all(|k| field_str(&row, k))
                || !get_string(&row, "rolloutStage")
                    .is_some_and(|s| matches!(s.as_str(), "canary" | "staged" | "general"))
                || h != hash(&js_json::stringify(&unsigned, false))
            {
                return Err(AuditError::Invalid);
            }
            previous = Some(h);
            rows.push(row);
        }
        rows.reverse();
        Ok(rows)
    })();
    match result {
        Ok(rows) => vec![
            ("updateChecks", J::Array(rows)),
            ("updateChecksState", text("ready")),
        ],
        Err(e) => vec![
            ("updateChecks", J::Array(vec![])),
            (
                "updateChecksState",
                text(match e {
                    AuditError::Invalid => "invalid",
                    AuditError::Unavailable => "unavailable",
                }),
            ),
        ],
    }
}

#[cfg(test)]
#[path = "desktop_release_history_tests.rs"]
mod tests;

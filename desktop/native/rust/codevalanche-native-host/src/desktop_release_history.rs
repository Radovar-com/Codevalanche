//! Entire read-only release-history domain. The HTTP session and audit stay in
//! the server; source selection, parsing, chain verification and errors live here.
use crate::studio_app_ui_state::js_json::{self, JsValue as J};
use chrono::{Datelike, Duration, NaiveDate, TimeZone, Utc};
use chrono_tz::Tz;
use codevalanche_sha256::sha256_hex;
use regex::Regex;
use serde_json::{json, Value};
use std::{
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
#[path = "desktop_information.rs"]
mod wire;
use wire::Field;
type InfoNode = J;

const AUDIT_WINDOW: usize = 100;
const MAX_HISTORY: usize = 100;
const MAX_SECTIONS: usize = 12;
const MAX_ITEMS: usize = 40;
const MAX_ITEM_UNITS: usize = 400;
const MAX_CHANGELOG_UNITS: usize = 512_000;
const MAX_GENERATED_UNITS: usize = 600_000;

fn info_string(value: String) -> J { text(&value) }
fn info_object(fields: Vec<(String, J)>) -> J {
    J::Object(fields.into_iter().map(|(k, v)| (js_json::utf16(&k), v)).collect())
}

// Strings from the JS parser may end in half of a surrogate pair.
struct Units(String);
impl Field for Units {
    fn write(self) -> J { string(&self.0) }
    #[cfg(test)]
    fn schema() -> Value { String::schema() }
}
impl Field for usize {
    fn write(self) -> J { J::Number(self as f64) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"integer"}) }
}
impl Field for f64 {
    fn write(self) -> J { J::Number(self) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"number"}) }
}

// Already verified ledger objects pass through byte-for-byte, including
// fields owned by older installers. About never interprets their contents.
struct VerifiedRows(Vec<J>);
impl Field for VerifiedRows {
    fn write(self) -> J { J::Array(self.0) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"array","items":{"type":"object"}}) }
}

wire::tags! { Tone { Warning => "warning", Normal => "normal" } }
wire::record! { Item {
    required text: Units => "text",
    required tone: Tone => "tone",
}}
wire::record! { Section {
    required title: Units => "title",
    required items: Vec<Item> => "items",
}}
wire::record! { Entry {
    required version: String => "version",
    required date: String => "releaseDate",
    required title: String => "title",
    required label: String => "dateLabel",
    required sections: Vec<Section> => "sections",
    required empty: bool => "isEmpty",
}}
wire::tags! { HistoryError { Invalid => "release_history_invalid", Unavailable => "release_history_unavailable" } }
wire::tags! { AuditState { Ready => "ready", Invalid => "invalid", Unavailable => "unavailable" } }
wire::record! { Retention {
    required first: Option<f64> => "firstSequence",
    required last: Option<f64> => "lastSequence",
    required pruned: bool => "pruned",
    required omitted: usize => "omittedEntries",
    required limit: usize => "presentationLimit",
}}
wire::record! { History {
    required ok: bool => "ok",
    required status: usize => "statusCode",
    required version: Units => "currentVersion",
    optional display: Units => "displayVersion",
    required entries: Vec<Entry> => "entries",
    required error: Option<HistoryError> => "error",
    optional audit: VerifiedRows => "updateAudit",
    optional audit_state: AuditState => "updateAuditState",
    optional retention: Retention => "updateAuditRetention",
    optional checks: VerifiedRows => "updateChecks",
    optional checks_state: AuditState => "updateChecksState",
}}

fn history_body(
    release: &str, build: Option<&str>, entries: Vec<Entry>, readable: bool,
    install: Option<(VerifiedRows, AuditState, Option<Retention>)>,
    checks: Option<(VerifiedRows, AuditState)>,
) -> (u16, String) {
    let (status, error): (u16, _) = if !entries.is_empty() {
        (200, None)
    } else if readable {
        (422, Some(HistoryError::Invalid))
    } else {
        (503, Some(HistoryError::Unavailable))
    };
    let (audit, audit_state, retention) = match install {
        Some((rows, state, retention)) => (Some(rows), Some(state), retention),
        None => (None, None, None),
    };
    let (checks, checks_state) = checks.unzip();
    let body = History {
        ok: error.is_none(), status: usize::from(status), version: Units(release.to_owned()),
        display: build.map(|number| Units(format!("{release}.{number}"))),
        entries, error, audit, audit_state, retention, checks, checks_state,
    };
    (wire::status(status), js_json::stringify(&body.write(), false))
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
    let mut install = None;
    let mut checks = None;
    if let Some(profile) = input["userDataDir"].as_str().filter(|p| !p.is_empty()) {
        let profile = normalize(&cwd.join(profile));
        install = Some(verify_install(
            &profile.join("updates/update-audit.jsonl"),
            &mut install_dates,
        ));
        checks = Some(read_checks(
            &profile.join("updates/update-check-audit.jsonl"),
            &mut check_dates,
        ));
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
            if source.encode_utf16().count() > MAX_GENERATED_UNITS {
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
    let (status, body_json) = history_body(release, numbered_build, entries, readable, install, checks);
    if install_dates.is_empty() && check_dates.is_empty() {
        return json!({"status":status,"bodyJson":body_json});
    }
    json!({"phase":"dateValidation","snapshot":{"status":status,"bodyJson":body_json,"dateCandidateCounts":{"install":install_dates.len(),"checks":check_dates.len()}},"dateCandidates":{"install":install_dates,"checks":check_dates}})
}

#[path = "desktop_release_history_versions.rs"]
mod versions;
use versions::{parse_version, version_cmp};

fn normalized_lines(s: &str) -> Vec<String> {
    s.replace("\r\n", "\n")
        .replace('\r', "\n")
        .split('\n')
        .map(str::to_owned)
        .collect()
}
fn parse_history(source: &str, presentation: &Value) -> Vec<Entry> {
    if source.is_empty() || source.chars().count() > MAX_CHANGELOG_UNITS {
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
        let entry = Entry {
            version: v.normalized.clone(), title: format!("v{} Release Notes", v.normalized),
            label: date_label(&date, presentation), date, sections, empty,
        };
        entries.push((v, entry));
    }
    entries.sort_by(|(a, _), (b, _)| version_cmp(b, a));
    entries.into_iter().take(MAX_HISTORY).map(|(_, e)| e).collect()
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
fn parse_notes(notes: &str) -> Vec<Section> {
    let mut sections: Vec<(String, Vec<Item>)> = Vec::new();
    let mut current = None;
    fn open(title: String, sections: &mut Vec<(String, Vec<Item>)>, current: &mut Option<usize>) {
        if sections.len() >= MAX_SECTIONS {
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
        let clean: String = clean.chars().take(MAX_ITEM_UNITS).collect();
        let clean = trim(&clean);
        if clean.is_empty() {
            continue;
        }
        if current.is_none() {
            open("What's new".into(), &mut sections, &mut current)
        }
        if let Some(index) = current {
            if sections[index].1.len() < MAX_ITEMS {
                sections[index].1.push(Item {
                    text: Units(clean.to_owned()),
                    tone: if warning { Tone::Warning } else { Tone::Normal },
                })
            }
        }
    }
    sections
        .into_iter()
        .filter(|(_, items)| !items.is_empty())
        .map(|(title, items)| Section { title: Units(title), items })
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
                    *value = VerifiedRows(vec![]).write();
                    found_array = true
                }
                if *key == js_json::utf16(state_key) {
                    *value = AuditState::Invalid.write();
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

fn verify_install(path: &Path, dates: &mut Vec<Vec<u16>>) -> (VerifiedRows, AuditState, Option<Retention>) {
    let result = (|| -> Result<(Vec<J>, Retention), AuditError> {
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
                    if presented.len() > AUDIT_WINDOW {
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
        let retention = Retention {
            first, last, pruned: first.is_some_and(|s| s > 1.0), omitted, limit: AUDIT_WINDOW,
        };
        Ok((presented, retention))
    })();
    match result {
        Ok((rows, retention)) => (VerifiedRows(rows), AuditState::Ready, Some(retention)),
        Err(e) => (VerifiedRows(vec![]), audit_state(e), None),
    }
}
fn audit_state(error: AuditError) -> AuditState {
    match error {
        AuditError::Invalid => AuditState::Invalid,
        AuditError::Unavailable => AuditState::Unavailable,
    }
}
fn read_checks(path: &Path, dates: &mut Vec<Vec<u16>>) -> (VerifiedRows, AuditState) {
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
        Ok(rows) => (VerifiedRows(rows), AuditState::Ready),
        Err(e) => (VerifiedRows(vec![]), audit_state(e)),
    }
}

#[cfg(test)]
#[path = "desktop_release_history_tests.rs"]
mod tests;

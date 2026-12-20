//! Node-compatible primitives of the Codex thread store: durable staged
//! writes, JS string/date semantics and `node:path` resolution.
use super::{hex, serialize_document, PathFlavor, ThreadRecord, ERR_WRITE_REFUSED, PRIVATE_STAGING_DIRECTORY_NAME, WRITE_REFUSAL_LABEL};
use crate::{AgentError, AgentResult};
use std::path::Path;
use std::time::{Duration, Instant};

// ------------------------------------------------------------------ durable IO

pub(super) fn quarantine(path: &Path) -> AgentResult<()> {
    let millis = chrono::Utc::now().timestamp_millis();
    let destination = format!("{}.corrupt-{millis}-{}", path.to_string_lossy(), uuid_v4());
    rename_with_transient_retry(path, Path::new(&destination))?;
    Ok(())
}

pub(super) fn write_document(store_path: &Path, records: &[ThreadRecord]) -> AgentResult<()> {
    let directory = store_path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(directory)?;
    let text = serialize_document(records);
    let base = store_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let staging = directory.join(PRIVATE_STAGING_DIRECTORY_NAME);
    let staging_is_dir = std::fs::symlink_metadata(&staging).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink());
    if staging_is_dir {
        let staged = staging.join(format!("{base}.tmp.{}.{}", std::process::id(), uuid_v4()));
        match publish(store_path, &staged, &text) {
            Ok(()) => return Ok(()),
            Err(PublishError::Io(error)) if is_staging_fallback(&error) => {}
            Err(error) => return Err(error.into()),
        }
    }
    let temp = directory.join(format!(".{base}.{}.tmp", uuid_v4()));
    publish(store_path, &temp, &text).map_err(Into::into)
}

pub(super) enum PublishError {
    Io(std::io::Error),
    Refused(String),
}
impl From<PublishError> for AgentError {
    fn from(error: PublishError) -> Self {
        match error {
            PublishError::Io(error) => error.into(),
            PublishError::Refused(message) => AgentError::new(500, ERR_WRITE_REFUSED, message),
        }
    }
}

pub(super) fn publish(store_path: &Path, temp: &Path, text: &str) -> Result<(), PublishError> {
    let result = (|| {
        write_contained(temp, text)?;
        rename_with_transient_retry(temp, store_path).map_err(PublishError::Io)?;
        sync_directory(store_path);
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

/// The caller's `writeText`: the temp's directory must be a physical
/// directory (no link, no junction), then create-new, write, fsync, close.
pub(super) fn write_contained(temp: &Path, text: &str) -> Result<(), PublishError> {
    let root = temp.parent().unwrap_or(Path::new("."));
    let shown = root.to_string_lossy();
    let meta = std::fs::symlink_metadata(root).map_err(|e| {
        PublishError::Refused(format!("{WRITE_REFUSAL_LABEL} could not be verified as a physical directory: {shown} ({e})"))
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(PublishError::Refused(format!(
            "{WRITE_REFUSAL_LABEL} could not be verified as a physical directory: {shown} (path is not a physical directory)"
        )));
    }
    let real = std::fs::canonicalize(root).map_err(|e| {
        PublishError::Refused(format!("{WRITE_REFUSAL_LABEL} could not be verified as a physical directory: {shown} ({e})"))
    })?;
    if comparable(&real) != comparable(root) {
        return Err(PublishError::Refused(format!(
            "{WRITE_REFUSAL_LABEL} resolves through a symlink or junction: {shown} -> {}",
            real.to_string_lossy()
        )));
    }
    codevalanche_fs_journal::atomic::create_new_file(temp, text.as_bytes()).map_err(PublishError::Io)
}

pub(super) fn comparable(path: &Path) -> String {
    let mut text = path.to_string_lossy().into_owned();
    if cfg!(windows) {
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            text = format!(r"\\{rest}");
        } else if let Some(rest) = text.strip_prefix(r"\\?\") {
            text = rest.to_string();
        }
    }
    let flavor = PathFlavor::native();
    let resolved = if is_absolute(&text, flavor) { resolve(&text, flavor) } else { text };
    let normalized = resolved.replace('\\', "/").trim_end_matches('/').to_string();
    if cfg!(windows) { normalized.to_lowercase() } else { normalized }
}

pub(super) fn is_staging_fallback(error: &std::io::Error) -> bool {
    // ENOENT or EXDEV (ERROR_NOT_SAME_DEVICE on Windows).
    error.kind() == std::io::ErrorKind::NotFound
        || error.raw_os_error() == Some(if cfg!(windows) { 17 } else { 18 })
}

/// `renameWithTransientRetry`: only Windows sharing/permission contention
/// (EPERM/EBUSY/EACCES) retries, within a 1000 ms budget.
pub(super) fn rename_with_transient_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let deadline = Instant::now() + Duration::from_millis(1000);
    let mut backoff = 10u64;
    loop {
        match codevalanche_fs_journal::atomic::move_entry(from, to) {
            Ok(()) => return Ok(()),
            Err(error) => {
                let transient = cfg!(windows)
                    && (error.kind() == std::io::ErrorKind::PermissionDenied
                        || matches!(error.raw_os_error(), Some(5 | 32 | 33)));
                let now = Instant::now();
                if !transient || now >= deadline {
                    return Err(error);
                }
                let remaining = deadline - now;
                std::thread::sleep(Duration::from_millis(backoff).min(remaining));
                backoff = (backoff * 2).min(160);
            }
        }
    }
}

/// Best effort, as Node's `syncFileDirectory` (a no-op failure on Windows).
pub(super) fn sync_directory(file: &Path) {
    if let Some(dir) = file.parent() {
        if let Ok(handle) = std::fs::File::open(dir) {
            let _ = handle.sync_all();
        }
    }
}

pub(super) fn uuid_v4() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let h = hex(&bytes);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

// ------------------------------------------------------------------ JS semantics

/// `String.prototype.trim` (ECMAScript WhiteSpace + LineTerminator).
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

/// Milliseconds of an ISO string iff `new Date(Date.parse(s)).toISOString() === s`.
pub fn iso_millis(text: &str) -> Option<i64> {
    let (year, rest) = if let Some(rest) = text.strip_prefix('+').or_else(|| text.strip_prefix('-')) {
        let digits = rest.get(..6)?;
        let year: i64 = digits.parse().ok().filter(|_| digits.bytes().all(|b| b.is_ascii_digit()))?;
        (if text.starts_with('-') { -year } else { year }, &rest[6..])
    } else {
        let digits = text.get(..4)?;
        let year: i64 = digits.parse().ok().filter(|_| digits.bytes().all(|b| b.is_ascii_digit()))?;
        (year, &text[4..])
    };
    let b = rest.as_bytes();
    if b.len() != 20 || b[0] != b'-' || b[3] != b'-' || b[6] != b'T' || b[9] != b':' || b[12] != b':' || b[15] != b'.' || b[19] != b'Z' {
        return None;
    }
    let num = |range: std::ops::Range<usize>| -> Option<i64> {
        let s = rest.get(range)?;
        s.bytes().all(|c| c.is_ascii_digit()).then(|| s.parse().ok())?
    };
    let (month, day, hour, minute, second, milli) =
        (num(1..3)?, num(4..6)?, num(7..9)?, num(10..12)?, num(13..15)?, num(16..19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 24 || minute > 59 || second > 59 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let millis = (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + milli;
    if millis.abs() > 8_640_000_000_000_000 {
        return None;
    }
    (format_iso(millis) == text).then_some(millis)
}

pub(super) fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub(super) fn format_iso(millis: i64) -> String {
    let days = millis.div_euclid(86_400_000);
    let ms = millis.rem_euclid(86_400_000);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    format!(
        "{year_text}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        ms / 3_600_000,
        ms / 60_000 % 60,
        ms / 1000 % 60,
        ms % 1000
    )
}

// ------------------------------------------------------------------ Node path

pub(super) fn is_sep(c: char, flavor: PathFlavor) -> bool {
    c == '/' || (flavor == PathFlavor::Windows && c == '\\')
}

/// `path.isAbsolute` for the flavor.
pub fn is_absolute(value: &str, flavor: PathFlavor) -> bool {
    let mut chars = value.chars();
    match flavor {
        PathFlavor::Posix => value.starts_with('/'),
        PathFlavor::Windows => match (chars.next(), chars.next(), chars.next()) {
            (Some(c), _, _) if is_sep(c, flavor) => true,
            (Some(d), Some(':'), Some(s)) => d.is_ascii_alphabetic() && is_sep(s, flavor),
            _ => false,
        },
    }
}

/// `path.resolve(absolute)` for the flavor (absolute inputs only).
pub fn resolve(value: &str, flavor: PathFlavor) -> String {
    let (device, tail) = match flavor {
        PathFlavor::Posix => (String::new(), value),
        PathFlavor::Windows => windows_device(value),
    };
    let mut parts: Vec<&str> = vec![];
    for segment in tail.split(|c| is_sep(c, flavor)) {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    let sep = flavor.sep().to_string();
    format!("{device}{sep}{}", parts.join(&sep))
}

pub(super) fn windows_device(value: &str) -> (String, &str) {
    let flavor = PathFlavor::Windows;
    let chars: Vec<char> = value.chars().take(3).collect();
    if chars.len() >= 2 && chars[1] == ':' && chars[0].is_ascii_alphabetic() {
        return (value[..2].to_string(), &value[2..]);
    }
    if chars.len() >= 3 && is_sep(chars[0], flavor) && is_sep(chars[1], flavor) && !is_sep(chars[2], flavor) {
        let rest = &value[2..];
        let server_end = rest.find(|c| is_sep(c, flavor)).unwrap_or(rest.len());
        let server = &rest[..server_end];
        let after = rest[server_end..].trim_start_matches(|c| is_sep(c, flavor));
        let share_end = after.find(|c| is_sep(c, flavor)).unwrap_or(after.len());
        let share = &after[..share_end];
        if !share.is_empty() {
            return (format!(r"\\{server}\{share}"), &after[share_end..]);
        }
    }
    // Rooted without a drive: Node takes the drive of the process cwd.
    let cwd = std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let drive = if cwd.chars().nth(1) == Some(':') { cwd[..2].to_string() } else { String::new() };
    (drive, value)
}

pub(super) fn join(flavor: PathFlavor, base: &str, names: &[&str]) -> String {
    let sep = flavor.sep();
    let mut out = base.to_string();
    for name in names {
        if !out.ends_with(|c| is_sep(c, flavor)) {
            out.push(sep);
        }
        out.push_str(name);
    }
    if is_absolute(&out, flavor) { resolve(&out, flavor) } else { out }
}

pub(super) fn normalize_absolute_path(value: Option<&str>, flavor: PathFlavor) -> Option<String> {
    let trimmed = js_trim(value?);
    (!trimmed.is_empty() && is_absolute(trimmed, flavor)).then(|| resolve(trimmed, flavor))
}


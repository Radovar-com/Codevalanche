//! Read-only view of Node's durable session revocation mirror. Node is its
//! only writer; the shell never creates, repairs or rewrites the file.
use super::session::parse_strict_json;
use serde_json::Value;
use std::{fs, io::Read, path::Path};

const CURRENT_FILE: &str = "codevalanche-session-revocations.json";
const LEGACY_FILE: &str = "creator-session-revocations.json";
/// Larger than any mirror Node writes for the sessions one device holds.
const MAX_MIRROR_BYTES: u64 = 16 * 1024 * 1024;

/// `Ok` only when Node's revocation predicate would let the token through on
/// the file as it is on disk now. Every doubt is a relay reason.
pub fn check(
    user_data_dir: Option<&Path>,
    user_id: &str,
    jti: &str,
    issued_at_ms: i64,
    now_ms: u64,
) -> Result<(), &'static str> {
    // Without a durable root Node keeps revocations only in its own memory.
    let auth = user_data_dir.ok_or("revocation_no_root")?.join("auth");
    let exists = |name: &str| {
        auth.join(name)
            .try_exists()
            .map_err(|_| "revocation_unreadable")
    };
    // `resolveCodevalancheSessionRevocationStorePath`, resolved per call.
    let name = if !exists(CURRENT_FILE)? && exists(LEGACY_FILE)? {
        LEGACY_FILE
    } else {
        CURRENT_FILE
    };
    let mirror = match read_mirror(&auth.join(name))? {
        Some(mirror) => mirror,
        None => return Ok(()),
    };
    // A file Node would fail to load leaves Node denying every token.
    let version = mirror
        .get("version")
        .and_then(Value::as_f64)
        .filter(|version| *version == 1.0 || *version == 2.0)
        .ok_or("revocation_version")?;
    let revocations = mirror
        .get("revocations")
        .and_then(Value::as_object)
        .ok_or("revocation_non_object")?;
    // Version 1 has no watermark; Node ignores the field there.
    let watermark = match mirror.get("integrityResetAtMs") {
        _ if version == 1.0 => None,
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => number.as_f64(),
        Some(_) => return Err("revocation_watermark"),
    };
    if watermark.is_some_and(|watermark| issued_at_ms as f64 <= watermark) {
        return Err("revocation_watermark_covers");
    }
    // Entries that are not a finite future instant were dropped on load.
    let listed = revocations
        .get(&format!("{user_id}:{jti}"))
        .and_then(Value::as_f64)
        .is_some_and(|expires_at_ms| expires_at_ms > now_ms as f64);
    if listed {
        return Err("revocation_listed");
    }
    Ok(())
}

/// The mirror's top-level object, `None` when the file is absent.
fn read_mirror(path: &Path) -> Result<Option<serde_json::Map<String, Value>>, &'static str> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("revocation_unreadable"),
    };
    let mut bytes = Vec::new();
    file.take(MAX_MIRROR_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "revocation_unreadable")?;
    if bytes.len() as u64 > MAX_MIRROR_BYTES {
        return Err("revocation_unreadable");
    }
    // A byte-order mark, invalid UTF-8 or any non-JSON fails Node's load.
    match parse_strict_json(&bytes) {
        Some(Value::Object(mirror)) => Ok(Some(mirror)),
        Some(_) => Err("revocation_version"),
        None => Err("revocation_unparseable"),
    }
}

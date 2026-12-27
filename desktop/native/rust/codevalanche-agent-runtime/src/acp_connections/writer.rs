//! `createCodevalancheDesktopAcpConnections` writes (`create`, `update`,
//! `remove` and the first-open sweep of interrupted installs), under the same
//! lock file and with the same compare-and-set rules as Node.
//!
//! Every write is validated by the reader's schema before it is confirmed, so
//! a document `read()` would refuse is never written (that would lose every
//! connection).
use super::store;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

const MAX_ENTRIES: usize = 1024;
const MAX_BYTES: usize = 4 * 1024 * 1024;
/// `CODEVALANCHE_RUN_APPEND_LOCK_DEFAULT_TIMEOUT_MS`.
const LOCK_WAIT: Duration = Duration::from_millis(2_000);
/// The order zod writes an entry's declared keys in.
const ORDER: [&str; 15] = [
    "requestId",
    "agentId",
    "label",
    "registryRevision",
    "requestFingerprint",
    "schemaVersion",
    "connectionId",
    "revision",
    "enabledForNewRuns",
    "state",
    "detached",
    "launch",
    "installation",
    "probe",
    "error",
];

type Fail = String;
fn code(value: &str) -> Fail {
    value.to_owned()
}
fn invalid() -> Fail {
    code("acp_request_invalid")
}

fn root_of(profile_root: &Path) -> Result<PathBuf, Fail> {
    if !super::node_is_absolute(&profile_root.to_string_lossy()) {
        return Err(code("acp_managed_profile_required"));
    }
    let root =
        std::fs::canonicalize(profile_root).map_err(|_| code("acp_managed_profile_required"))?;
    match std::fs::symlink_metadata(profile_root) {
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => Ok(root),
        _ => Err(code("acp_managed_profile_required")),
    }
}

/// Entry keys in zod's output order, passthrough keys after the declared ones.
fn ordered(entry: &Value) -> Value {
    let map = entry.as_object().cloned().unwrap_or_default();
    let mut out = Map::new();
    for key in ORDER {
        if let Some(value) = map.get(key) {
            out.insert(key.into(), value.clone());
        }
    }
    for (key, value) in &map {
        if !ORDER.contains(&key.as_str()) {
            out.insert(key.clone(), value.clone());
        }
    }
    Value::Object(out)
}

/// Ș1 (28 nov): through the single door (`fs-journal` `atomic::replace_file`).
fn save_file(file: &Path, bytes: &[u8]) -> Result<(), Fail> {
    codevalanche_fs_journal::atomic::replace_file(file, bytes).map_err(|_| code("acp_configuration_unavailable"))
}

/// `mutate`: the lock, a fresh read, the change, then the checked write.
fn mutate<T>(
    profile_root: &Path,
    change: impl FnOnce(&mut Value) -> Result<T, Fail>,
) -> Result<T, Fail> {
    let root = root_of(profile_root)?;
    let file = root.join(store::FILE);
    let lock_path = root.join(format!("{}.lock", store::FILE));
    let started = Instant::now();
    let _lock = loop {
        match codevalanche_agent_durable_writer::FileLock::take(lock_path.clone()) {
            Ok(lock) => break lock,
            Err(_) if started.elapsed() < LOCK_WAIT => {
                std::thread::sleep(Duration::from_millis(20))
            }
            Err(_) => return Err(code("acp_configuration_busy")),
        }
    };
    let mut document = store::read_state(&root).map_err(code)?;
    let result = change(&mut document)?;
    {
        let entries = document["entries"].as_array_mut().ok_or_else(invalid)?;
        // The oldest removal tombstones give way first; past that the change
        // itself is refused before anything is written.
        while entries.len() > MAX_ENTRIES {
            let oldest = entries
                .iter()
                .position(|entry| entry["detached"] == Value::Bool(true))
                .ok_or_else(|| code("acp_connection_limit"))?;
            entries.remove(oldest);
        }
    }
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&document).map_err(|_| invalid())?
    );
    if text.len() > MAX_BYTES {
        return Err(code("acp_configuration_too_large"));
    }
    // What `read()` will say of this document.
    store::parse_state(&text).map_err(|_| invalid())?;
    save_file(&file, text.as_bytes())?;
    Ok(result)
}

/// `randomUUID()`.
fn uuid_v4() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let h = hex(&b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn trimmed(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}
fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `create.parse(input)`: strict keys, a trimmed label, a hash-shaped revision.
fn parse_create(input: &Value) -> Result<Map<String, Value>, Fail> {
    let map = input.as_object().ok_or_else(invalid)?;
    const KEYS: [&str; 5] = [
        "requestId",
        "agentId",
        "label",
        "registryRevision",
        "requestFingerprint",
    ];
    if !map.keys().all(|key| KEYS.contains(&key.as_str())) {
        return Err(invalid());
    }
    let mut out = Map::new();
    let text = |key: &str| map.get(key).and_then(Value::as_str);
    let request = text("requestId").ok_or_else(invalid)?;
    if !store::uuid(&Value::from(request)) {
        return Err(invalid());
    }
    out.insert("requestId".into(), request.into());
    let agent = text("agentId").ok_or_else(invalid)?;
    let pattern = regex::Regex::new(r"^(?:registry|manual|dedicated):[A-Za-z0-9._-]{1,128}$")
        .map_err(|_| invalid())?;
    if !pattern.is_match(agent) {
        return Err(invalid());
    }
    out.insert("agentId".into(), agent.into());
    let label = trimmed(text("label").ok_or_else(invalid)?);
    if !(1..=256).contains(&units(label)) {
        return Err(invalid());
    }
    out.insert("label".into(), label.into());
    let is_hash =
        |v: &str| v.len() == 64 && v.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    match map.get("registryRevision") {
        Some(Value::Null) => out.insert("registryRevision".into(), Value::Null),
        Some(Value::String(revision)) if is_hash(revision) => {
            out.insert("registryRevision".into(), revision.clone().into())
        }
        _ => return Err(invalid()),
    };
    match map.get("requestFingerprint") {
        None => {}
        Some(Value::String(f)) if is_hash(f) => {
            out.insert("requestFingerprint".into(), f.clone().into());
        }
        _ => return Err(invalid()),
    }
    Ok(out)
}

/// `store.create`: idempotent by `requestId` (the same fingerprint returns the
/// stored row), refused for a removed or conflicting request.
pub fn create(profile_root: &Path, input: &Value) -> Result<Value, Fail> {
    let value = parse_create(input)?;
    let fingerprint = match value.get("requestFingerprint") {
        Some(f) => f.as_str().unwrap_or_default().to_owned(),
        None => hex(&Sha256::digest(
            serde_json::to_string(&Value::Object(value.clone()))
                .map_err(|_| invalid())?
                .as_bytes(),
        )),
    };
    mutate(profile_root, |document| {
        let entries = document["entries"].as_array_mut().ok_or_else(invalid)?;
        if let Some(existing) = entries
            .iter()
            .find(|entry| entry["requestId"] == value["requestId"])
        {
            if existing["detached"] == Value::Bool(true) {
                return Err(code("acp_connection_removed"));
            }
            if existing["requestFingerprint"] != Value::from(fingerprint.as_str()) {
                return Err(code("acp_request_conflict"));
            }
            return Ok(existing.clone());
        }
        let mut entry = Value::Object(value.clone());
        entry["requestFingerprint"] = fingerprint.as_str().into();
        for (key, item) in [
            ("schemaVersion", json!(1)),
            ("connectionId", json!(format!("cvconn_{}", uuid_v4()))),
            ("revision", json!(1)),
            ("enabledForNewRuns", json!(true)),
            ("state", json!("pending")),
            ("detached", json!(false)),
            ("launch", Value::Null),
            ("installation", Value::Null),
            ("probe", Value::Null),
            ("error", Value::Null),
        ] {
            entry[key] = item;
        }
        let entry = ordered(&entry);
        entries.push(entry.clone());
        Ok(entry)
    })
}

/// The fields `patch` accepts (strict, all optional).
const PATCH: [&str; 7] = [
    "label",
    "enabledForNewRuns",
    "state",
    "launch",
    "installation",
    "probe",
    "error",
];

/// `store.update`: the change applies only to the revision the caller read.
pub fn update(
    profile_root: &Path,
    connection_id: &str,
    expected_revision: u64,
    change: &Value,
) -> Result<Value, Fail> {
    let patch = change.as_object().ok_or_else(invalid)?;
    if !patch.keys().all(|key| PATCH.contains(&key.as_str())) {
        return Err(invalid());
    }
    mutate(profile_root, |document| {
        let entries = document["entries"].as_array_mut().ok_or_else(invalid)?;
        let index = entries
            .iter()
            .position(|entry| entry["connectionId"] == connection_id);
        let current = index.map(|index| entries[index].clone());
        let Some(current) = current.filter(|entry| {
            entry["detached"] != Value::Bool(true)
                && entry["revision"].as_u64() == Some(expected_revision)
        }) else {
            return Err(code("acp_configuration_changed"));
        };
        let mut next = current.clone();
        for (key, value) in patch {
            // zod trims the label before its minimum length applies.
            next[key.as_str()] = match (key.as_str(), value.as_str()) {
                ("label", Some(label)) => trimmed(label).into(),
                _ => value.clone(),
            };
        }
        next["revision"] = (expected_revision + 1).into();
        let next = ordered(&next);
        // Only this row is validated here; the whole document is by `mutate`.
        let probe =
            store::parse_state(&json!({"schemaVersion":1,"entries":[next.clone()]}).to_string())
                .map_err(|_| invalid())?;
        let next = ordered(&probe["entries"][0]);
        entries[index.unwrap_or_default()] = next.clone();
        Ok(next)
    })
}

/// A newer reading of the agent's own model list. Only `probe` changes: the
/// revision stays, because the configuration did not change and a kept agent
/// process (held under that revision) must not be dropped for it. A row the
/// person changed, removed or is setting up again meanwhile is left alone.
pub fn observe(
    profile_root: &Path,
    connection_id: &str,
    expected_revision: u64,
    observed: &Value,
) -> Result<(), Fail> {
    mutate(profile_root, |document| {
        let entries = document["entries"].as_array_mut().ok_or_else(invalid)?;
        let entry = entries
            .iter_mut()
            .find(|entry| {
                entry["connectionId"] == connection_id
                    && entry["detached"] != Value::Bool(true)
                    && entry["state"] == "initialized"
                    && entry["revision"].as_u64() == Some(expected_revision)
            })
            .ok_or_else(|| code("acp_configuration_changed"))?;
        entry["probe"] = observed.clone();
        *entry = ordered(entry);
        Ok(())
    })
}

/// `store.remove`: a tombstone only; the launch, installation and probe of a
/// removed connection are not kept on disk.
pub fn remove(
    profile_root: &Path,
    connection_id: &str,
    expected_revision: u64,
) -> Result<Value, Fail> {
    mutate(profile_root, |document| {
        let entries = document["entries"].as_array_mut().ok_or_else(invalid)?;
        let index = entries
            .iter()
            .position(|entry| entry["connectionId"] == connection_id);
        let current = index.map(|index| entries[index].clone());
        let Some(current) = current.filter(|entry| {
            entry["detached"] != Value::Bool(true)
                && entry["revision"].as_u64() == Some(expected_revision)
        }) else {
            return Err(code("acp_configuration_changed"));
        };
        let mut next = current;
        next["detached"] = true.into();
        next["enabledForNewRuns"] = false.into();
        for key in ["launch", "installation", "probe"] {
            next[key] = Value::Null;
        }
        next["revision"] = (expected_revision + 1).into();
        let next = ordered(&next);
        entries[index.unwrap_or_default()] = next.clone();
        Ok(next)
    })
}

/// The first open in a process: an `installing` row belongs to an earlier
/// process, so it becomes `failed` / `acp_setup_interrupted`.
pub fn sweep_interrupted(profile_root: &Path) {
    static SWEPT: OnceLock<Mutex<BTreeSet<PathBuf>>> = OnceLock::new();
    let Ok(root) = root_of(profile_root) else {
        return;
    };
    let swept = SWEPT.get_or_init(Default::default);
    {
        let Ok(mut seen) = swept.lock() else { return };
        if !seen.insert(root.clone()) {
            return;
        }
    }
    let busy = store::read_all(&root).map(|entries| {
        entries
            .iter()
            .any(|entry| entry["state"] == "installing" && entry["detached"] != Value::Bool(true))
    });
    let outcome = busy.map_err(code).and_then(|busy| {
        if !busy {
            return Ok(());
        }
        mutate(&root, |document| {
            for entry in document["entries"].as_array_mut().into_iter().flatten() {
                if entry["state"] == "installing" && entry["detached"] != Value::Bool(true) {
                    entry["state"] = "failed".into();
                    entry["error"] = "acp_setup_interrupted".into();
                    entry["revision"] = (entry["revision"].as_u64().unwrap_or(0) + 1).into();
                }
            }
            Ok(())
        })
    });
    if outcome.is_err() {
        if let Ok(mut seen) = swept.lock() {
            seen.remove(&root);
        }
    }
}

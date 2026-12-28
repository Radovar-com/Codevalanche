//! Append-only, hash-chained audit log of bridge writes (part d).
//! Same JSONL file and hashes as the Node bridge had, so what it wrote stays
//! readable and its chain stays valid.
//!
//! Each line is `{schema, at, deviceId, routeId, operationId?, runId?,
//! decision?, outcome, previousHash, sha256}`; `sha256` is the SHA-256 of
//! `JSON.stringify` of every other field in the line's own key order. The log
//! is a record, never a gate: append never re-verifies, and a torn line (crash
//! mid-write) is skipped on read and on append.
//!
//! Calls are synchronous file I/O serialised by an internal mutex (the Node
//! promise tail). Call from a blocking context or accept a short block.

pub mod ordered_json;

use ordered_json::OrderedValue;
use serde_json::{Number, Value};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const BRIDGE_AUDIT_SCHEMA: &str = "codevalanche-mobile-bridge-audit-v1";
pub const BRIDGE_AUDIT_READ_LIMIT: usize = 200;
/// Bytes of the longest route, run, decision or operation text in an entry. A
/// reader refuses the whole page over one longer text, so the writer cuts it.
pub const BRIDGE_AUDIT_TEXT_BYTES: usize = 128;
pub const BRIDGE_AUDIT_OUTCOMES: [&str; 10] = [
    "device_paired",
    "device_revoked",
    "scopes_changed",
    "write_relayed",
    "write_detached",
    "write_refused",
    "write_unknown",
    "replay_refused",
    "writes_gate_changed",
    // A PC the owner allowed on this PC (phase 2, 18 Dec 2026).
    "device_approved",
];

/// SHA-256 hex of `JSON.stringify(unsigned)`.
pub fn hash_bridge_audit_entry(unsigned: &OrderedValue) -> String {
    crate::relay::crypto::sha256_hex(unsigned.stringify().as_bytes())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChainCheck {
    Ok { tail_hash: Option<String> },
    Broken { index: usize, reason: &'static str },
}

/// The FIRST entry that breaks the chain, or the tail hash.
pub fn verify_bridge_audit_chain(entries: &[OrderedValue]) -> ChainCheck {
    let mut previous: Option<String> = None;
    for (index, entry) in entries.iter().enumerate() {
        let OrderedValue::Object(fields) = entry else {
            return ChainCheck::Broken { index, reason: "entry_not_object" };
        };
        let sha = entry.get("sha256").and_then(OrderedValue::as_str).map(str::to_string);
        let unsigned = OrderedValue::Object(fields.iter().filter(|(k, _)| k != "sha256").cloned().collect());
        let previous_ok = match (entry.get("previousHash"), &previous) {
            (Some(OrderedValue::Null), None) => true,
            (Some(OrderedValue::String(s)), Some(p)) => s == p,
            _ => false,
        };
        let sha_ok = entry.get("sha256").is_some_and(|v| v.as_str().is_some()) && sha.as_deref() == Some(hash_bridge_audit_entry(&unsigned).as_str());
        if entry.get("schema").and_then(OrderedValue::as_str) != Some(BRIDGE_AUDIT_SCHEMA) || !previous_ok || !sha_ok {
            return ChainCheck::Broken { index, reason: "chain_broken" };
        }
        previous = sha;
    }
    ChainCheck::Ok { tail_hash: previous }
}

/// Lines that parse; a line torn by a crash is skipped.
pub fn parse_audit_lines(text: &str) -> Vec<OrderedValue> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .filter(|line| !line.is_empty())
        .filter_map(|line| OrderedValue::parse(line).ok())
        .collect()
}

#[derive(Debug, Clone, Default)]
pub struct AuditFields {
    pub device_id: Option<String>,
    pub route_id: Option<String>,
    pub operation_id: Option<String>,
    pub run_id: Option<String>,
    pub decision: Option<String>,
    pub outcome: String,
}

#[derive(Debug)]
pub enum AuditError {
    OutcomeUnknown,
    OperationIdInvalid,
    Io(std::io::Error),
}

impl AuditError {
    pub fn code(&self) -> &'static str {
        match self {
            AuditError::OutcomeUnknown => "audit_outcome_unknown",
            AuditError::OperationIdInvalid => "audit_operation_id_invalid",
            AuditError::Io(_) => "audit_unwritable",
        }
    }
}

impl std::fmt::Display for AuditError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for AuditError {}

#[derive(Debug, Clone, PartialEq)]
pub struct AuditRead {
    pub ok: bool,
    pub entries: Vec<Value>,
    pub total: usize,
    pub chain_valid: bool,
    pub corrupt_index: Option<usize>,
    pub error: Option<&'static str>,
}

impl AuditRead {
    /// The same JSON object the Node `read()` returned.
    pub fn to_json(&self) -> Value {
        let mut out = serde_json::json!({
            "ok": self.ok, "entries": self.entries, "total": self.total, "chainValid": self.chain_valid,
        });
        if let Some(i) = self.corrupt_index {
            out["corruptIndex"] = i.into();
        }
        if let Some(e) = self.error {
            out["error"] = e.into();
        }
        out
    }
}

type Clock = Box<dyn Fn() -> u64 + Send + Sync>;

pub struct BridgeAuditLog {
    path: PathBuf,
    now: Clock,
    lock: Mutex<Option<u64>>,
}

fn bounded(value: &str) -> &str {
    &value[..value.floor_char_boundary(BRIDGE_AUDIT_TEXT_BYTES)]
}

/// An entry as the page shows it: 1.1.90 wrote these texts whole. The chain is
/// checked over the file, never over this.
fn shown(entry: &OrderedValue) -> Value {
    let mut row = entry.to_value();
    for field in ["routeId", "runId", "decision"] {
        if let Some(Value::String(text)) = row.get_mut(field) {
            text.truncate(text.floor_char_boundary(BRIDGE_AUDIT_TEXT_BYTES));
        }
    }
    row
}

fn operation_id_ok(value: &str) -> bool {
    (1..=BRIDGE_AUDIT_TEXT_BYTES).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl BridgeAuditLog {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self::with_clock(path, Box::new(now_ms))
    }
    pub fn with_clock(path: impl Into<PathBuf>, now: Clock) -> Self {
        Self { path: path.into(), now, lock: Mutex::new(None) }
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    /// Milliseconds of the last successful append from this instance.
    pub fn last_append_at(&self) -> Option<u64> {
        *self.lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn load_text(&self) -> std::io::Result<String> {
        match fs::read(&self.path) {
            Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(String::new()),
            Err(e) => Err(e),
        }
    }

    /// Append one entry linked to the last entry that parses. Returns it.
    pub fn append(&self, fields: &AuditFields) -> Result<Value, AuditError> {
        let mut last_at = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        if !BRIDGE_AUDIT_OUTCOMES.contains(&fields.outcome.as_str()) {
            return Err(AuditError::OutcomeUnknown);
        }
        if let Some(op) = &fields.operation_id {
            if !operation_id_ok(op) {
                return Err(AuditError::OperationIdInvalid);
            }
        }
        let text = self.load_text().map_err(AuditError::Io)?;
        let previous = parse_audit_lines(&text)
            .into_iter()
            .filter(OrderedValue::is_object)
            .last()
            .and_then(|e| e.get("sha256").and_then(OrderedValue::as_str).map(str::to_string));
        let at = (self.now)();
        let s = |v: &str| OrderedValue::String(v.to_string());
        let mut unsigned = vec![
            ("schema".to_string(), s(BRIDGE_AUDIT_SCHEMA)),
            ("at".to_string(), OrderedValue::Number(Number::from(at))),
            ("deviceId".to_string(), s(fields.device_id.as_deref().unwrap_or(""))),
            ("routeId".to_string(), s(bounded(fields.route_id.as_deref().unwrap_or("")))),
        ];
        if let Some(op) = &fields.operation_id {
            unsigned.push(("operationId".into(), s(op)));
        }
        if let Some(run) = fields.run_id.as_deref().filter(|v| !v.is_empty()) {
            unsigned.push(("runId".into(), s(bounded(run))));
        }
        if let Some(decision) = fields.decision.as_deref().filter(|v| !v.is_empty()) {
            unsigned.push(("decision".into(), s(bounded(decision))));
        }
        unsigned.push(("outcome".into(), s(&fields.outcome)));
        unsigned.push(("previousHash".into(), previous.map(OrderedValue::String).unwrap_or(OrderedValue::Null)));
        let unsigned = OrderedValue::Object(unsigned);
        let sha = hash_bridge_audit_entry(&unsigned);
        let OrderedValue::Object(mut entry) = unsigned else { unreachable!() };
        entry.push(("sha256".into(), OrderedValue::String(sha)));
        let entry = OrderedValue::Object(entry);
        let separator = if !text.is_empty() && !text.ends_with('\n') { "\n" } else { "" };
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(AuditError::Io)?;
        }
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&self.path).map_err(AuditError::Io)?;
        file.write_all(format!("{separator}{}\n", entry.stringify()).as_bytes()).map_err(AuditError::Io)?;
        *last_at = Some(at);
        Ok(entry.to_value())
    }

    /// The last `limit` entries (1..=200) and whether the whole chain is intact.
    pub fn read(&self, limit: Option<usize>) -> AuditRead {
        self.read_where(limit, |_| true)
    }

    /// The last `limit` entries of ONE device; the check covers the whole chain.
    pub fn read_device(&self, device_id: &str, limit: Option<usize>) -> AuditRead {
        self.read_where(limit, |entry| entry.get("deviceId").and_then(OrderedValue::as_str) == Some(device_id))
    }

    fn read_where(&self, limit: Option<usize>, keep: impl Fn(&OrderedValue) -> bool) -> AuditRead {
        let bounded = limit.filter(|l| *l > 0).unwrap_or(BRIDGE_AUDIT_READ_LIMIT).clamp(1, BRIDGE_AUDIT_READ_LIMIT);
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let text = match self.load_text() {
            Ok(text) => text,
            Err(_) => {
                return AuditRead { ok: false, entries: vec![], total: 0, chain_valid: false, corrupt_index: None, error: Some("audit_unreadable") }
            }
        };
        let entries = parse_audit_lines(&text);
        let check = verify_bridge_audit_chain(&entries);
        let kept: Vec<&OrderedValue> = entries.iter().filter(|entry| keep(entry)).collect();
        let start = kept.len().saturating_sub(bounded);
        let tail = kept[start..].iter().copied().filter(|e| matches!(e, OrderedValue::Object(_) | OrderedValue::Array(_))).map(shown).collect();
        match check {
            ChainCheck::Ok { .. } => AuditRead { ok: true, entries: tail, total: entries.len(), chain_valid: true, corrupt_index: None, error: None },
            ChainCheck::Broken { index, .. } => AuditRead {
                ok: false,
                entries: tail,
                total: entries.len(),
                chain_valid: false,
                corrupt_index: Some(index),
                error: Some("audit_chain_invalid"),
            },
        }
    }
}

/// CV-002: the audit `decision` of a phone's live permission change.
pub fn read_permission_audit_decision(body: &Value) -> Option<String> {
    let permission = body.get("permission")?;
    let contract = permission.get("contractId")?.as_str()?;
    let value = permission.get("value")?.as_str()?;
    let cut = |s: &str| s.encode_utf16().take(48).collect::<Vec<u16>>();
    Some(format!("permission:{}:{}", String::from_utf16_lossy(&cut(contract)), String::from_utf16_lossy(&cut(value))))
}

//! The audit chain, as every part reaches it.
//!
//! Part d owns the real chain (`audit.mjs`: hash-linked JSONL beside the
//! registry). Four parts append or read it, each through its own trait:
//! the listener reads it (`AuditReader`), the registry appends pair/revoke
//! (`DeviceAudit`), the routes append write outcomes (`policy::dispatch::
//! AuditSink`) and Web remote appends browser writes (`web_remote::
//! phone_dispatch::AuditSink`). All four are adapted here onto ONE trait,
//! [`AuditChain`], so part d implements one thing.
//!
//! [`FileAuditChain`] is the real chain: part d's `BridgeAuditLog` on
//! `audit-log.jsonl` beside the registry (server.mjs's default path).
//! [`MemoryAuditChain`] keeps the same entry shape and hash linking in memory,
//! for tests and a bridge with no profile.
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use std::path::{Path, PathBuf};

use crate::listener::{AuditReader, BoxFuture as ListenerFuture};
use crate::policy::dispatch::{AuditEntry, AuditSink as RouteAuditSink, BoxFuture as RouteFuture};
use crate::registry::{AuditFields, DeviceAudit};

/// `BRIDGE_AUDIT_SCHEMA`.
pub const BRIDGE_AUDIT_SCHEMA: &str = "codevalanche-mobile-bridge-audit-v1";
/// `BRIDGE_AUDIT_READ_LIMIT`.
pub const BRIDGE_AUDIT_READ_LIMIT: usize = 200;
/// `BRIDGE_AUDIT_OUTCOMES`: anything else is refused at append.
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

/// The fields of one append (`auditAppend(fields)` in server.mjs).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AuditRecord {
    pub device_id: String,
    pub route_id: String,
    pub operation_id: Option<String>,
    pub run_id: Option<String>,
    pub decision: Option<String>,
    pub outcome: String,
}

/// The audit chain part d provides.
pub trait AuditChain: Send + Sync + 'static {
    /// Append one entry. An error is logged by the caller, never fatal.
    fn append(&self, record: AuditRecord) -> Result<(), String>;
    /// `audit.read(limit)`: `{ok, entries, total, chainValid, ...}` verbatim.
    fn read(&self, limit: usize) -> Value;
    /// The same answer with the last `limit` entries of one device only.
    fn read_device(&self, device_id: &str, limit: usize) -> Value;
    /// `lastAppendAt`, ms since the epoch.
    fn last_append_at(&self) -> Option<u64>;
}

/// The unsigned entry, in audit.mjs's key order (the hash covers this text).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Unsigned<'a> {
    schema: &'a str,
    at: u64,
    device_id: &'a str,
    route_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    decision: Option<&'a str>,
    outcome: &'a str,
    previous_hash: Option<&'a str>,
}

#[derive(Serialize)]
struct Signed<'a> {
    #[serde(flatten)]
    unsigned: Unsigned<'a>,
    sha256: String,
}

fn lower_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Stand-in for part d: this session's entries, hash-linked, in memory.
pub struct MemoryAuditChain {
    entries: Mutex<Vec<Value>>,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl Default for MemoryAuditChain {
    fn default() -> Self {
        Self::new(Arc::new(now_ms))
    }
}

impl MemoryAuditChain {
    pub fn new(clock: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        Self { entries: Mutex::new(Vec::new()), clock }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Value>> {
        self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Every entry, oldest first (tests).
    pub fn entries(&self) -> Vec<Value> {
        self.lock().clone()
    }
}

impl AuditChain for MemoryAuditChain {
    fn append(&self, record: AuditRecord) -> Result<(), String> {
        if !BRIDGE_AUDIT_OUTCOMES.contains(&record.outcome.as_str()) {
            return Err("audit_outcome_unknown".into());
        }
        let mut entries = self.lock();
        let previous = entries
            .last()
            .and_then(|entry| entry.get("sha256"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let unsigned = Unsigned {
            schema: BRIDGE_AUDIT_SCHEMA,
            at: (self.clock)(),
            device_id: &record.device_id,
            route_id: &record.route_id,
            operation_id: record.operation_id.as_deref(),
            run_id: record.run_id.as_deref().filter(|id| !id.is_empty()),
            decision: record.decision.as_deref().filter(|text| !text.is_empty()),
            outcome: &record.outcome,
            previous_hash: previous.as_deref(),
        };
        let text = serde_json::to_string(&unsigned).map_err(|error| error.to_string())?;
        let sha256 = lower_hex(&Sha256::digest(text.as_bytes()));
        let entry = serde_json::to_value(Signed { unsigned, sha256 }).map_err(|error| error.to_string())?;
        entries.push(entry);
        Ok(())
    }

    fn read(&self, limit: usize) -> Value {
        let bounded = limit.clamp(1, BRIDGE_AUDIT_READ_LIMIT);
        let entries = self.lock();
        let start = entries.len().saturating_sub(bounded);
        json!({
            "ok": true,
            "entries": entries[start..].to_vec(),
            "total": entries.len(),
            "chainValid": true,
        })
    }

    fn read_device(&self, device_id: &str, limit: usize) -> Value {
        let bounded = limit.clamp(1, BRIDGE_AUDIT_READ_LIMIT);
        let entries = self.lock();
        let own: Vec<&Value> = entries.iter().filter(|entry| entry["deviceId"] == device_id).collect();
        json!({
            "ok": true,
            "entries": own[own.len().saturating_sub(bounded)..],
            "total": entries.len(),
            "chainValid": true,
        })
    }

    fn last_append_at(&self) -> Option<u64> {
        self.lock().last().and_then(|entry| entry.get("at")).and_then(Value::as_u64)
    }
}

/// `Number(limit) || BRIDGE_AUDIT_READ_LIMIT`, as audit.mjs reads the limit.
fn read_limit(limit: Option<&Value>) -> usize {
    let number = match limit {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(0.0),
        Some(Value::String(text)) => text.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    };
    if number.is_finite() && number >= 1.0 {
        (number.min(BRIDGE_AUDIT_READ_LIMIT as f64)) as usize
    } else {
        BRIDGE_AUDIT_READ_LIMIT
    }
}

/// One chain behind every audit trait the parts declared.
#[derive(Clone)]
pub struct SharedAudit(pub Arc<dyn AuditChain>);

impl SharedAudit {
    fn append_logged(&self, record: AuditRecord) {
        // A failed append is logged by the caller in Node and never fatal; the
        // stand-in only refuses unknown outcomes, which the parts never send.
        let _ = self.0.append(record);
    }
}

impl AuditReader for SharedAudit {
    fn read(&self, limit: Option<Value>) -> ListenerFuture<Value> {
        let chain = Arc::clone(&self.0);
        let limit = read_limit(limit.as_ref());
        Box::pin(async move { chain.read(limit) })
    }
    fn last_audit_at(&self) -> Option<u64> {
        self.0.last_append_at()
    }
}

impl DeviceAudit for SharedAudit {
    fn append(&self, entry: &AuditFields) -> Result<(), String> {
        self.0.append(AuditRecord {
            device_id: entry.device_id.clone(),
            route_id: entry.route_id.to_owned(),
            outcome: entry.outcome.to_owned(),
            decision: entry.decision.map(str::to_owned),
            ..AuditRecord::default()
        })
    }
}

impl RouteAuditSink for SharedAudit {
    fn append(&self, entry: AuditEntry) -> RouteFuture<'static, ()> {
        self.append_logged(AuditRecord {
            device_id: entry.device_id,
            route_id: entry.route_id,
            operation_id: None,
            run_id: entry.run_id,
            decision: entry.decision,
            outcome: entry.outcome.to_owned(),
        });
        Box::pin(async {})
    }
}

impl crate::web_remote::phone_dispatch::AuditSink for SharedAudit {
    fn append(&self, entry: Value) -> crate::web_remote::codec::BoxFuture<'_, ()> {
        let text = |key: &str| entry.get(key).and_then(Value::as_str).map(str::to_owned);
        self.append_logged(AuditRecord {
            device_id: text("deviceId").unwrap_or_default(),
            route_id: text("routeId").unwrap_or_default(),
            operation_id: text("operationId"),
            run_id: text("runId"),
            decision: text("decision"),
            outcome: text("outcome").unwrap_or_default(),
        });
        Box::pin(async {})
    }
}

/// `audit-log.jsonl` beside the registry (server.mjs: `auditPath` default).
pub fn audit_path_beside(registry_path: &Path) -> PathBuf {
    registry_path.parent().unwrap_or(Path::new(".")).join("audit-log.jsonl")
}

/// The real chain: part d's [`crate::audit::BridgeAuditLog`].
pub struct FileAuditChain(crate::audit::BridgeAuditLog);

impl FileAuditChain {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self(crate::audit::BridgeAuditLog::new(path))
    }
    pub fn beside(registry_path: &Path) -> Self {
        Self::new(audit_path_beside(registry_path))
    }
}

impl AuditChain for FileAuditChain {
    fn append(&self, record: AuditRecord) -> Result<(), String> {
        let fields = crate::audit::AuditFields {
            device_id: Some(record.device_id),
            route_id: Some(record.route_id),
            operation_id: record.operation_id,
            run_id: record.run_id,
            decision: record.decision,
            outcome: record.outcome,
        };
        self.0.append(&fields).map(|_| ()).map_err(|error| error.code().to_owned())
    }
    fn read(&self, limit: usize) -> Value {
        self.0.read(Some(limit)).to_json()
    }
    fn read_device(&self, device_id: &str, limit: usize) -> Value {
        self.0.read_device(device_id, Some(limit)).to_json()
    }
    fn last_append_at(&self) -> Option<u64> {
        self.0.last_append_at()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_link_by_hash_and_keep_audit_mjs_key_order() {
        let chain = MemoryAuditChain::new(Arc::new(|| 1_700_000_000_000));
        chain.append(AuditRecord { device_id: "dev_1".into(), route_id: "pair".into(), outcome: "device_paired".into(), ..Default::default() }).unwrap();
        chain.append(AuditRecord { device_id: "dev_1".into(), route_id: "companion-run-start".into(), run_id: Some("run_1".into()), outcome: "write_relayed".into(), ..Default::default() }).unwrap();
        let entries = chain.entries();
        assert_eq!(entries[0]["previousHash"], Value::Null);
        assert_eq!(entries[1]["previousHash"], entries[0]["sha256"]);
        // The hash covers JSON.stringify(unsigned) in audit.mjs's order.
        let unsigned = r#"{"schema":"codevalanche-mobile-bridge-audit-v1","at":1700000000000,"deviceId":"dev_1","routeId":"pair","outcome":"device_paired","previousHash":null}"#;
        assert_eq!(entries[0]["sha256"], json!(lower_hex(&Sha256::digest(unsigned.as_bytes()))));
        assert!(chain.append(AuditRecord { outcome: "made_up".into(), ..Default::default() }).is_err());
        let read = chain.read(1);
        assert_eq!(read["total"], json!(2));
        assert_eq!(read["entries"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn the_read_limit_is_read_as_audit_mjs_reads_it() {
        assert_eq!(read_limit(None), 200);
        assert_eq!(read_limit(Some(&json!(5))), 5);
        assert_eq!(read_limit(Some(&json!(1000))), 200);
        assert_eq!(read_limit(Some(&json!("abc"))), 200);
    }

    #[test]
    fn the_file_chain_is_part_ds_jsonl_beside_the_registry_and_reads_back_linked() {
        let dir = tempfile::tempdir().unwrap();
        let registry = dir.path().join("bridge").join("devices.json");
        let chain = FileAuditChain::beside(&registry);
        for outcome in ["device_paired", "write_relayed"] {
            chain
                .append(AuditRecord { device_id: "dev_0123456789abcdef".into(), route_id: "pair".into(), outcome: outcome.into(), ..AuditRecord::default() })
                .unwrap();
        }
        assert_eq!(
            chain.append(AuditRecord { outcome: "made_up".into(), ..AuditRecord::default() }),
            Err("audit_outcome_unknown".to_owned())
        );
        let read = chain.read(200);
        assert_eq!((read["ok"].clone(), read["total"].clone(), read["chainValid"].clone()), (json!(true), json!(2), json!(true)));
        assert_eq!(read["entries"][1]["previousHash"], read["entries"][0]["sha256"]);
        assert!(dir.path().join("bridge").join("audit-log.jsonl").is_file());
        assert!(chain.last_append_at().is_some());
    }
}

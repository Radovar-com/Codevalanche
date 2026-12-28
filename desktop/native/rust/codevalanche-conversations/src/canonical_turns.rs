//! Verified read-only canonical transcript evidence and additive domain migration.
//! Reservation and execution writes remain with the runtime authority.
pub use crate::imports::raw::Json;
use crate::{Context, Error, Result};
use codevalanche_conversation_import::JsString;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
#[path = "canonical_turns_contract.rs"]
mod contract;
#[path = "canonical_turns_io.rs"]
mod io;
#[path = "canonical_turns_journal.rs"]
mod journal;
#[path = "canonical_turns_migration.rs"]
mod migration;
pub use journal::{parse_journal, Journal};
pub use migration::{is_stage, publish_legacy, MigrationOutcome};
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub tenant_id: JsString,
    pub workspace_id: JsString,
    pub conversation_id: JsString,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Domains {
    Canonical,
    Legacy,
}
#[derive(Clone, Debug, Serialize)]
pub struct HashDomains {
    pub identity: String,
    pub record: String,
    pub tenant: String,
    pub workspace: String,
    pub conversation: String,
}
impl Domains {
    pub fn values(self) -> HashDomains {
        let p = if self == Self::Canonical {
            "codevalanche"
        } else {
            "creator"
        };
        HashDomains {
            identity: format!("{p}-conversation-turn-identity-v1"),
            record: format!("{p}-conversation-turn-record-v1"),
            tenant: format!("{p}-conversation-turn-tenant-v1"),
            workspace: format!("{p}-conversation-turn-workspace-v1"),
            conversation: format!("{p}-conversation-turn-conversation-v1"),
        }
    }
}
/// Optional host resource limits. Defaults impose no new history/count cap.
#[derive(Clone, Copy, Debug, Default)]
pub struct Limits {
    pub max_bytes: Option<u64>,
    pub max_records: Option<usize>,
    pub max_line_bytes: Option<usize>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerPaths {
    pub root_dir: PathBuf,
    pub storage_root: PathBuf,
    pub ledger_dir: PathBuf,
    pub ledger_file: PathBuf,
    pub identity_hash: String,
    pub domains: HashDomains,
}
pub struct ReadSnapshot {
    pub snapshot: Option<Json>,
    pub version: String,
}
impl ReadSnapshot {
    pub fn evidence(&self) -> Json {
        match &self.snapshot {
            None => object([("state", string("missing"))]),
            Some(s) if s.get("repairedTornTail").bool() => {
                object([("state", string("unavailable"))])
            }
            Some(s) => object([("state", string("available")), ("snapshot", s.clone())]),
        }
    }
    pub fn into_evidence(self) -> Json {
        match self.snapshot {
            None => object([("state", string("missing"))]),
            Some(s) if s.get("repairedTornTail").bool() => {
                object([("state", string("unavailable"))])
            }
            Some(s) => object([("state", string("available")), ("snapshot", s)]),
        }
    }
}
pub fn paths(root: &Path, identity: &Identity, domains: Domains) -> Result<LedgerPaths> {
    contract::identity(identity)?;
    if !root.is_absolute() {
        return Err(error("invalid_input", "rootDir"));
    }
    let d = domains.values();
    let storage = root.join("conversation-turn-ledgers-v1");
    let ledger = storage
        .join(hash_segment(&d.tenant, &identity.tenant_id))
        .join(hash_segment(&d.workspace, &identity.workspace_id))
        .join(hash_segment(&d.conversation, &identity.conversation_id));
    Ok(LedgerPaths {
        root_dir: root.into(),
        storage_root: storage,
        ledger_file: ledger.join("turns.jsonl"),
        ledger_dir: ledger,
        identity_hash: identity_hash(identity, domains)?,
        domains: d,
    })
}
pub fn identity_hash(identity: &Identity, domains: Domains) -> Result<String> {
    contract::identity(identity)?;
    Ok(sha_json(&Json::Array(vec![
        string(&domains.values().identity),
        Json::String(identity.tenant_id.clone()),
        Json::String(identity.workspace_id.clone()),
        Json::String(identity.conversation_id.clone()),
    ])))
}
pub fn hash_segment(domain: &str, value: &JsString) -> String {
    let mut input = JsString::from(format!("{domain}:"));
    input.push(value);
    hash_text(&input)
}
/// Node crypto's UTF-8 conversion replaces isolated UTF-16 units. This is a
/// crypto input only; stored content always retains its original code units.
pub fn hash_text(value: &JsString) -> String {
    hash_bytes(value.to_utf8_lossy().as_bytes())
}
pub fn hash_bytes(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}
pub fn stable_json(value: &Json) -> String {
    fn sorted(value: &Json) -> Json {
        match value {
            Json::Array(a) => Json::Array(a.iter().map(sorted).collect()),
            Json::Object(m) => {
                let mut entries = m.iter().collect::<Vec<_>>();
                entries.sort_by(|(a, _), (b, _)| a.cmp(b));
                Json::Object(
                    entries
                        .into_iter()
                        .map(|(k, v)| (k.clone(), sorted(v)))
                        .collect(),
                )
            }
            _ => value.clone(),
        }
    }
    sorted(value).stringify(false)
}
pub fn sha_json(value: &Json) -> String {
    hash_bytes(stable_json(value).as_bytes())
}
pub fn record_digest(unsigned: &Json, domains: Domains) -> String {
    sha_json(&Json::Array(vec![
        string(&domains.values().record),
        unsigned.clone(),
    ]))
}
pub fn build_hashes(user: &Json, assistant: &Json, facts: &Json) -> Result<Json> {
    contract::build_hashes(user, assistant, facts)
}
pub fn read_existing(ctx: &Context, wid: &str, cid: &str) -> Result<ReadSnapshot> {
    ctx.workspace(wid, "workspace.read")?;
    let identity = Identity {
        tenant_id: ctx.projects.tenant_id.as_str().into(),
        workspace_id: wid.into(),
        conversation_id: cid.into(),
    };
    read_at(
        &ctx.projects.profile_dir.join("context-os"),
        &identity,
        Limits::default(),
    )
}
pub fn read_at(root: &Path, identity: &Identity, limits: Limits) -> Result<ReadSnapshot> {
    let canonical = paths(root, identity, Domains::Canonical)?;
    let mut bytes = io::length(root, &canonical.ledger_file)?;
    if bytes == 0 {
        publish_legacy(root, identity, limits)?;
        bytes = io::length(root, &canonical.ledger_file)?;
    }
    if bytes == 0 {
        return Ok(ReadSnapshot {
            snapshot: None,
            version: "absent".into(),
        });
    }
    let (state, version) = io::scan(
        root,
        &canonical.ledger_file,
        identity,
        Domains::Canonical,
        limits,
        true,
        false,
        |_| Ok(()),
    )?;
    Ok(ReadSnapshot {
        snapshot: Some(state.into_snapshot()),
        version: format!("sha256:{version}"),
    })
}
pub(super) fn error(code: &str, detail: &str) -> Error {
    Error::new(
        500,
        code,
        if detail.is_empty() {
            code.into()
        } else {
            format!("{code}:{detail}")
        },
    )
}
pub(super) fn corrupt(detail: impl AsRef<str>) -> Error {
    error("ledger_corrupt", detail.as_ref())
}
pub(super) fn object<const N: usize>(fields: [(&str, Json); N]) -> Json {
    Json::Object(
        fields
            .into_iter()
            .map(|(k, v)| (JsString::from(k), v))
            .collect(),
    )
}
pub(super) fn string(value: &str) -> Json {
    Json::String(value.into())
}
pub(super) fn number(value: usize) -> Json {
    Json::Number(value as f64)
}
pub(super) fn has(value: &Json, key: &str) -> bool {
    value
        .object()
        .is_some_and(|m| m.contains_key(&JsString::from(key)))
}
pub(super) fn null(value: &Json) -> bool {
    matches!(value, Json::Null)
}
pub(super) fn truthy(value: &Json) -> bool {
    match value {
        Json::Null => false,
        Json::Bool(v) => *v,
        Json::Number(n) => *n != 0.0 && !n.is_nan(),
        Json::String(s) => !s.is_empty(),
        _ => true,
    }
}
pub(super) fn insert(value: &mut Json, key: &str, child: Json) {
    if let Json::Object(m) = value {
        m.insert(key.into(), child);
    }
}
pub(super) fn without(value: &Json, keys: &[&str]) -> Json {
    Json::Object(
        value
            .object()
            .into_iter()
            .flat_map(|m| m.iter())
            .filter(|(k, _)| !keys.iter().any(|name| *k == &JsString::from(*name)))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    )
}

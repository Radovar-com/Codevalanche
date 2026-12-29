//! Read and verify canonical turn acceptance, including the additive legacy
//! domain migration. An unverifiable chain grants no projection authority.
use crate::{Context, Result, registry, s};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};
fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
fn stable(v: &Value) -> Value {
    match v {
        Value::Object(o) => {
            let mut keys: Vec<_> = o.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            Value::Object(
                keys.into_iter()
                    .map(|k| (k.clone(), stable(&o[k])))
                    .collect(),
            )
        }
        Value::Array(a) => Value::Array(a.iter().map(stable).collect()),
        _ => v.clone(),
    }
}
fn digest(v: &Value) -> String {
    hash(serde_json::to_vec(&stable(v)).unwrap())
}
fn path(profile: &Path, tenant: &str, workspace: &str, id: &str, domain: &str) -> PathBuf {
    profile
        .join("context-os/conversation-turn-ledgers-v1")
        .join(hash(format!(
            "{domain}-conversation-turn-tenant-v1:{tenant}"
        )))
        .join(hash(format!(
            "{domain}-conversation-turn-workspace-v1:{workspace}"
        )))
        .join(hash(format!(
            "{domain}-conversation-turn-conversation-v1:{id}"
        )))
        .join("turns.jsonl")
}
fn identity_hash(tenant: &str, workspace: &str, id: &str, domain: &str) -> String {
    digest(&json!([
        format!("{domain}-conversation-turn-identity-v1"),
        tenant,
        workspace,
        id
    ]))
}
pub(crate) fn accepted(c: &Context, workspace: &str, id: &str) -> Vec<Value> {
    read(c, workspace, id).unwrap_or_default()
}
fn read(c: &Context, workspace: &str, id: &str) -> Result<Vec<Value>> {
    let Some(profile) = &c.profile_dir else {
        return Ok(vec![]);
    };
    let canonical = path(profile, &c.tenant_id, workspace, id, "codevalanche");
    registry::checked(&canonical)?;
    let source = fs::read(&canonical).unwrap_or_default();
    let bytes = if source.is_empty() {
        let legacy = path(profile, &c.tenant_id, workspace, id, "creator");
        registry::checked(&legacy)?;
        let source = fs::read(&legacy).unwrap_or_default();
        if source.is_empty() {
            return Ok(vec![]);
        }
        let records = verify(&source, c, workspace, id, "creator")?;
        let mut map: HashMap<String, String> = HashMap::new();
        let mut previous = Value::Null;
        let mut rewritten = vec![];
        for mut record in records {
            let old = s(&record["digest"]).to_owned();
            record.as_object_mut().unwrap().remove("digest");
            record["identityHash"] =
                json!(identity_hash(&c.tenant_id, workspace, id, "codevalanche"));
            record["prevDigest"] = previous;
            if !record["baseDigest"].is_null() {
                record["baseDigest"] = json!(
                    map.get(s(&record["baseDigest"]))
                        .ok_or("legacy digest missing")?
                )
            }
            for key in ["baseWatermark", "parentWatermark"] {
                if let Some(value) = record[key].as_str() {
                    let mut fields = value.split(':');
                    if fields.next() != Some("ctv1") {
                        return Err("invalid legacy watermark".into());
                    }
                    let rev = fields.next().ok_or("watermark revision")?;
                    let old = fields.next().ok_or("watermark digest")?;
                    record[key] = json!(format!(
                        "ctv1:{rev}:{}",
                        map.get(old).ok_or("legacy watermark missing")?
                    ));
                }
            }
            let new = digest(&json!(["codevalanche-conversation-turn-record-v1", record]));
            map.insert(old, new.clone());
            previous = json!(new);
            record["digest"] = previous.clone();
            rewritten.extend(serde_json::to_vec(&record).unwrap());
            rewritten.push(b'\n');
        }
        verify(&rewritten, c, workspace, id, "codevalanche")?;
        let parent = canonical.parent().ok_or("ledger parent")?;
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        registry::checked(parent)?;
        let temp = stage(parent, &rewritten).map_err(|e| e.to_string())?;
        let publication = codevalanche_fs_journal::atomic::publish_staged_no_replace(&temp, &canonical);
        if publication.is_err() && fs::metadata(&canonical).is_ok_and(|m| m.len() == 0) {
            codevalanche_fs_journal::atomic::write_atomic(
                &canonical,
                &rewritten,
                &codevalanche_fs_journal::atomic::AtomicWriteOptions::durable(),
                &codevalanche_fs_journal::FsLimits::default(),
            )
            .map_err(|e| e.to_string())?;
        }
        let _ = fs::remove_file(&temp);
        fs::read(&canonical).map_err(|e| e.to_string())?
    } else {
        source
    };
    Ok(verify(&bytes, c, workspace, id, "codevalanche")?
        .into_iter()
        .filter(|v| s(&v["type"]) == "accepted")
        .collect())
}
/// Writes the ledger under a name of its own. A process number comes back after a restart, so a
/// name left by a crash is passed over, and two openings of one history never share a name.
fn stage(parent: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let mut tries = 0..64;
    loop {
        let serial = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let name = parent.join(format!("turns.jsonl.{}-{serial}.migration.tmp", std::process::id()));
        match codevalanche_fs_journal::atomic::create_new_file(&name, bytes) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && tries.next().is_some() => {}
            written => return written.map(|()| name),
        }
    }
}
fn verify(
    bytes: &[u8],
    c: &Context,
    workspace: &str,
    id: &str,
    domain: &str,
) -> Result<Vec<Value>> {
    if bytes.last() != Some(&b'\n') {
        return Err("torn turn ledger tail".into());
    }
    let source = std::str::from_utf8(bytes).map_err(|e| e.to_string())?;
    let identity = json!({"tenantId":c.tenant_id,"workspaceId":workspace,"conversationId":id});
    let identity_hash = identity_hash(&c.tenant_id, workspace, id, domain);
    let mut previous = Value::Null;
    let mut records = vec![];
    let mut active: Option<Value> = None;
    let mut head = Value::Null;
    let mut bindings = HashSet::new();
    let mut runs = HashSet::new();
    for (index, line) in source[..source.len() - 1].split('\n').enumerate() {
        let record: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
        if record["v"] != 1
            || record["rev"] != index + 1
            || record["identity"] != identity
            || s(&record["identityHash"]) != identity_hash
            || record["prevDigest"] != previous
        {
            return Err("turn ledger chain identity mismatch".into());
        }
        let mut unsigned = record.clone();
        unsigned
            .as_object_mut()
            .ok_or("record object")?
            .remove("digest");
        if s(&record["digest"])
            != digest(&json!([
                format!("{domain}-conversation-turn-record-v1"),
                unsigned
            ]))
        {
            return Err("turn ledger checksum mismatch".into());
        }
        if chrono::DateTime::parse_from_rfc3339(s(&record["at"])).is_err() {
            return Err("turn ledger date invalid".into());
        }
        validate(&record)?;
        match s(&record["type"]) {
            "initialized" => {
                if index != 0 {
                    return Err("duplicate turn initialization".into());
                }
                if !record["branchAnchor"].is_null() {
                    head = record["branchAnchor"]["sourceWatermark"].clone();
                }
            }
            "reserved" => {
                if index == 0 || active.is_some() || record["baseWatermark"] != head {
                    return Err("turn reservation CAS mismatch".into());
                }
                for key in ["reservationId", "driverRunId", "turnKey"] {
                    let value = s(&record[key]);
                    if value.is_empty() || !bindings.insert(format!("{key}:{value}")) {
                        return Err("duplicate turn binding".into());
                    }
                }
                active = Some(record.clone());
            }
            "recovered" | "aborted" | "accepted" => {
                let reserved = active.as_ref().ok_or("turn reservation missing")?;
                for key in ["reservationId", "driverRunId", "turnKey"] {
                    if record[key] != reserved[key] {
                        return Err("turn transition binding mismatch".into());
                    }
                }
                if s(&record["type"]) == "accepted" {
                    if record["baseRevision"] != reserved["baseRevision"]
                        || record["baseDigest"] != reserved["baseDigest"]
                        || record["parentWatermark"] != head
                        || !runs.insert(s(&record["runId"]).to_owned())
                    {
                        return Err("turn acceptance CAS mismatch".into());
                    }
                    for (key, label) in [
                        ("userMessage", "user-message-v1"),
                        ("assistantMessage", "assistant-message-v1"),
                    ] {
                        let message = &record[key];
                        if s(&message["id"]).is_empty()
                            || !message["body"].is_string()
                            || chrono::DateTime::parse_from_rfc3339(s(&message["createdAt"]))
                                .is_err()
                        {
                            return Err("canonical message invalid".into());
                        }
                        let clean = json!({"id":message["id"],"body":message["body"],"createdAt":message["createdAt"]});
                        let hashkey = if key == "userMessage" {
                            "userMessageHash"
                        } else {
                            "assistantMessageHash"
                        };
                        if s(&record["hashes"][hashkey]) != digest(&json!([label, clean])) {
                            return Err("canonical content hash mismatch".into());
                        }
                    }
                    let facts = record["replayFacts"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    for fact in &facts {
                        if s(&fact["contentHash"]) != hash(s(&fact["content"])) {
                            return Err("replay fact checksum mismatch".into());
                        }
                    }
                    let contexts: Vec<_> = facts
                        .iter()
                        .filter(|v| s(&v["kind"]) == "context")
                        .cloned()
                        .collect();
                    if s(&record["hashes"]["contextHash"])
                        != digest(&json!(["context-facts-v1", contexts]))
                    {
                        return Err("canonical context hash mismatch".into());
                    }
                    let tools: Vec<_> = facts
                        .iter()
                        .filter(|v| s(&v["kind"]) == "tool")
                        .cloned()
                        .collect();
                    let tool_hash = if tools.is_empty() {
                        Value::Null
                    } else {
                        json!(digest(&json!(["tool-facts-v1", tools])))
                    };
                    if record["hashes"]["toolResultHash"] != tool_hash {
                        return Err("canonical tool hash mismatch".into());
                    }
                    head = json!(format!("ctv1:{}:{}", index + 1, s(&record["digest"])));
                    active = None;
                } else if s(&record["type"]) == "aborted" {
                    active = None;
                }
            }
            _ => return Err("unknown turn record".into()),
        }
        previous = record["digest"].clone();
        records.push(record);
    }
    Ok(records)
}
fn identifier(v: &Value) -> bool {
    let t = s(v);
    !t.is_empty()
        && t.encode_utf16().count() <= 256
        && t.trim() == t
        && !t.chars().any(|c| c < ' ' || c == '\u{7f}')
}
fn validate(r: &Value) -> Result<()> {
    let kind = s(&r["type"]);
    if kind == "initialized" {
        if r.get("branchAnchor").is_none() {
            return Err("missing branch anchor".into());
        }
        if !r["branchAnchor"].is_null() {
            let anchor = &r["branchAnchor"];
            for key in ["tenantId", "workspaceId", "conversationId"] {
                if !identifier(&anchor["sourceIdentity"][key]) {
                    return Err("invalid branch identity".into());
                }
            }
            watermark(&anchor["sourceWatermark"])?;
        }
        return Ok(());
    }
    for key in ["reservationId", "driverRunId", "turnKey"] {
        if !identifier(&r[key]) {
            return Err("invalid turn identifier".into());
        }
    }
    if ["reserved", "accepted"].contains(&kind) {
        let rev = r["baseRevision"].as_u64().ok_or("invalid base revision")?;
        let mark = if kind == "accepted" {
            &r["parentWatermark"]
        } else {
            &r["baseWatermark"]
        };
        if mark.is_null() {
            if rev != 0 || !r["baseDigest"].is_null() {
                return Err("invalid null base".into());
            }
        } else {
            let (base, digest) = watermark(mark)?;
            if base != rev || s(&r["baseDigest"]) != digest {
                return Err("invalid base tuple".into());
            }
        }
    }
    if ["reserved", "recovered"].contains(&kind)
        && (r["owner"]["pid"].as_u64().is_none_or(|pid| pid == 0)
            || s(&r["owner"]["host"]).is_empty()
            || r["owner"]["processStartedAtMs"].as_f64().is_none()
            || chrono::DateTime::parse_from_rfc3339(s(&r["expiresAt"])).is_err())
    {
        return Err("invalid turn reservation owner".into());
    }
    if kind == "aborted" && !["caller", "stale_recovered"].contains(&s(&r["reason"])) {
        return Err("invalid abort reason".into());
    }
    if kind == "accepted" {
        if !identifier(&r["runId"]) {
            return Err("invalid accepted run".into());
        }
        let executed = &r["executed"];
        for key in [
            "providerId",
            "selectedModelId",
            "executedModelId",
            "requestedMode",
            "resolvedMode",
        ] {
            if !identifier(&executed[key]) {
                return Err("invalid executed metadata".into());
            }
        }
        if !executed["reasoningEffort"].is_null() && !identifier(&executed["reasoningEffort"]) {
            return Err("invalid executed reasoning".into());
        }
        let start = chrono::DateTime::parse_from_rfc3339(s(&executed["startedAt"]))
            .map_err(|_| "invalid executed start")?;
        let end = chrono::DateTime::parse_from_rfc3339(s(&executed["completedAt"]))
            .map_err(|_| "invalid executed end")?;
        if end < start
            || !executed["fallbackUsed"].is_boolean()
            || ![
                "completed",
                "completed_with_warnings",
                "failed",
                "cancelled",
            ]
            .contains(&s(&executed["terminalStatus"]))
        {
            return Err("invalid executed status".into());
        }
        if !executed["responseContract"].is_null() {
            let contract = &executed["responseContract"];
            if !["valid", "recovered", "fallback"].contains(&s(&contract["status"]))
                || contract["invocationCount"]
                    .as_u64()
                    .is_none_or(|v| !(1..=16).contains(&v))
                || (!contract["issue"].is_null()
                    && (s(&contract["issue"]).is_empty()
                        || s(&contract["issue"]).encode_utf16().count() > 4000))
            {
                return Err("invalid response contract".into());
            }
        }
        for key in ["userMessage", "assistantMessage"] {
            if !identifier(&r[key]["id"])
                || r[key]["body"]
                    .as_str()
                    .is_none_or(|v| v.encode_utf16().count() > 1_000_000)
            {
                return Err("invalid canonical message".into());
            }
        }
        let empty = vec![];
        let facts = if r.get("replayFacts").is_none() {
            &empty
        } else {
            r["replayFacts"].as_array().ok_or("invalid replay facts")?
        };
        let mut total = 0;
        for fact in facts {
            total += s(&fact["content"]).encode_utf16().count();
            if !["context", "tool"].contains(&s(&fact["kind"]))
                || !identifier(&fact["source"])
                || fact["content"]
                    .as_str()
                    .is_none_or(|v| v.encode_utf16().count() > 32000)
            {
                return Err("invalid replay fact".into());
            }
        }
        if facts.len() > 64 || total > 256000 {
            return Err("replay fact budget".into());
        }
        if !r["providerOpaqueReference"].is_null() {
            let p = &r["providerOpaqueReference"];
            if !identifier(&p["kind"])
                || s(&p["opaque"]).is_empty()
                || s(&p["opaque"]).encode_utf16().count() > 4096
            {
                return Err("invalid opaque provider reference".into());
            }
        }
    }
    Ok(())
}
fn watermark(v: &Value) -> Result<(u64, &str)> {
    let mut p = s(v).split(':');
    if p.next() != Some("ctv1") {
        return Err("invalid watermark domain".into());
    }
    let revision = p
        .next()
        .ok_or("watermark revision")?
        .parse::<u64>()
        .map_err(|_| "watermark revision")?;
    let digest = p.next().ok_or("watermark digest")?;
    if revision == 0
        || revision > 9_007_199_254_740_991
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        || p.next().is_some()
    {
        return Err("invalid watermark".into());
    }
    Ok((revision, digest))
}

#[cfg(test)]
#[path = "canonical_tests.rs"]
mod canonical_tests;

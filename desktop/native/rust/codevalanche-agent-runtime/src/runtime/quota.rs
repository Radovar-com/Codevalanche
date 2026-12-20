//! Quota identity and replay-safety decisions shared by the checkpoint owner.
use serde_json::Value;
use sha2::{Digest, Sha256};

#[path = "quota_request.rs"]
mod request;
pub use request::{canonical_request, checkpoint_id, resume_policy};

use codevalanche_agent_control::canonical_json;
use codevalanche_fs_journal::atomic as fs_atomic;
use codevalanche_projects::fs as projects_fs;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, String>;
const PREFIX: &str = "codevalanche-workspace-subscription-quota-";
fn fail() -> String {
    "workspace_subscription_quota_integrity_invalid".into()
}
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn sha256_hex(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn valid_effect(value: &Value) -> bool {
    match value["status"].as_str() {
        Some("unavailable") => value["reason"].as_str().is_some_and(|s| !s.is_empty()),
        Some("available") => {
            sha256_hex(&value["sha256"])
                && ["fileCount", "totalBytes"].iter().all(|k| {
                    value[*k]
                        .as_u64()
                        .is_some_and(|n| n <= 9_007_199_254_740_991)
                })
        }
        _ => false,
    }
}
fn digest(v: &Value) -> String {
    hash(canonical_json(v).as_bytes())
}
fn tag(v: &Value, name: &str) -> bool {
    let expected = format!("{PREFIX}{name}/v1");
    let legacy = format!("creator-workspace-subscription-quota-{name}/v1");
    v["format"] == expected || v["format"] == legacy
}
fn read_json(path: &Path) -> Result<Value> {
    projects_fs::read_json(path).map_err(|_| fail())
}
fn read_lines(path: &Path) -> Result<Vec<Value>> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(fail()),
    };
    raw.lines()
        .filter(|s| !s.is_empty())
        .map(|s| serde_json::from_str(s).map_err(|_| fail()))
        .collect()
}

#[cfg(test)]
mod line_read_tests {
    use super::*;

    #[test]
    fn quota_journal_read_preserves_order_and_rejects_unreadable_inputs() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("journal.jsonl");
        assert_eq!(read_lines(&file).unwrap(), Vec::<Value>::new());

        fs::write(&file, "{\"sequence\":2}\r\n\r\n{\"sequence\":1}\r\n").unwrap();
        assert_eq!(
            read_lines(&file).unwrap(),
            [serde_json::json!({"sequence": 2}), serde_json::json!({"sequence": 1})],
        );

        fs::write(&file, "{}\nnot-json\n").unwrap();
        assert_eq!(read_lines(&file), Err(fail()));
        fs::write(&file, [0xff]).unwrap();
        assert_eq!(read_lines(&file), Err(fail()));
        assert_eq!(read_lines(directory.path()), Err(fail()));
    }
}
fn mac(key: &[u8], v: &Value) -> String {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(canonical_json(v).as_bytes());
    let mut outer = Sha256::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    format!("{:x}", outer.finalize())
}
fn verify_mac(key: &[u8], record: &Value) -> Result<()> {
    let sig = record["signature"]["value"].as_str().ok_or_else(fail)?;
    if record["signature"]["algorithm"] != "hmac-sha256" || sig.len() != 64 {
        return Err(fail());
    }
    let mut unsigned = record.clone();
    unsigned
        .as_object_mut()
        .ok_or_else(fail)?
        .remove("signature");
    let expected = mac(key, &unsigned);
    if expected
        .bytes()
        .zip(sig.bytes())
        .fold(0u8, |a, (x, y)| a | (x ^ y))
        != 0
    {
        return Err(fail());
    }
    Ok(())
}
fn key(path: &Path) -> Result<Vec<u8>> {
    let text = fs::read_to_string(path)
        .map_err(|_| "workspace_subscription_quota_authority_key_missing".to_string())?;
    let s = text.trim();
    if s.len() != 64
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(fail());
    }
    (0..32)
        .map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|_| fail()))
        .collect()
}
fn append(path: &Path, v: &Value) -> Result<()> {
    let mut f = fs_atomic::open_append(path).map_err(|_| fail())?;
    f.write_all(format!("{}\n", projects_fs::json_stringify(v, false)).as_bytes())
        .map_err(|_| fail())?;
    f.sync_all().map_err(|_| fail())
}
fn atomic(path: &Path, v: &Value) -> Result<()> {
    projects_fs::write_json(path, v).map_err(|_| fail())
}

pub struct QuotaLedger {
    metadata: PathBuf,
    authority: PathBuf,
    id: String,
}
impl QuotaLedger {
    pub fn open(metadata: &Path, authority: &Path, id: &str) -> Result<Self> {
        if !metadata.is_absolute()
            || !authority.is_absolute()
            || id.len() != 44
            || !id.starts_with("csq_")
            || !id[4..]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(fail());
        }
        projects_fs::assert_physical_directory(metadata).map_err(|_| fail())?;
        projects_fs::assert_physical_directory(authority).map_err(|_| fail())?;
        Ok(Self {
            metadata: metadata.into(),
            authority: authority.into(),
            id: id.into(),
        })
    }
    fn checked(&self, root: &Path, relative: &str, write: bool) -> Result<PathBuf> {
        projects_fs::checked_path(root, relative, write).map_err(|_| fail())
    }
    fn local(&self, suffix: &str, write: bool) -> Result<PathBuf> {
        self.checked(
            &self.metadata,
            &format!("subscription-quota/checkpoints/{}/{}", self.id, suffix),
            write,
        )
    }
    fn anchor(&self, write: bool) -> Result<PathBuf> {
        self.checked(
            &self.metadata,
            &format!("subscription-quota/anchors/{}.jsonl", self.id),
            write,
        )
    }
    fn authority(&self, write: bool) -> Result<PathBuf> {
        self.checked(&self.authority, &format!("{}.jsonl", self.id), write)
    }
    fn key(&self) -> Result<Vec<u8>> {
        key(&self.checked(&self.authority, "authority.key", false)?)
    }
    fn object(&self, reference: &Value) -> Result<Value> {
        let relative = reference["path"].as_str().ok_or_else(fail)?;
        let path = self.local(relative, false)?;
        let bytes = fs::read(path).map_err(|_| fail())?;
        if reference["sha256"] != hash(&bytes)
            || reference["bytes"].as_u64() != Some(bytes.len() as u64)
        {
            return Err(fail());
        }
        serde_json::from_slice(&bytes).map_err(|_| fail())
    }
    fn lock(&self) -> Result<QuotaLock> {
        let lock = self.checked(
            &self.metadata,
            &format!("subscription-quota/locks/{}.lock", self.id),
            true,
        )?;
        QuotaLock::take(&lock)
    }
    pub fn read(&self) -> Result<Option<Value>> {
        let _guard = self.lock()?;
        self.replay()?;
        self.read_locked()
    }
    fn read_locked(&self) -> Result<Option<Value>> {
        let ptr = self.local("state-pointer.json", false)?;
        let journal = self.local("journal.jsonl", false)?;
        let anchor = self.anchor(false)?;
        let authority = self.authority(false)?;
        if !ptr.exists() {
            if journal.exists() || anchor.exists() || authority.exists() {
                return Err(fail());
            }
            return Ok(None);
        }
        let pointer = read_json(&ptr)?;
        if !tag(&pointer, "pointer") {
            return Err(fail());
        }
        let events = read_lines(&journal)?;
        let anchors = read_lines(&anchor)?;
        let authorities = read_lines(&authority)?;
        if events.is_empty() || events.len() != anchors.len() || events.len() != authorities.len() {
            return Err(fail());
        }
        self.validate_chains(&events, &anchors, &authorities)?;
        let mut states = Vec::new();
        for event in &events {
            let state = self.object(&event["state"])?;
            self.validate_state(&state)?;
            states.push(state);
        }
        self.validate_history(&events, &states)?;
        if pointer["state"] != events.last().ok_or_else(fail)?["state"] {
            return Err(fail());
        }
        Ok(states.pop().map(|mut state| {
            state["format"] = serde_json::json!(format!("{PREFIX}checkpoint/v1"));
            state
        }))
    }
    fn validate_chains(
        &self,
        events: &[Value],
        anchors: &[Value],
        authorities: &[Value],
    ) -> Result<()> {
        let key = self.key()?;
        let mut previous = "0".repeat(64);
        let mut authority_previous = previous.clone();
        for (i, event) in events.iter().enumerate() {
            if !tag(event, "event")
                || event["index"] != (i + 1)
                || event["previousSha256"] != previous
                || event["recordedAt"].as_str().is_none()
            {
                return Err(fail());
            }
            time(event["recordedAt"].as_str().ok_or_else(fail)?)?;
            let head = digest(event);
            if let Some(anchor) = anchors.get(i) {
                if !tag(anchor, "anchor")
                    || anchor["index"] != (i + 1)
                    || anchor["journalHeadSha256"] != head
                    || anchor["state"] != event["state"]
                    || anchor["recordedAt"] != event["recordedAt"]
                {
                    return Err(fail());
                }
            }
            if let Some(a) = authorities.get(i) {
                if !tag(a, "authority")
                    || a["index"] != (i + 1)
                    || a["previousSha256"] != authority_previous
                    || a["journalHeadSha256"] != head
                    || a["stateSha256"] != event["state"]["sha256"]
                    || a["recordedAt"] != event["recordedAt"]
                {
                    return Err(fail());
                }
                verify_mac(&key, a)?;
                authority_previous = digest(a);
            }
            previous = head;
        }
        if anchors.len() > events.len() || authorities.len() > events.len() {
            return Err(fail());
        }
        Ok(())
    }
    fn validate_state(&self, state: &Value) -> Result<()> {
        if !tag(state, "checkpoint")
            || state["checkpointId"] != self.id
            || checkpoint_id(
                state["workspaceId"].as_str().ok_or_else(fail)?,
                state["logicalScopeId"].as_str().ok_or_else(fail)?,
            ) != self.id
        {
            return Err(fail());
        }
        for field in [
            "workspaceId",
            "logicalScopeId",
            "provider",
            "modelId",
            "authRoute",
        ] {
            if state[field].as_str().is_none_or(|s| s.is_empty()) {
                return Err(fail());
            }
        }
        time(state["createdAt"].as_str().ok_or_else(fail)?)?;
        time(state["updatedAt"].as_str().ok_or_else(fail)?)?;
        if state["claimGeneration"]
            .as_u64()
            .is_none_or(|n| n > 9_007_199_254_740_991)
            || ![
                "redispatch_same_request",
                "continue_exact_inflight",
                "user_review_required",
            ]
            .contains(&state["resumePolicy"].as_str().unwrap_or(""))
        {
            return Err(fail());
        }
        let request = self.object(&state["request"])?;
        if !tag(&request, "request")
            || request.get("logicalRequest").is_none()
            || request.get("providerRequest").is_none()
        {
            return Err(fail());
        }
        let attempts = state["attempts"]
            .as_array()
            .filter(|a| !a.is_empty())
            .ok_or_else(fail)?;
        let mut ids = std::collections::HashSet::new();
        for a in attempts {
            let id = a["physicalAttemptId"].as_str().ok_or_else(fail)?;
            if id.len() != 36
                || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
                || !ids.insert(id)
                || a["promptAccepted"].as_bool().is_none()
                || a["partialOutput"].as_bool().is_none()
                || !valid_effect(&a["beforeEffects"])
                || !valid_effect(&a["afterEffects"])
                || (!a["rateLimitType"].is_null() && !a["rateLimitType"].is_string())
            {
                return Err(fail());
            }
            time(a["observedAt"].as_str().ok_or_else(fail)?)?;
            if !a["resetAt"].is_null() {
                time(a["resetAt"].as_str().ok_or_else(fail)?)?;
            }
            let receipt = self.object(&a["providerReceipt"])?;
            if !tag(&receipt, "provider-receipt")
                || receipt["physicalAttemptId"] != a["physicalAttemptId"]
                || receipt["code"] != "subscription_quota_exhausted"
            {
                return Err(fail());
            }
            for name in [
                "observedAt",
                "resetAt",
                "rateLimitType",
                "promptAccepted",
                "partialOutput",
                "exactContinuationHandle",
                "continuity",
            ] {
                if receipt["quota"][name] != a[name] {
                    return Err(fail());
                }
            }
            for name in ["provider", "modelId", "authRoute"] {
                if receipt["quota"][name] != state[name] {
                    return Err(fail());
                }
            }
        }
        let lc = &state["lifecycle"];
        if ["claimed", "started", "resumed", "completed"]
            .contains(&lc["state"].as_str().unwrap_or(""))
        {
            let readiness = self.object(&lc["readinessReceipt"])?;
            if !tag(&readiness, "readiness")
                || readiness["status"] != "ready"
                || !sha256_hex(&readiness["subscriptionIdentitySha256"])
                || !sha256_hex(&readiness["evidenceSha256"])
                || readiness["evidenceSha256"] != digest(&readiness["evidence"])
                || readiness["resetAt"] != attempts.last().ok_or_else(fail)?["resetAt"]
            {
                return Err(fail());
            }
            for n in ["provider", "modelId", "authRoute"] {
                if readiness[n] != state[n] {
                    return Err(fail());
                }
            }
            if lc["generation"] != state["claimGeneration"] {
                return Err(fail());
            }
            let token = lc["claimToken"].as_str().ok_or_else(fail)?;
            let fingerprint = lc["owner"]["processStartFingerprint"]
                .as_str()
                .ok_or_else(fail)?;
            if token.len() != 36
                || !token.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
                || lc["generation"].as_u64().is_none_or(|n| n == 0)
                || lc["owner"]["pid"].as_u64().is_none_or(|n| n == 0)
                || fingerprint.len() != 64
                || !fingerprint
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err(fail());
            }
            time(lc["claimedAt"].as_str().ok_or_else(fail)?)?;
            time(lc["leaseExpiresAt"].as_str().ok_or_else(fail)?)?;
            let observed = time(readiness["observedAt"].as_str().ok_or_else(fail)?)?;
            if !readiness["resetAt"].is_null()
                && observed < time(readiness["resetAt"].as_str().ok_or_else(fail)?)?
            {
                return Err(fail());
            }
        }
        if lc["state"] == "completed" {
            let terminal = self.object(&lc["terminalReceipt"])?;
            if !tag(&terminal, "terminal-receipt")
                || terminal["checkpointId"] != self.id
                || terminal["claimToken"] != lc["claimToken"]
                || terminal["generation"] != lc["generation"]
                || terminal["dispatchId"] != lc["dispatchId"]
                || terminal["terminal"] != true
                || terminal["providerError"] != false
                || terminal["completedAt"] != lc["completedAt"]
                || terminal["provider"] != state["provider"]
                || terminal["modelId"] != state["modelId"]
                || terminal["authRoute"] != state["authRoute"]
            {
                return Err(fail());
            }
            for name in [
                "providerTerminalReceipt",
                "output",
                "effectLedger",
                "toolLedger",
            ] {
                self.object(&terminal[name])?;
            }
        }
        Ok(())
    }
    fn validate_history(&self, events: &[Value], states: &[Value]) -> Result<()> {
        let first = states.first().ok_or_else(fail)?;
        let mut previous: Option<&Value> = None;
        for (i, (e, s)) in events.iter().zip(states).enumerate() {
            for k in [
                "checkpointId",
                "workspaceId",
                "logicalScopeId",
                "provider",
                "modelId",
                "authRoute",
                "request",
                "createdAt",
            ] {
                if s[k] != first[k] {
                    return Err(fail());
                }
            }
            let kind = e["kind"].as_str().ok_or_else(fail)?;
            let status = s["lifecycle"]["state"].as_str().ok_or_else(fail)?;
            let valid = match kind {
                "created" => i == 0 && ["paused_quota", "ambiguous"].contains(&status),
                "quota_paused" | "released" => status == "paused_quota",
                "claimed" | "started" | "resumed" | "completed" | "ambiguous" | "cancelled" => {
                    status == kind
                }
                _ => false,
            };
            if !valid {
                return Err(fail());
            }
            if let Some(p) = previous {
                let old = p["attempts"].as_array().ok_or_else(fail)?;
                let new = s["attempts"].as_array().ok_or_else(fail)?;
                if new.len() < old.len()
                    || new.len() > old.len() + 1
                    || new[..old.len()] != old[..]
                    || (new.len() > old.len() && kind != "quota_paused")
                {
                    return Err(fail());
                }
                let old_generation = p["claimGeneration"].as_u64().ok_or_else(fail)?;
                let generation = s["claimGeneration"].as_u64().ok_or_else(fail)?;
                if generation < old_generation
                    || generation > old_generation.saturating_add(1)
                    || (generation > old_generation && kind != "claimed")
                {
                    return Err(fail());
                }
                if kind != "claimed" && s["lifecycle"].get("claimToken").is_some() {
                    for key in [
                        "claimToken",
                        "generation",
                        "owner",
                        "claimedAt",
                        "leaseExpiresAt",
                        "readinessReceipt",
                    ] {
                        if s["lifecycle"][key] != p["lifecycle"][key] {
                            return Err(fail());
                        }
                    }
                }
            } else if s["attempts"].as_array().is_none_or(|a| a.len() != 1)
                || s["claimGeneration"] != 0
                || kind != "created"
            {
                return Err(fail());
            }
            previous = Some(s);
        }
        Ok(())
    }
    fn replay(&self) -> Result<()> {
        let wal_path = self.local("transaction.wal.json", false)?;
        if !wal_path.exists() {
            return Ok(());
        }
        let wal = read_json(&wal_path)?;
        let event = &wal["event"];
        let anchor = &wal["anchor"];
        let auth = &wal["authority"];
        let state_text = wal["stateContent"].as_str().ok_or_else(fail)?;
        if !tag(&wal, "wal")
            || !tag(event, "event")
            || !tag(anchor, "anchor")
            || !tag(auth, "authority")
            || event["state"]["sha256"] != hash(state_text.as_bytes())
            || event["state"]["bytes"].as_u64() != Some(state_text.len() as u64)
            || wal["previousJournalHeadSha256"] != event["previousSha256"]
            || anchor["index"] != event["index"]
            || anchor["journalHeadSha256"] != digest(event)
            || anchor["state"] != event["state"]
            || anchor["recordedAt"] != event["recordedAt"]
            || auth["index"] != event["index"]
            || auth["journalHeadSha256"] != digest(event)
            || auth["stateSha256"] != event["state"]["sha256"]
            || auth["recordedAt"] != event["recordedAt"]
        {
            return Err(fail());
        }
        verify_mac(&self.key()?, auth)?;
        let journal = self.local("journal.jsonl", true)?;
        let anchor_path = self.anchor(true)?;
        let authority_path = self.authority(true)?;
        let pointer_path = self.local("state-pointer.json", true)?;
        let events = read_lines(&journal)?;
        let anchors = read_lines(&anchor_path)?;
        let authorities = read_lines(&authority_path)?;
        self.validate_chains(&events, &anchors, &authorities)?;
        let index = event["index"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(fail)? as usize;
        if events.len() != index && events.len() + 1 != index {
            return Err(fail());
        }
        let exists = events.len() == index;
        if exists {
            if events.last() != Some(event) {
                return Err(fail());
            }
        } else if event["previousSha256"]
            != events.last().map(digest).unwrap_or_else(|| "0".repeat(64))
        {
            return Err(fail());
        }
        if anchors.len() > index
            || anchors.len() + 1 < index
            || authorities.len() > index
            || authorities.len() + 1 < index
        {
            return Err(fail());
        }
        if anchors.len() == index && anchors.last() != Some(anchor) {
            return Err(fail());
        }
        if authorities.len() == index && authorities.last() != Some(auth) {
            return Err(fail());
        }
        if authorities.len() + 1 == index
            && auth["previousSha256"]
                != authorities
                    .last()
                    .map(digest)
                    .unwrap_or_else(|| "0".repeat(64))
        {
            return Err(fail());
        }
        if pointer_path.exists() {
            let p = read_json(&pointer_path)?;
            if !tag(&p, "pointer")
                || (p["state"] != event["state"]
                    && (index < 2 || p["state"] != events[index - 2]["state"]))
            {
                return Err(fail());
            }
        } else if index != 1 {
            return Err(fail());
        }
        let state_path = self.local(event["state"]["path"].as_str().ok_or_else(fail)?, true)?;
        if state_path.exists() {
            if fs::read(&state_path).map_err(|_| fail())? != state_text.as_bytes() {
                return Err(fail());
            }
        } else {
            if let Some(parent) = state_path.parent() {
                fs::create_dir_all(parent).map_err(|_| fail())?;
            }
            projects_fs::write_atomic(&state_path, state_text.as_bytes()).map_err(|_| fail())?;
        }
        if !exists {
            append(&journal, event)?;
        }
        atomic(
            &pointer_path,
            &serde_json::json!({"format":format!("{PREFIX}pointer/v1"),"state":event["state"]}),
        )?;
        if anchors.len() < index {
            append(&anchor_path, anchor)?;
        }
        if authorities.len() < index {
            append(&authority_path, auth)?;
        }
        fs::remove_file(wal_path).map_err(|_| fail())?;
        Ok(())
    }
}

pub struct QuotaLock {
    path: PathBuf,
    nonce: String,
}
fn released_lock_nonces() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static NONCES: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    NONCES.get_or_init(Default::default)
}
impl QuotaLock {
    pub fn take(path: &Path) -> Result<Self> {
        let fingerprint = codevalanche_projects::recovery::process_fingerprint(std::process::id())
            .ok_or("codevalanche_process_generation_identity_unavailable")?;
        let bits: u128 = rand::random();
        let h = format!("{bits:032x}");
        let nonce = format!(
            "{}-{}-{}-{}-{}",
            &h[0..8],
            &h[8..12],
            &h[12..16],
            &h[16..20],
            &h[20..32]
        );
        let mut candidate_name = path.as_os_str().to_os_string();
        candidate_name.push(format!(".candidate.{nonce}"));
        let candidate = PathBuf::from(candidate_name);
        fs::create_dir(&candidate).map_err(|e| format!("candidate: {e}"))?;
        let owner = serde_json::json!({"format":"codevalanche-process-generation-lock/v1","pid":std::process::id(),"processStartFingerprint":fingerprint,"nonce":nonce,"createdAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)});
        let owner_path = candidate.join("owner.json");
        let result = (|| -> Result<()> {
            fs_atomic::create_new_file(
                &owner_path,
                format!("{}\n", projects_fs::json_stringify(&owner, false)).as_bytes(),
            )
            .map_err(|e| format!("owner: {e}"))?;
            let publish = if path.exists() {
                Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists))
            } else {
                rename_no_replace(&candidate, path)
            };
            match publish {
                Ok(()) => Ok(()),
                Err(_) => {
                    if !path.exists() {
                        return Err(fail());
                    }
                    if projects_fs::assert_physical_directory(path).is_err() {
                        return Err("workspace_subscription_quota_checkpoint_busy".into());
                    }
                    let existing = read_json(&path.join("owner.json"));
                    let (stale, old_nonce) = match existing {
                        Ok(v) => {
                            let pid = v["pid"].as_u64().and_then(|n| u32::try_from(n).ok());
                            let nonce = v["nonce"].as_str().filter(|s| {
                                s.len() == 36
                                    && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
                            });
                            let fp = v["processStartFingerprint"].as_str().filter(|s| {
                                s.len() == 64
                                    && s.bytes()
                                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                            });
                            if v.as_object().is_none_or(|m| m.len() != 5)
                                || !(v["format"] == "codevalanche-process-generation-lock/v1"
                                    || v["format"] == "creator-process-generation-lock/v1")
                                || pid.is_none()
                                || nonce.is_none()
                                || fp.is_none()
                                || v["createdAt"]
                                    .as_str()
                                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                                    .is_none()
                            {
                                (true, None)
                            } else {
                                let pid = pid.unwrap();
                                let alive = codevalanche_projects::recovery::process_alive(pid);
                                let observed =
                                    codevalanche_projects::recovery::process_fingerprint(pid);
                                let released_own = pid == std::process::id()
                                    && nonce.is_some_and(|n| {
                                        released_lock_nonces()
                                            .lock()
                                            .ok()
                                            .is_some_and(|set| set.contains(n))
                                    });
                                let stale = released_own
                                    || alive == Some(false)
                                    || (alive == Some(true)
                                        && observed.as_deref().is_some_and(|x| Some(x) != fp));
                                (stale, nonce.map(str::to_owned))
                            }
                        }
                        Err(_) => {
                            if path.join("owner.json").exists()
                                && fs::read(path.join("owner.json")).is_err()
                            {
                                return Err("workspace_subscription_quota_checkpoint_busy".into());
                            }
                            (true, None)
                        }
                    };
                    if !stale {
                        return Err("workspace_subscription_quota_checkpoint_busy".into());
                    }
                    let mut quarantine_name = path.as_os_str().to_os_string();
                    quarantine_name.push(format!(
                        ".{}.{}",
                        if old_nonce.is_some() {
                            "stale"
                        } else {
                            "corrupt"
                        },
                        old_nonce.as_deref().unwrap_or(&nonce)
                    ));
                    let quarantine = PathBuf::from(quarantine_name);
                    rename_no_replace(path, &quarantine)
                        .map_err(|_| "workspace_subscription_quota_checkpoint_busy".to_string())?;
                    rename_no_replace(&candidate, path)
                        .map_err(|_| "workspace_subscription_quota_checkpoint_busy".to_string())
                }
            }
        })();
        if result.is_err() {
            let _ = fs::remove_file(&owner_path);
            let _ = fs::remove_dir(&candidate);
        }
        result?;
        Ok(Self {
            path: path.into(),
            nonce,
        })
    }
}
impl Drop for QuotaLock {
    fn drop(&mut self) {
        if read_json(&self.path.join("owner.json"))
            .ok()
            .is_some_and(|v| v["nonce"] == self.nonce)
        {
            if let Ok(mut set) = released_lock_nonces().lock() {
                set.insert(self.nonce.clone());
            }
            for attempt in 0..5 {
                if attempt > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                let owner = self.path.join("owner.json");
                if owner.exists() {
                    if !read_json(&owner)
                        .ok()
                        .is_some_and(|v| v["nonce"] == self.nonce)
                    {
                        return;
                    }
                    if fs::remove_file(&owner).is_err() {
                        continue;
                    }
                }
                if fs::remove_dir(&self.path).is_ok() || !self.path.exists() {
                    if let Ok(mut set) = released_lock_nonces().lock() {
                        set.remove(&self.nonce);
                    }
                    return;
                }
            }
        }
    }
}

fn uuid_string() -> String {
    let n: u128 = rand::random();
    let h = format!("{n:032x}");
    format!(
        "{}-{}-4{}-8{}-{}",
        &h[..8],
        &h[8..12],
        &h[13..16],
        &h[17..20],
        &h[20..]
    )
}
fn time(s: &str) -> Result<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(s).map_err(|_| fail())
}
impl QuotaLedger {
    fn locked<T>(&self, op: impl FnOnce(&Self, Value) -> Result<T>) -> Result<T> {
        let _guard = self.lock()?;
        self.replay()?;
        let state = self
            .read_locked()?
            .ok_or("workspace_subscription_quota_checkpoint_missing")?;
        op(self, state)
    }
    fn object_write(&self, v: &Value, directory: &str) -> Result<Value> {
        let text = format!("{}\n", projects_fs::json_stringify(v, true));
        let sha = hash(text.as_bytes());
        let relative = format!("{directory}/{sha}.json");
        let path = self.local(&relative, true)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|_| fail())?;
            projects_fs::assert_physical_directory(parent).map_err(|_| fail())?;
        }
        if path.exists() {
            if fs::read(&path).map_err(|_| fail())? != text.as_bytes() {
                return Err(fail());
            }
        } else {
            fs_atomic::create_new_file(&path, text.as_bytes()).map_err(|_| fail())?;
        }
        Ok(serde_json::json!({"path":relative,"sha256":sha,"bytes":text.len()}))
    }
    fn commit(&self, state: &Value, kind: &str, now: &str) -> Result<()> {
        time(now)?;
        let state_text = format!("{}\n", projects_fs::json_stringify(state, true));
        let sha = hash(state_text.as_bytes());
        let reference = serde_json::json!({"path":format!("states/{sha}.json"),"sha256":sha,"bytes":state_text.len()});
        let events = read_lines(&self.local("journal.jsonl", false)?)?;
        let authorities = read_lines(&self.authority(false)?)?;
        if events.len() != authorities.len() {
            return Err(fail());
        }
        let previous = events.last().map(digest).unwrap_or_else(|| "0".repeat(64));
        let event = serde_json::json!({"format":format!("{PREFIX}event/v1"),"index":events.len()+1,"previousSha256":previous,"kind":kind,"state":reference,"recordedAt":now});
        let event_head = digest(&event);
        let anchor = serde_json::json!({"format":format!("{PREFIX}anchor/v1"),"index":events.len()+1,"journalHeadSha256":event_head,"state":reference,"recordedAt":now});
        let mut authority = serde_json::json!({"format":format!("{PREFIX}authority/v1"),"index":events.len()+1,"previousSha256":authorities.last().map(digest).unwrap_or_else(||"0".repeat(64)),"journalHeadSha256":event_head,"stateSha256":sha,"recordedAt":now});
        let signature = mac(&self.key()?, &authority);
        authority["signature"] = serde_json::json!({"algorithm":"hmac-sha256","value":signature});
        let wal = serde_json::json!({"format":format!("{PREFIX}wal/v1"),"previousJournalHeadSha256":previous,"stateContent":state_text,"event":event,"anchor":anchor,"authority":authority});
        atomic(&self.local("transaction.wal.json", true)?, &wal)?;
        self.replay()
    }
    pub fn claim(&self, readiness: &Value, now: &str, lease_ms: u64) -> Result<Value> {
        self.locked(|this,mut s| {
            let current=time(now)?; let observed=time(readiness["observedAt"].as_str().ok_or_else(fail)?)?;
            if s["lifecycle"]["state"]!="paused_quota" || s["resumePolicy"]=="user_review_required" { return Err("workspace_subscription_quota_claim_state_invalid".into()); }
            let reset=&s["attempts"].as_array().ok_or_else(fail)?.last().ok_or_else(fail)?["resetAt"];
            if !reset.is_null() && observed<time(reset.as_str().ok_or_else(fail)?)? { return Err("workspace_subscription_quota_reset_not_reached".into()); }
            if !tag(readiness,"readiness") || readiness["status"]!="ready" || readiness["resetAt"]!=*reset || readiness["evidenceSha256"]!=digest(&readiness["evidence"]) { return Err(fail()); }
            for field in ["provider","modelId","authRoute"] { if readiness[field]!=s[field] { return Err(fail()); } }
            let sid=readiness["subscriptionIdentitySha256"].as_str().ok_or_else(fail)?; if sid.len()!=64 || !sid.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)) { return Err(fail()); }
            if current<observed { return Err("workspace_subscription_quota_readiness_from_future".into()); }
            if lease_ms==0 || lease_ms>9_007_199_254_740_991 { return Err("workspace_subscription_quota_claim_lease_invalid".into()); }
            let expiry=current.checked_add_signed(chrono::Duration::milliseconds(lease_ms as i64)).ok_or_else(fail)?.to_rfc3339_opts(chrono::SecondsFormat::Millis,true);
            let reference=this.object_write(readiness,"readiness")?; let generation=s["claimGeneration"].as_u64().ok_or_else(fail)?.checked_add(1).filter(|n|*n<=9_007_199_254_740_991).ok_or_else(fail)?;
            let fingerprint=codevalanche_projects::recovery::process_fingerprint(std::process::id()).ok_or_else(fail)?;
            s["claimGeneration"]=serde_json::json!(generation); s["lifecycle"]=serde_json::json!({"state":"claimed","claimToken":uuid_string(),"generation":generation,"owner":{"pid":std::process::id(),"processStartFingerprint":fingerprint},"claimedAt":now,"leaseExpiresAt":expiry,"readinessReceipt":reference}); s["updatedAt"]=serde_json::json!(now);
            this.commit(&s,"claimed",now)?; Ok(s)
        })
    }
    pub fn start(&self, token: &str, now: &str) -> Result<Value> {
        self.transition(token, "claimed", "started", now, None)
    }
    pub fn mark_resumed(&self, token: &str, dispatch: &str, now: &str) -> Result<Value> {
        if dispatch.is_empty() {
            return Err(fail());
        }
        self.transition(token, "started", "resumed", now, Some(dispatch))
    }
    fn transition(
        &self,
        token: &str,
        from: &str,
        to: &str,
        now: &str,
        dispatch: Option<&str>,
    ) -> Result<Value> {
        self.locked(|this, mut s| {
            let current = time(now)?;
            let previous = time(s["updatedAt"].as_str().ok_or_else(fail)?)?;
            let lc = &mut s["lifecycle"];
            if lc["state"] != from
                || lc["claimToken"] != token
                || current < previous
                || time(lc["leaseExpiresAt"].as_str().ok_or_else(fail)?)? <= current
            {
                return Err(fail());
            }
            lc["state"] = serde_json::json!(to);
            let timestamp = if to == "started" { "startedAt" } else { "resumedAt" };
            lc[timestamp] = serde_json::json!(now);
            if let Some(d) = dispatch {
                lc["dispatchId"] = serde_json::json!(d);
            }
            s["updatedAt"] = serde_json::json!(now);
            this.commit(&s, to, now)?;
            Ok(s)
        })
    }
    pub fn complete(&self, token: &str, terminal: &Value, now: &str) -> Result<Value> {
        self.locked(|this,mut s| {
            let lc=&s["lifecycle"]; if lc["state"]!="resumed" || lc["claimToken"]!=token || terminal["continuity"]!=s["attempts"].as_array().ok_or_else(fail)?.last().ok_or_else(fail)?["continuity"] { return Err(fail()); }
            let completed=terminal["completedAt"].as_str().ok_or_else(fail)?; time(completed)?;
            let mut refs=Vec::new(); for (field,folder) in [("providerTerminalReceipt","terminal/provider"),("output","terminal/output"),("effectLedger","terminal/effects"),("toolLedger","terminal/tools")] { refs.push(this.object_write(terminal.get(field).ok_or_else(fail)?,folder)?); }
            let receipt=serde_json::json!({"format":format!("{PREFIX}terminal-receipt/v1"),"checkpointId":s["checkpointId"],"claimToken":token,"generation":lc["generation"],"provider":s["provider"],"modelId":s["modelId"],"authRoute":s["authRoute"],"dispatchId":lc["dispatchId"],"continuity":terminal["continuity"],"terminal":true,"providerError":false,"providerTerminalReceipt":refs[0],"output":refs[1],"effectLedger":refs[2],"toolLedger":refs[3],"completedAt":completed});
            let reference=this.object_write(&receipt,"terminal/receipts")?; s["lifecycle"]["state"]=serde_json::json!("completed"); s["lifecycle"]["terminalReceipt"]=reference; s["lifecycle"]["completedAt"]=serde_json::json!(completed); s["updatedAt"]=serde_json::json!(now);
            this.commit(&s,"completed",now)?; Ok(s)
        })
    }
}

impl QuotaLedger {
    pub fn pause(
        metadata: &Path,
        authority: &Path,
        workspace: &str,
        scope: &str,
        logical: &Value,
        provider_request: &Value,
        quota: &Value,
        before: &Value,
        after: &Value,
        now: &str,
    ) -> Result<(Self, Value)> {
        if workspace.is_empty() || scope.is_empty() {
            return Err(fail());
        }
        let facts = quota.as_object().ok_or_else(fail)?;
        if [
            "provider",
            "modelId",
            "authRoute",
            "resetAt",
            "rateLimitType",
            "observedAt",
            "promptAccepted",
            "partialOutput",
            "exactContinuationHandle",
            "continuity",
        ]
        .iter()
        .any(|k| !facts.contains_key(*k))
        {
            return Err(fail());
        }
        time(now)?;
        time(quota["observedAt"].as_str().ok_or_else(fail)?)?;
        for k in ["provider", "modelId", "authRoute"] {
            if quota[k].as_str().is_none_or(|s| s.trim().is_empty()) {
                return Err(fail());
            }
        }
        if !quota["resetAt"].is_null() {
            time(quota["resetAt"].as_str().ok_or_else(fail)?)?;
        }
        if !quota["rateLimitType"].is_null() && !quota["rateLimitType"].is_string() {
            return Err(fail());
        }
        let accepted = quota["promptAccepted"].as_bool().ok_or_else(fail)?;
        let partial = quota["partialOutput"].as_bool().ok_or_else(fail)?;
        for k in ["exactContinuationHandle", "continuity"] {
            let h = &quota[k];
            if !h.is_null() && (h["kind"].as_str().is_none() || h["id"].as_str().is_none()) {
                return Err(fail());
            }
        }
        if !valid_effect(before) || !valid_effect(after) {
            return Err(fail());
        }
        projects_fs::assert_physical_directory(metadata).map_err(|_| fail())?;
        projects_fs::assert_physical_directory(authority).map_err(|_| fail())?;
        let id = checkpoint_id(workspace, scope);
        for rel in [
            format!("subscription-quota/checkpoints/{id}"),
            "subscription-quota/anchors".into(),
            "subscription-quota/locks".into(),
        ] {
            let target = projects_fs::checked_path(metadata, &rel, true).map_err(|_| fail())?;
            fs::create_dir_all(&target).map_err(|_| fail())?;
            projects_fs::assert_physical_directory(&target).map_err(|_| fail())?;
        }
        let this = Self::open(metadata, authority, &id)?;
        let lock = this.checked(
            metadata,
            &format!("subscription-quota/locks/{id}.lock"),
            true,
        )?;
        let _guard = QuotaLock::take(&lock)?;
        let key_path = this.checked(authority, "authority.key", true)?;
        if !key_path.exists() {
            if this.local("state-pointer.json", false)?.exists()
                || this.local("journal.jsonl", false)?.exists()
                || this.local("transaction.wal.json", false)?.exists()
                || fs::read_dir(authority)
                    .map_err(|_| fail())?
                    .filter_map(|e| e.ok())
                    .any(|e| e.path().extension().is_some_and(|x| x == "jsonl"))
            {
                return Err("workspace_subscription_quota_authority_key_missing".into());
            }
            let bytes: [u8; 32] = rand::random();
            let encoded = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
            match fs_atomic::create_new_file(&key_path, format!("{encoded}\n").as_bytes()) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(fail()),
            }
        }
        this.replay()?;
        let previous = this.read_locked()?;
        if previous
            .as_ref()
            .is_some_and(|s| s["lifecycle"]["state"] != "resumed")
        {
            return Err("workspace_subscription_quota_checkpoint_pause_state_invalid".into());
        }
        let mut request=this.object_write(&serde_json::json!({"format":format!("{PREFIX}request/v1"),"logicalRequest":logical,"providerRequest":provider_request}),"objects")?;
        if let Some(p) = &previous {
            if p["request"]["sha256"] != request["sha256"] {
                let old = this.object(&p["request"])?;
                let new = this.object(&request)?;
                if digest(&canonical_request(&old)) == digest(&canonical_request(&new)) {
                    request = p["request"].clone();
                }
            }
            if p["workspaceId"] != workspace
                || p["logicalScopeId"] != scope
                || p["provider"] != quota["provider"]
                || p["modelId"] != quota["modelId"]
                || p["authRoute"] != quota["authRoute"]
                || p["request"]["sha256"] != request["sha256"]
            {
                return Err("workspace_subscription_quota_checkpoint_identity_mismatch".into());
            }
        }
        let attempt_id = uuid_string();
        let receipt=this.object_write(&serde_json::json!({"format":format!("{PREFIX}provider-receipt/v1"),"physicalAttemptId":attempt_id,"code":"subscription_quota_exhausted","quota":quota}),"objects")?;
        let policy = resume_policy(
            !quota["exactContinuationHandle"].is_null(),
            accepted,
            partial,
            !provider_request.is_null(),
            before,
            after,
        );
        // Node's history validator rejects an added attempt on an `ambiguous`
        // event. Refuse before publishing such an unreadable history; the
        // caller must mark the dispatched attempt ambiguous on this error.
        if previous.is_some() && policy == "user_review_required" {
            return Err("workspace_subscription_quota_ambiguous_repause_unrepresentable".into());
        }
        let reason = if provider_request.is_null() {
            "provider_request_snapshot_unavailable"
        } else if partial {
            "quota_after_partial_output_without_exact_continuation"
        } else if accepted {
            "quota_after_prompt_acceptance_without_exact_continuation"
        } else if before["status"] != "available" || after["status"] != "available" {
            if [before, after].iter().any(|e| {
                e["status"] == "unavailable" && e["reason"] == "workspace_changed_since_turn_start"
            }) {
                "quota_after_workspace_effect_without_exact_continuation"
            } else {
                "effect_snapshot_unavailable"
            }
        } else if before["sha256"] != after["sha256"] {
            "quota_after_workspace_effect_without_exact_continuation"
        } else {
            "quota_resume_safety_unproven"
        };
        let lifecycle = if policy == "user_review_required" {
            serde_json::json!({"state":"ambiguous","reason":reason,"observedAt":quota["observedAt"]})
        } else {
            serde_json::json!({"state":"paused_quota","pausedAt":quota["observedAt"]})
        };
        let mut state = serde_json::json!({"format":format!("{PREFIX}checkpoint/v1"),"checkpointId":id,"workspaceId":workspace,"logicalScopeId":scope,"provider":quota["provider"],"modelId":quota["modelId"],"authRoute":quota["authRoute"],"request":request,"resumePolicy":policy,"claimGeneration":0,"attempts":[{"physicalAttemptId":attempt_id,"observedAt":quota["observedAt"],"providerReceipt":receipt,"resetAt":quota["resetAt"],"rateLimitType":quota["rateLimitType"],"promptAccepted":accepted,"partialOutput":partial,"exactContinuationHandle":quota["exactContinuationHandle"],"continuity":quota["continuity"],"beforeEffects":before,"afterEffects":after}],"lifecycle":lifecycle,"createdAt":now,"updatedAt":now});
        let kind = if let Some(p) = previous {
            let mut attempts = p["attempts"].as_array().ok_or_else(fail)?.clone();
            attempts.push(state["attempts"][0].clone());
            state["attempts"] = serde_json::json!(attempts);
            state["claimGeneration"] = p["claimGeneration"].clone();
            state["createdAt"] = p["createdAt"].clone();
            if policy == "user_review_required" {
                "ambiguous"
            } else {
                "quota_paused"
            }
        } else {
            "created"
        };
        this.commit(&state, kind, now)?;
        drop(_guard);
        Ok((this, state))
    }
}

impl QuotaLedger {
    pub fn recover(&self, now: &str) -> Result<Value> {
        self.locked(|this, state| this.recover_locked(state, now))
    }
    fn recover_locked(&self, mut state: Value, now: &str) -> Result<Value> {
        let status = state["lifecycle"]["state"].as_str().ok_or_else(fail)?;
        let kind = if ["claimed", "started"].contains(&status)
            && time(state["lifecycle"]["leaseExpiresAt"].as_str().ok_or_else(fail)?)? <= time(now)?
        {
            state["lifecycle"] = serde_json::json!({"state":"paused_quota","pausedAt":now});
            Some("released")
        } else if status == "resumed" {
            let owner = &state["lifecycle"]["owner"];
            let pid = owner["pid"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(fail)?;
            let alive = codevalanche_projects::recovery::process_fingerprint(pid).as_deref()
                == owner["processStartFingerprint"].as_str();
            if !alive {
                state["lifecycle"] = serde_json::json!({"state":"ambiguous","reason":"crash_after_provider_boundary_without_terminal_receipt","observedAt":now});
                Some("ambiguous")
            } else {
                None
            }
        } else {
            None
        };
        if let Some(kind) = kind {
            state["updatedAt"] = serde_json::json!(now);
            self.commit(&state, kind, now)?;
        }
        Ok(state)
    }
    pub fn release(&self, token: &str, now: &str) -> Result<Value> {
        self.locked(|this, mut s| {
            time(now)?;
            if !["claimed", "started"].contains(&s["lifecycle"]["state"].as_str().unwrap_or(""))
                || s["lifecycle"]["claimToken"] != token
            {
                return Err(fail());
            }
            s["lifecycle"] = serde_json::json!({"state":"paused_quota","pausedAt":now});
            s["updatedAt"] = serde_json::json!(now);
            this.commit(&s, "released", now)?;
            Ok(s)
        })
    }
    pub fn mark_ambiguous(&self, token: &str, now: &str) -> Result<Value> {
        self.locked(|this,mut s| { time(now)?; if s["lifecycle"]["state"]!="resumed" || s["lifecycle"]["claimToken"]!=token { return Err(fail()); }
            s["lifecycle"]=serde_json::json!({"state":"ambiguous","reason":"resume_failed_after_provider_boundary_without_terminal_receipt","observedAt":now}); s["updatedAt"]=serde_json::json!(now); this.commit(&s,"ambiguous",now)?; Ok(s) })
    }
}

impl QuotaLedger {
    pub fn read_request(&self) -> Result<Value> {
        self.locked(|this, state| this.request_from_state(&state))
    }
    fn request_from_state(&self, state: &Value) -> Result<Value> {
        Ok(canonical_request(&self.object(&state["request"])?))
    }
    pub fn read_terminal(&self) -> Result<Value> {
        self.locked(|this,state| {
        let lc=&state["lifecycle"]; if lc["state"]!="completed" {return Err("workspace_subscription_quota_terminal_not_completed".into());}
        let receipt=this.object(&lc["terminalReceipt"])?;
        Ok(serde_json::json!({"providerTerminalReceipt":this.object(&receipt["providerTerminalReceipt"])? ,"output":this.object(&receipt["output"])? ,"effectLedger":this.object(&receipt["effectLedger"])? ,"toolLedger":this.object(&receipt["toolLedger"])? ,"continuity":state["attempts"].as_array().and_then(|a|a.last()).map(|a|a["continuity"].clone()).unwrap_or(Value::Null),"completedAt":receipt["completedAt"]}))
    })
    }
}
pub fn project(state: &Value) -> Value {
    let attempts = state["attempts"].as_array();
    let latest = attempts.and_then(|a| a.last()).unwrap_or(&Value::Null);
    serde_json::json!({"checkpointId":state["checkpointId"],"status":state["lifecycle"]["state"],"provider":state["provider"],"modelId":state["modelId"],"authRoute":state["authRoute"],"resetAt":latest["resetAt"],"rateLimitType":latest["rateLimitType"],"resumePolicy":state["resumePolicy"],"physicalAttemptCount":attempts.map_or(0,Vec::len)})
}
use super::RunScope;
use crate::{AgentContext, AgentResult};
use std::sync::Arc;
pub struct QuotaRoots {
    pub metadata_root: PathBuf,
    pub authority_root: PathBuf,
}
pub trait QuotaEffectMark: Send {
    fn assess(&self) -> AgentResult<(Value, Value)>;
}
pub trait QuotaNativeOwner: Send + Sync {
    fn roots(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        checkpoint_id: &str,
    ) -> AgentResult<QuotaRoots>;
    fn watermark(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Box<dyn QuotaEffectMark>>;
    fn readiness(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        checkpoint: &Value,
    ) -> AgentResult<Value>;
}
pub struct QuotaService {
    owner: Arc<dyn QuotaNativeOwner>,
}

/// A claim is a native capability, never serialized into a request or response.
pub struct QuotaClaim {
    scope: RunScope,
    run_id: String,
    logical: Value,
    roots: QuotaRoots,
    token: String,
    checkpoint: Value,
    stored_request: Value,
}
impl QuotaClaim {
    pub fn checkpoint(&self) -> &Value {
        &self.checkpoint
    }
    pub fn stored_request(&self) -> &Value {
        &self.stored_request
    }
}
fn agent_fail(code: &str) -> crate::AgentError {
    crate::AgentError::new(409, code, code)
}
fn ensure_scope(ctx: &AgentContext, scope: &RunScope) -> AgentResult<()> {
    if scope.tenant_id != ctx.projects.tenant_id
        || scope.actor_id != ctx.projects.owner_id
        || scope.workspace_id.is_empty()
        || scope.conversation_id.is_empty()
        || !scope.workspace_root.is_absolute()
    {
        return Err(agent_fail("codevalanche_agent_run_caller_required"));
    }
    Ok(())
}
fn ensure_logical(scope: &RunScope, run: &str, logical: &Value) -> AgentResult<()> {
    let root = scope
        .workspace_root
        .to_str()
        .ok_or_else(|| agent_fail("codevalanche_desktop_agent_quota_request_mismatch"))?;
    let expected = serde_json::json!({"format":"codevalanche-desktop-agent-run-quota-request/v1","workspaceId":scope.workspace_id,"workspaceRoot":root,"runId":run,"action":"run_next_actions"});
    if run.is_empty()
        || projects_fs::json_stringify(logical, false)
            != projects_fs::json_stringify(&expected, false)
    {
        return Err(agent_fail(
            "codevalanche_desktop_agent_quota_request_mismatch",
        ));
    }
    Ok(())
}
// Inspect an absent sidecar root without creating it, while still rejecting
// reparse points, unreadable ancestors, and paths outside the trusted parent.
fn root_exists(root: &Path) -> AgentResult<bool> {
    if !root.is_absolute() {
        return Err(agent_fail("workspace_subscription_quota_root_unavailable"));
    }
    let mut ancestor = root;
    loop {
        match fs::symlink_metadata(ancestor) {
            Ok(_) => break,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                ancestor = ancestor
                    .parent()
                    .ok_or_else(|| agent_fail("workspace_subscription_quota_root_unavailable"))?
            }
            Err(_) => return Err(agent_fail("workspace_subscription_quota_root_unavailable")),
        }
    }
    projects_fs::assert_physical_directory(ancestor)
        .map_err(|_| agent_fail("workspace_subscription_quota_root_unavailable"))?;
    if ancestor == root {
        return Ok(true);
    }
    let relative = root
        .strip_prefix(ancestor)
        .map_err(|_| agent_fail("workspace_subscription_quota_root_unavailable"))?
        .to_str()
        .ok_or_else(|| agent_fail("workspace_subscription_quota_root_unavailable"))?;
    projects_fs::checked_path(ancestor, relative, true)
        .map_err(|_| agent_fail("workspace_subscription_quota_root_unavailable"))?;
    Ok(false)
}
impl QuotaService {
    pub fn new(owner: Arc<dyn QuotaNativeOwner>) -> Self {
        Self { owner }
    }
    pub fn watermark(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Box<dyn QuotaEffectMark>> {
        ensure_scope(ctx, scope)?;
        self.owner.watermark(ctx, scope)
    }
    fn locate(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run: &str,
        logical: &Value,
    ) -> AgentResult<(QuotaRoots, String)> {
        ensure_scope(ctx, scope)?;
        ensure_logical(scope, run, logical)?;
        let id = checkpoint_id(&scope.workspace_id, &format!("desktop-agent-run:{run}"));
        let roots = self.owner.roots(ctx, scope, &id)?;
        root_exists(&roots.metadata_root)?;
        root_exists(&roots.authority_root)?;
        Ok((roots, id))
    }
    fn ledger(&self, roots: &QuotaRoots, id: &str) -> AgentResult<QuotaLedger> {
        QuotaLedger::open(&roots.metadata_root, &roots.authority_root, id).map_err(Into::into)
    }
    fn match_request(&self, ledger: &QuotaLedger, logical: &Value) -> AgentResult<()> {
        let stored = ledger.read_request().map_err(crate::AgentError::from)?;
        Self::match_stored_request(&stored, logical)
    }
    fn match_stored_request(stored: &Value, logical: &Value) -> AgentResult<()> {
        if projects_fs::json_stringify(&stored["logicalRequest"], false)
            != projects_fs::json_stringify(logical, false)
        {
            return Err(agent_fail(
                "codevalanche_desktop_agent_quota_request_mismatch",
            ));
        }
        Ok(())
    }
    pub fn inspect(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run: &str,
        logical: &Value,
    ) -> AgentResult<Option<Value>> {
        let (roots, id) = self.locate(ctx, scope, run, logical)?;
        let indicator = |base: &Path, rel: &str| -> AgentResult<bool> {
            if !root_exists(base)? {
                return Ok(false);
            }
            projects_fs::checked_path(base, rel, false)
                .map_err(|_| agent_fail("workspace_subscription_quota_root_unavailable"))?
                .try_exists()
                .map_err(|_| agent_fail("workspace_subscription_quota_root_unavailable"))
        };
        let prefix = format!("subscription-quota/checkpoints/{id}");
        if !indicator(
            &roots.metadata_root,
            &format!("{prefix}/state-pointer.json"),
        )? && !indicator(&roots.metadata_root, &format!("{prefix}/journal.jsonl"))?
            && !indicator(
                &roots.metadata_root,
                &format!("{prefix}/transaction.wal.json"),
            )?
            && !indicator(
                &roots.metadata_root,
                &format!("subscription-quota/anchors/{id}.jsonl"),
            )?
            && !indicator(&roots.authority_root, &format!("{id}.jsonl"))?
        {
            return Ok(None);
        }
        let ledger = self.ledger(&roots, &id)?;
        let _guard = ledger.lock()?;
        ledger.replay()?;
        let state = ledger
            .read_locked()
            .map_err(crate::AgentError::from)?
            .ok_or_else(|| agent_fail("workspace_subscription_quota_checkpoint_missing"))?;
        let stored = ledger.request_from_state(&state)?;
        Self::match_stored_request(&stored, logical)?;
        // Recovery is itself a signed transition and happens only after authorization.
        Ok(Some(ledger.recover_locked(state, &ctx.now)?))
    }
    pub fn pause(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run: &str,
        logical: &Value,
        provider: &Value,
        quota: &Value,
        before: &Value,
        after: &Value,
    ) -> AgentResult<Value> {
        // Refuse orphaned or unreadable prior state before creating any root.
        let _ = self.inspect(ctx, scope, run, logical)?;
        let (roots, _) = self.locate(ctx, scope, run, logical)?;
        if !provider.is_null() {
            let object = provider
                .as_object()
                .ok_or_else(|| agent_fail("workspace_subscription_quota_request_corrupt"))?;
            let fields = [
                "modelId",
                "prompt",
                "systemInstruction",
                "responseFormat",
                "jsonSchema",
                "reasoningEffort",
                "temperature",
                "maxOutputTokens",
            ];
            if fields.iter().any(|f| !object.contains_key(*f))
                || provider["modelId"].as_str().is_none()
                || !["text", "json"].contains(&provider["responseFormat"].as_str().unwrap_or(""))
                || (!provider["systemInstruction"].is_null()
                    && !provider["systemInstruction"].is_string())
                || (!provider["reasoningEffort"].is_null()
                    && !provider["reasoningEffort"].is_string())
                || (!provider["temperature"].is_null() && !provider["temperature"].is_number())
                || (!provider["maxOutputTokens"].is_null()
                    && !provider["maxOutputTokens"].is_number())
            {
                return Err(agent_fail("workspace_subscription_quota_request_corrupt"));
            }
        }
        for root in [&roots.metadata_root, &roots.authority_root] {
            if !root_exists(root)? {
                fs::create_dir_all(root)
                    .map_err(|_| agent_fail("workspace_subscription_quota_root_unavailable"))?;
            }
            projects_fs::assert_physical_directory(root)
                .map_err(|_| agent_fail("workspace_subscription_quota_root_unavailable"))?;
        }
        let (_, state) = QuotaLedger::pause(
            &roots.metadata_root,
            &roots.authority_root,
            &scope.workspace_id,
            &format!("desktop-agent-run:{run}"),
            logical,
            provider,
            quota,
            before,
            after,
            &ctx.now,
        )
        .map_err(crate::AgentError::from)?;
        Ok(state)
    }
    pub fn prepare_resume(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run: &str,
        logical: &Value,
        lease_ms: u64,
    ) -> AgentResult<QuotaClaim> {
        let mut checkpoint = self
            .inspect(ctx, scope, run, logical)?
            .ok_or_else(|| agent_fail("workspace_subscription_quota_checkpoint_missing"))?;
        if checkpoint["lifecycle"]["state"] != "paused_quota"
            || checkpoint["resumePolicy"] == "user_review_required"
        {
            return Err(agent_fail("workspace_subscription_quota_claim_state_invalid"));
        }
        let (roots, id) = self.locate(ctx, scope, run, logical)?;
        let ledger = self.ledger(&roots, &id)?;
        let stored_request = ledger.read_request().map_err(crate::AgentError::from)?;
        Self::match_stored_request(&stored_request, logical)?;
        super::quota_flow::scope_readiness(&mut checkpoint, &stored_request);
        let readiness = self.owner.readiness(ctx, scope, &checkpoint)?;
        let claimed = ledger
            .claim(&readiness, &ctx.now, lease_ms)
            .map_err(crate::AgentError::from)?;
        let token = claimed["lifecycle"]["claimToken"]
            .as_str()
            .ok_or_else(|| agent_fail("workspace_subscription_quota_claim_evidence_invalid"))?
            .to_owned();
        let started = match ledger.start(&token, &ctx.now) {
            Ok(v) => v,
            Err(error) => {
                let _ = ledger.release(&token, &ctx.now);
                return Err(error.into());
            }
        };
        Ok(QuotaClaim {
            scope: scope.clone(),
            run_id: run.into(),
            logical: logical.clone(),
            roots,
            token,
            checkpoint: started,
            stored_request,
        })
    }
    fn claim_ledger(&self, ctx: &AgentContext, claim: &QuotaClaim) -> AgentResult<QuotaLedger> {
        let (roots, id) = self.locate(ctx, &claim.scope, &claim.run_id, &claim.logical)?;
        if roots.metadata_root != claim.roots.metadata_root
            || roots.authority_root != claim.roots.authority_root
        {
            return Err(agent_fail("workspace_subscription_quota_scope_changed"));
        }
        let ledger = self.ledger(&roots, &id)?;
        self.match_request(&ledger, &claim.logical)?;
        Ok(ledger)
    }
    pub fn mark_resumed(
        &self,
        ctx: &AgentContext,
        claim: &QuotaClaim,
        dispatch: &str,
    ) -> AgentResult<Value> {
        self.claim_ledger(ctx, claim)?
            .mark_resumed(&claim.token, dispatch, &ctx.now)
            .map_err(Into::into)
    }
    pub fn complete(
        &self,
        ctx: &AgentContext,
        claim: &QuotaClaim,
        terminal: &Value,
    ) -> AgentResult<Value> {
        self.claim_ledger(ctx, claim)?
            .complete(&claim.token, terminal, &ctx.now)
            .map_err(Into::into)
    }
    pub fn release(&self, ctx: &AgentContext, claim: &QuotaClaim) -> AgentResult<Value> {
        self.claim_ledger(ctx, claim)?
            .release(&claim.token, &ctx.now)
            .map_err(Into::into)
    }
    pub fn mark_ambiguous(&self, ctx: &AgentContext, claim: &QuotaClaim) -> AgentResult<Value> {
        self.claim_ledger(ctx, claim)?
            .mark_ambiguous(&claim.token, &ctx.now)
            .map_err(Into::into)
    }
    pub fn read_terminal(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run: &str,
        logical: &Value,
    ) -> AgentResult<Value> {
        if self.inspect(ctx, scope, run, logical)?.is_none() {
            return Err(agent_fail(
                "workspace_subscription_quota_checkpoint_missing",
            ));
        }
        let (roots, id) = self.locate(ctx, scope, run, logical)?;
        self.ledger(&roots, &id)?
            .read_terminal()
            .map_err(Into::into)
    }
    pub fn read_request(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run: &str,
        logical: &Value,
    ) -> AgentResult<Value> {
        if self.inspect(ctx, scope, run, logical)?.is_none() {
            return Err(agent_fail(
                "workspace_subscription_quota_checkpoint_missing",
            ));
        }
        let (roots, id) = self.locate(ctx, scope, run, logical)?;
        self.ledger(&roots, &id)?.read_request().map_err(Into::into)
    }
}
/// Atomic no-replace publication (Windows MoveFileExW without
/// REPLACE_EXISTING, Linux renameat2 RENAME_NOREPLACE, macOS renamex_np
/// RENAME_EXCL): an existing destination is refused, never overwritten.
fn rename_no_replace(source: &Path, destination: &Path) -> std::io::Result<()> {
    codevalanche_fs_journal::atomic::move_entry_no_replace(source, destination)
}

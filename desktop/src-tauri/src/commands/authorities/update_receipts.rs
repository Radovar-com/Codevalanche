//! The update receipts: the hash-chained audit log and the rollback baseline.
//!
//! Ports the persistence halves of the Electron `staged-install.cjs` (deleted):
//! `update-audit.jsonl` (append-only, each entry hashed over the one before it)
//! and `updates/rollback.json` (the baseline a revert points at).
//!
//! Both are proven against fixtures the PRODUCTION `.cjs` wrote — same bytes,
//! same hashes — because an installed profile written by Electron and one
//! written by the Tauri shell must be the same files, and a chain the other
//! implementation cannot verify is not an audit chain.
//!
//! ## Why the chain is verified before every append
//!
//! An append-only log that nobody checks is a log an attacker can rewrite. The
//! `.cjs` re-reads and re-verifies the WHOLE chain before adding to it — schema,
//! sequence, `previousHash` linkage and each entry's own hash — and throws
//! `update_audit_chain_invalid` rather than appending onto a broken history.
//! That is the property that makes the file evidence rather than decoration, so
//! it is ported exactly.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use codevalanche_fs_journal::atomic::{move_entry, open_scratch_file};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256, Sha512};

mod rotation;
mod staging_files;

use rotation::*;
use staging_files::*;

const STAGING_DIR: &str = "updates";
const AUDIT_NAME: &str = "update-audit.jsonl";
const AUDIT_LOCK_NAME: &str = "update-audit.lock";
const AUDIT_ANCHOR_NAME: &str = "update-audit-anchor.json";
const AUDIT_ANCHOR_SCHEMA: &str = "codevalanche-desktop-update-audit-anchor-v1";
const AUDIT_ROTATION_MARKER_NAME: &str = "update-audit-rotation.json";
const AUDIT_ROTATION_COMMITTED_NAME: &str = "update-audit-rotation.committed.json";
const AUDIT_MAX_BYTES: u64 = 20 * 1024 * 1024;
const AUDIT_MAX_FILES: u32 = 5;
const ROLLBACK_NAME: &str = "rollback.json";
const AUDIT_SCHEMA: &str = "codevalanche-desktop-update-audit-v1";
const ROLLBACK_SCHEMA: &str = "codevalanche-desktop-update-rollback-v1";
/// The same two receipts, written by an installer built before `ea39fa1a9`
/// renamed the product.
///
/// Accepting the tag is NOT the same as trusting the record. The audit chain is
/// still verified over the stored bytes — the legacy tag sits inside the hashed
/// region, so a chain that was rewritten to look canonical without rehashing
/// still fails. The rollback receipt keeps every other invariant (version
/// shape, confined file name, byte count, digest, and the artifact actually
/// being there). Only what this module WRITES next is canonical.
const LEGACY_AUDIT_SCHEMA: &str = "creator-desktop-update-audit-v1";
const LEGACY_ROLLBACK_SCHEMA: &str = "creator-desktop-update-rollback-v1";

fn is_accepted_audit_schema(value: Option<&str>) -> bool {
    matches!(value, Some(AUDIT_SCHEMA) | Some(LEGACY_AUDIT_SCHEMA))
}

pub(crate) fn is_accepted_rollback_schema(value: &str) -> bool {
    value == ROLLBACK_SCHEMA || value == LEGACY_ROLLBACK_SCHEMA
}
static AUDIT_APPEND_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
thread_local! {
    static ROTATION_FAILURE_AFTER: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    static CRASH_MARKER_WRITE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INTERRUPT_MARKER_WRITE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static LEAVE_INTERRUPTED_ROTATION: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn rotation_mutation_boundary() -> io::Result<()> {
    #[cfg(test)]
    {
        return ROTATION_FAILURE_AFTER.with(|remaining| match remaining.get() {
            Some(0) => Err(io::Error::other("injected rotation failure")),
            Some(value) => {
                remaining.set(Some(value - 1));
                Ok(())
            }
            None => Ok(()),
        });
    }
    #[cfg(not(test))]
    {
        Ok(())
    }
}

/// `VERSION_PATTERN` in staged-install.cjs: no separators, no leading dot, so a
/// version can never escape the staging root through a path join.
fn is_version(value: &str) -> bool {
    let bytes = value.as_bytes();
    !value.is_empty()
        && value.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'_' | b'-'))
}

/// `FILE_NAME_PATTERN` in the legacy writer. Keeping the alphabet ASCII-only
/// makes this a filename on every supported platform, rather than a path whose
/// meaning changes between Windows and Unix.
fn is_confined_file_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !value.is_empty()
        && value.len() <= 128
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'.' | b' ' | b'_' | b'(' | b')' | b'+' | b'-')
        })
}

fn decode_sha512(value: &str) -> Option<[u8; 64]> {
    let decoded = BASE64_STANDARD.decode(value).ok()?;
    if decoded.len() != 64 || BASE64_STANDARD.encode(&decoded) != value {
        return None;
    }
    decoded.try_into().ok()
}

fn audit_lock() -> MutexGuard<'static, ()> {
    // A panic cannot make bytes on disk trustworthy or untrustworthy. Recover
    // the mutex and let the next holder re-verify the complete chain instead of
    // permanently disabling update evidence for the rest of the process.
    AUDIT_APPEND_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn audit_generation_path(user_data_path: &Path, generation: u32) -> PathBuf {
    let active = audit_path(user_data_path);
    if generation == 0 {
        return active;
    }
    let mut name = active.as_os_str().to_owned();
    name.push(format!(".{generation}"));
    PathBuf::from(name)
}

fn audit_anchor_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join(STAGING_DIR).join(AUDIT_ANCHOR_NAME)
}

fn read_audit_anchor(user_data_path: &Path) -> Result<Option<(u64, String)>, &'static str> {
    let staging = ensure_plain_staging_directory(user_data_path)?;
    let path = staging.join(AUDIT_ANCHOR_NAME);
    let mut file = match open_single_link_file(&path, false, false) {
        Ok(file) if is_regular_single_link_handle(&file) => file,
        Ok(_) => return Err("update_audit_chain_invalid"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("update_audit_unreadable"),
    };
    let length = file
        .metadata()
        .map_err(|_| "update_audit_unreadable")?
        .len();
    if length == 0 || length > 4096 {
        return Err("update_audit_chain_invalid");
    }
    let mut raw = Vec::with_capacity(length as usize);
    file.read_to_end(&mut raw)
        .map_err(|_| "update_audit_unreadable")?;
    let value: Value = serde_json::from_slice(&raw).map_err(|_| "update_audit_chain_invalid")?;
    let object = value.as_object().ok_or("update_audit_chain_invalid")?;
    if object.get("schema").and_then(Value::as_str) != Some(AUDIT_ANCHOR_SCHEMA) {
        return Err("update_audit_chain_invalid");
    }
    let sequence = object
        .get("firstSequence")
        .and_then(Value::as_u64)
        .filter(|sequence| *sequence > 0)
        .ok_or("update_audit_chain_invalid")?;
    let hash = object
        .get("firstHash")
        .and_then(Value::as_str)
        .filter(|hash| hash.len() == 64)
        .ok_or("update_audit_chain_invalid")?;
    Ok(Some((sequence, hash.to_owned())))
}

fn write_audit_anchor(user_data_path: &Path, entry: &AuditEntry) -> Result<(), &'static str> {
    let staging = ensure_plain_staging_directory(user_data_path)?;
    let temporary = staging.join("update-audit-anchor.json.tmp");
    let final_path = audit_anchor_path(user_data_path);
    let bytes = serde_json::to_vec(&json!({
        "schema": AUDIT_ANCHOR_SCHEMA,
        "firstSequence": entry.sequence,
        "firstHash": entry.hash,
    }))
    .map_err(|_| "update_audit_unwritable")?;
    let mut file = open_scratch_file(&temporary)
        .map_err(|_| "update_audit_unwritable")?;
    file.write_all(&bytes)
        .and_then(|()| file.sync_all())
        .map_err(|_| "update_audit_unwritable")?;
    if !is_regular_single_link_handle(&file) {
        return Err("update_audit_unwritable");
    }
    drop(file);
    move_entry(&temporary, &final_path).map_err(|_| "update_audit_unwritable")
}

fn open_audit_generation(
    user_data_path: &Path,
    generation: u32,
    create: bool,
) -> Result<Option<File>, &'static str> {
    let staging = ensure_plain_staging_directory(user_data_path)?;
    let path = if generation == 0 {
        staging.join(AUDIT_NAME)
    } else {
        let mut name = staging.join(AUDIT_NAME).into_os_string();
        name.push(format!(".{generation}"));
        PathBuf::from(name)
    };
    match open_single_link_file(&path, create, false) {
        Ok(file) if is_regular_single_link_handle(&file) => Ok(Some(file)),
        Ok(_) => Err("update_audit_unwritable"),
        Err(error) if !create && error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("update_audit_unwritable"),
    }
}

fn open_audit_file(user_data_path: &Path, create: bool) -> Result<Option<File>, &'static str> {
    open_audit_generation(user_data_path, 0, create)
}

pub fn audit_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join(STAGING_DIR).join(AUDIT_NAME)
}

pub fn rollback_path(user_data_path: &Path) -> PathBuf {
    user_data_path.join(STAGING_DIR).join(ROLLBACK_NAME)
}

/// SHA-256 over the canonical unsigned text.
fn hash_canonical(canonical: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(canonical.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn hash_entry(unsigned: &AuditEntry) -> String {
    hash_canonical(&unsigned.to_canonical_json())
}

/// The unsigned text of a stored line: everything before the trailing `hash`
/// field, with the closing brace restored.
///
/// KEY ORDER IS LOAD-BEARING, AND THIS IS WHY THE LINE IS NOT RE-SERIALIZED.
/// `JSON.stringify` preserves insertion order; `serde_json::Value` is backed by
/// a `BTreeMap` and emits keys alphabetically. An entry whose
/// `updaterVerification` was written `{state, armed, ok, reason}` comes back out
/// of a parse as `{armed, ok, reason, state}` — different bytes, different hash,
/// and a chain the other implementation "cannot verify" for no real reason.
/// Hashing the ORIGINAL text sidesteps the whole class of problem: whatever the
/// writer emitted is exactly what the reader hashes.
///
/// `.cjs` writes `{ ...unsigned, hash }`, so the hash is always the final field.
fn canonical_from_line(line: &str) -> Option<&str> {
    let trimmed = line.trim_end();
    let marker = trimmed.rfind(",\"hash\":\"")?;
    if !trimmed.ends_with("\"}") {
        return None;
    }
    Some(&trimmed[..marker])
}

/// One audit entry, in the exact field order `staged-install.cjs` writes.
#[derive(Debug, Clone, PartialEq)]
pub struct AuditEntry {
    /// The hash exactly as it was stored. Linking uses this, never a
    /// recomputation, because the stored bytes are the record.
    pub hash: String,
    pub sequence: u64,
    pub previous_hash: Option<String>,
    pub occurred_at: String,
    pub event: String,
    pub from_version: String,
    pub to_version: String,
    pub rollout_stage: String,
    pub reason: String,
    pub installer_path: String,
    pub updater_verification: Value,
    pub handoff_identity: Value,
    pub process_id: Value,
}

impl AuditEntry {
    /// The unsigned entry as `JSON.stringify` produces it: insertion order,
    /// no whitespace. This is what the hash is taken over on both sides.
    fn to_canonical_json(&self) -> String {
        let field = |value: &str| serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into());
        let previous = match &self.previous_hash {
            Some(hash) => field(hash),
            None => "null".to_owned(),
        };
        format!(
            concat!(
                "{{\"schema\":{},\"sequence\":{},\"previousHash\":{},\"occurredAt\":{},",
                "\"event\":{},\"fromVersion\":{},\"toVersion\":{},\"rolloutStage\":{},",
                "\"reason\":{},\"installerPath\":{},\"updaterVerification\":{},",
                "\"handoffIdentity\":{},\"processId\":{}}}"
            ),
            field(AUDIT_SCHEMA),
            self.sequence,
            previous,
            field(&self.occurred_at),
            field(&self.event),
            field(&self.from_version),
            field(&self.to_version),
            field(&self.rollout_stage),
            field(&self.reason),
            field(&self.installer_path),
            self.updater_verification,
            self.handoff_identity,
            self.process_id,
        )
    }

    fn from_object(object: &Map<String, Value>) -> Option<Self> {
        let text = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        Some(Self {
            hash: object
                .get("hash")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            sequence: object.get("sequence").and_then(Value::as_u64)?,
            previous_hash: match object.get("previousHash") {
                Some(Value::Null) | None => None,
                Some(Value::String(hash)) => Some(hash.clone()),
                Some(_) => return None,
            },
            occurred_at: text("occurredAt"),
            event: text("event"),
            from_version: text("fromVersion"),
            to_version: text("toVersion"),
            rollout_stage: text("rolloutStage"),
            reason: text("reason"),
            installer_path: text("installerPath"),
            updater_verification: object
                .get("updaterVerification")
                .cloned()
                .unwrap_or(Value::Null),
            handoff_identity: object
                .get("handoffIdentity")
                .cloned()
                .unwrap_or(Value::Null),
            process_id: object.get("processId").cloned().unwrap_or(Value::Null),
        })
    }
}

fn verify_chain_text_with_pruned_head(
    raw: &str,
    allow_pruned_head: bool,
) -> Result<Vec<AuditEntry>, &'static str> {
    let mut entries = Vec::new();
    let mut previous_hash: Option<String> = None;
    let mut previous_sequence: Option<u64> = None;
    for (index, line) in raw
        .lines()
        .filter(|line| !line.trim().is_empty())
        .enumerate()
    {
        if line.len() as u64 + 1 > AUDIT_MAX_BYTES {
            return Err("update_audit_chain_invalid");
        }
        let parsed: Value = serde_json::from_str(line).map_err(|_| "update_audit_chain_invalid")?;
        let object = parsed.as_object().ok_or("update_audit_chain_invalid")?;
        if !is_accepted_audit_schema(object.get("schema").and_then(Value::as_str)) {
            return Err("update_audit_chain_invalid");
        }
        let entry = AuditEntry::from_object(object).ok_or("update_audit_chain_invalid")?;
        let position_is_valid = if index == 0 {
            entry.sequence > 0
                && (allow_pruned_head || (entry.sequence == 1 && entry.previous_hash.is_none()))
        } else {
            previous_sequence
                .and_then(|sequence| sequence.checked_add(1))
                .is_some_and(|sequence| entry.sequence == sequence)
                && entry.previous_hash == previous_hash
        };
        if !position_is_valid {
            return Err("update_audit_chain_invalid");
        }
        let declared = object
            .get("hash")
            .and_then(Value::as_str)
            .ok_or("update_audit_chain_invalid")?;
        // Hash the ORIGINAL text, not a re-serialization — see `canonical_from_line`.
        let canonical = canonical_from_line(line).ok_or("update_audit_chain_invalid")?;
        let canonical = format!("{canonical}}}");
        if declared != hash_canonical(&canonical) {
            return Err("update_audit_chain_invalid");
        }
        previous_sequence = Some(entry.sequence);
        previous_hash = Some(declared.to_owned());
        entries.push(entry);
    }
    Ok(entries)
}

/// A newline is the commit marker for an audit frame. If the process was killed
/// during its final write, only the bytes after the last newline are
/// uncommitted. A newline-terminated corrupt frame is never repairable here.
fn read_audit_with_tail_recovery(file: &mut File) -> Result<Vec<u8>, &'static str> {
    let length = file
        .metadata()
        .map_err(|_| "update_audit_unreadable")?
        .len();
    if length > AUDIT_MAX_BYTES {
        return Err("update_audit_chain_invalid");
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "update_audit_unreadable")?;
    let mut raw = Vec::new();
    file.read_to_end(&mut raw)
        .map_err(|_| "update_audit_unreadable")?;
    if !raw.is_empty() && !raw.ends_with(b"\n") {
        let committed_length = raw
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |index| index + 1);
        file.set_len(committed_length as u64)
            .and_then(|()| file.sync_all())
            .map_err(|_| "update_audit_unwritable")?;
        raw.truncate(committed_length);
    }
    Ok(raw)
}

fn read_complete_audit_generation(file: &mut File) -> Result<Vec<u8>, &'static str> {
    let length = file
        .metadata()
        .map_err(|_| "update_audit_unreadable")?
        .len();
    if length == 0 || length > AUDIT_MAX_BYTES {
        return Err("update_audit_chain_invalid");
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "update_audit_unreadable")?;
    let mut raw = Vec::new();
    file.read_to_end(&mut raw)
        .map_err(|_| "update_audit_unreadable")?;
    if raw.is_empty() || !raw.ends_with(b"\n") {
        return Err("update_audit_chain_invalid");
    }
    Ok(raw)
}

fn verify_chain_locked_without_anchor(
    user_data_path: &Path,
    allow_pruned_head: bool,
) -> Result<Vec<AuditEntry>, &'static str> {
    if fs::symlink_metadata(audit_generation_path(user_data_path, AUDIT_MAX_FILES)).is_ok() {
        return Err("update_audit_chain_invalid");
    }
    let mut rotated = Vec::new();
    let mut missing_younger_generation = false;
    for generation in 1..AUDIT_MAX_FILES {
        match open_audit_generation(user_data_path, generation, false)? {
            Some(mut file) if !missing_younger_generation => {
                rotated.push(read_complete_audit_generation(&mut file)?);
            }
            Some(_) => return Err("update_audit_chain_invalid"),
            None => missing_younger_generation = true,
        }
    }
    let mut raw = Vec::new();
    for generation in rotated.into_iter().rev() {
        raw.extend_from_slice(&generation);
    }
    if let Some(mut active) = open_audit_file(user_data_path, false)? {
        raw.extend_from_slice(&read_audit_with_tail_recovery(&mut active)?);
    }
    let total_limit = AUDIT_MAX_BYTES
        .checked_mul(AUDIT_MAX_FILES as u64)
        .ok_or("update_audit_chain_invalid")?;
    if raw.len() as u64 > total_limit {
        return Err("update_audit_chain_invalid");
    }
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    // Bytes that are not UTF-8 are damaged content (a torn sector after a
    // power cut), a verdict on the chain like any other broken frame; only a
    // failed read is "unreadable".
    let raw = std::str::from_utf8(&raw).map_err(|_| "update_audit_chain_invalid")?;
    verify_chain_text_with_pruned_head(raw, allow_pruned_head)
}

fn verify_chain_locked(user_data_path: &Path) -> Result<Vec<AuditEntry>, &'static str> {
    let anchor = read_audit_anchor(user_data_path)?;
    let entries = verify_chain_locked_without_anchor(user_data_path, anchor.is_some())?;
    match (anchor, entries.first()) {
        (None, _) => Ok(entries),
        (Some((sequence, hash)), Some(first))
            if first.sequence == sequence && first.hash == hash =>
        {
            Ok(entries)
        }
        (Some(_), _) => Err("update_audit_chain_invalid"),
    }
}

/// Reads and VERIFIES the whole chain. Any completed break refuses the read;
/// only an unterminated final frame from a killed writer is removed.
pub fn verify_chain(user_data_path: &Path) -> Result<Vec<AuditEntry>, &'static str> {
    let _guard = audit_lock();
    let _process_guard = acquire_cross_process_audit_lock(user_data_path)?;
    recover_rotation_transaction(user_data_path)?;
    verify_chain_locked(user_data_path)
}

pub struct AuditAppend<'a> {
    pub event: &'a str,
    pub from_version: &'a str,
    pub to_version: &'a str,
    pub rollout_stage: &'a str,
    pub reason: &'a str,
    pub installer_path: &'a str,
    pub occurred_at: &'a str,
    pub updater_verification: Value,
    pub handoff_identity: Value,
    pub process_id: Option<u64>,
}

fn append_audit_entry_with_io_and_bounds<WriteFrame, SyncFrame>(
    user_data_path: &Path,
    input: AuditAppend<'_>,
    max_bytes: u64,
    max_files: u32,
    write_frame: WriteFrame,
    sync_frame: SyncFrame,
) -> Result<AuditEntry, &'static str>
where
    WriteFrame: FnOnce(&mut File, &[u8]) -> io::Result<()>,
    SyncFrame: FnOnce(&File) -> io::Result<()>,
{
    let _guard = audit_lock();
    let _process_guard = acquire_cross_process_audit_lock(user_data_path)?;
    recover_rotation_transaction(user_data_path)?;
    let existing = match verify_chain_locked(user_data_path) {
        Ok(existing) => existing,
        // Update risk 3 (audit 8 Nov 2026): one damaged line (a power cut, a
        // disk error) used to refuse every later append, and with it every
        // update install, until someone repaired the file by hand. The broken
        // history is now set aside WHOLE (nothing deleted, still evidence)
        // and a new chain starts with an explicit `audit_chain_reset` entry
        // that names where the old one went. It is never silently restarted.
        Err("update_audit_chain_invalid") => {
            let quarantine = quarantine_broken_chain_locked(user_data_path)?;
            vec![write_chain_reset_entry(user_data_path, &quarantine, input.occurred_at)?]
        }
        Err(error) => return Err(error),
    };
    let previous_hash = existing.last().map(|entry| entry.hash.clone());
    let sequence = match existing.last() {
        Some(entry) => entry
            .sequence
            .checked_add(1)
            .ok_or("update_audit_chain_invalid")?,
        None => 1,
    };
    let mut entry = AuditEntry {
        hash: String::new(),
        sequence,
        previous_hash,
        occurred_at: input.occurred_at.to_owned(),
        event: input.event.to_owned(),
        from_version: input.from_version.to_owned(),
        to_version: input.to_version.to_owned(),
        // The closed rollout vocabulary; anything else is `general`.
        rollout_stage: match input.rollout_stage {
            "canary" | "staged" | "general" => input.rollout_stage.to_owned(),
            _ => "general".to_owned(),
        },
        reason: input.reason.to_owned(),
        installer_path: input.installer_path.to_owned(),
        updater_verification: input.updater_verification,
        handoff_identity: input.handoff_identity,
        process_id: match input.process_id {
            Some(pid) if pid > 0 => json!(pid),
            _ => Value::Null,
        },
    };
    let hash = hash_entry(&entry);
    entry.hash = hash.clone();
    let line = {
        let canonical = entry.to_canonical_json();
        // Splice the hash in as the final field, keeping the same field order
        // the `.cjs` produces with `{ ...unsigned, hash }`.
        format!(
            "{},\"hash\":\"{hash}\"}}\n",
            &canonical[..canonical.len() - 1]
        )
    };
    if line.len() as u64 > max_bytes {
        return Err("update_audit_unwritable");
    }
    let active_bytes = match open_audit_file(user_data_path, false)? {
        Some(file) => file
            .metadata()
            .map_err(|_| "update_audit_unwritable")?
            .len(),
        None => 0,
    };
    if active_bytes > 0 && active_bytes + line.len() as u64 > max_bytes {
        rotate_audit_generations(user_data_path, max_files)?;
    }
    let mut file = open_audit_file(user_data_path, true)?.ok_or("update_audit_unwritable")?;
    let prior_length = file
        .metadata()
        .map_err(|_| "update_audit_unwritable")?
        .len();
    let appended_and_synced = file
        .seek(SeekFrom::End(0))
        .and_then(|_| write_frame(&mut file, line.as_bytes()))
        .and_then(|()| sync_frame(&file));
    if appended_and_synced.is_err() {
        // A failed write may already have changed the file. Restore the exact
        // verified boundary and persist that truncation before reporting the
        // append failure, so the same process does not leave poison for restart.
        file.set_len(prior_length)
            .and_then(|()| file.sync_all())
            .map_err(|_| "update_audit_unwritable")?;
        return Err("update_audit_unwritable");
    }
    if !is_regular_single_link_handle(&file) {
        file.set_len(prior_length)
            .and_then(|()| file.sync_all())
            .map_err(|_| "update_audit_unwritable")?;
        return Err("update_audit_unwritable");
    }
    Ok(entry)
}

/// The event that starts a new chain after a broken one was set aside.
pub(crate) const AUDIT_CHAIN_RESET_EVENT: &str = "audit_chain_reset";
const AUDIT_QUARANTINE_PREFIX: &str = "update-audit-quarantine-";
/// Older quarantines beyond this many are removed (each holds at most
/// `AUDIT_MAX_FILES` x `AUDIT_MAX_BYTES`).
const AUDIT_QUARANTINES_KEPT: usize = 3;

/// Moves every file of the broken chain (generations, anchor, rotation
/// markers) into `updates/update-audit-quarantine-<ms>/`. Called with both
/// audit locks held. Returns the quarantine folder's name.
fn quarantine_broken_chain_locked(user_data_path: &Path) -> Result<String, &'static str> {
    let staging = ensure_plain_staging_directory(user_data_path)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default();
    let mut name = format!("{AUDIT_QUARANTINE_PREFIX}{stamp}");
    let mut suffix = 0;
    while staging.join(&name).exists() {
        suffix += 1;
        name = format!("{AUDIT_QUARANTINE_PREFIX}{stamp}-{suffix}");
    }
    let folder = staging.join(&name);
    fs::create_dir(&folder).map_err(|_| "update_audit_unwritable")?;
    let mut members: Vec<String> = (0..=AUDIT_MAX_FILES)
        .map(|generation| {
            if generation == 0 {
                AUDIT_NAME.to_owned()
            } else {
                format!("{AUDIT_NAME}.{generation}")
            }
        })
        .collect();
    members.extend([AUDIT_ANCHOR_NAME, AUDIT_ROTATION_MARKER_NAME, AUDIT_ROTATION_COMMITTED_NAME].map(str::to_owned));
    for member in members {
        let source = staging.join(&member);
        if fs::symlink_metadata(&source).is_err() {
            continue;
        }
        move_entry(&source, &folder.join(&member)).map_err(|_| "update_audit_unwritable")?;
    }
    prune_old_quarantines(&staging);
    Ok(name)
}

fn prune_old_quarantines(staging: &Path) {
    let Ok(entries) = fs::read_dir(staging) else { return };
    let mut folders: Vec<String> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.starts_with(AUDIT_QUARANTINE_PREFIX))
        .collect();
    folders.sort_by_key(|name| {
        let rest = &name[AUDIT_QUARANTINE_PREFIX.len()..];
        let (stamp, suffix) = rest.split_once('-').unwrap_or((rest, "0"));
        (stamp.parse::<u128>().unwrap_or(0), suffix.parse::<u64>().unwrap_or(0))
    });
    let excess = folders.len().saturating_sub(AUDIT_QUARANTINES_KEPT);
    for name in folders.into_iter().take(excess) {
        let _ = fs::remove_dir_all(staging.join(name));
    }
}

/// The first entry of the new chain: sequence 1, no previous hash.
fn write_chain_reset_entry(
    user_data_path: &Path,
    quarantine: &str,
    occurred_at: &str,
) -> Result<AuditEntry, &'static str> {
    let mut entry = AuditEntry {
        hash: String::new(),
        sequence: 1,
        previous_hash: None,
        occurred_at: occurred_at.to_owned(),
        event: AUDIT_CHAIN_RESET_EVENT.to_owned(),
        from_version: String::new(),
        to_version: String::new(),
        rollout_stage: "general".to_owned(),
        reason: format!("update_audit_chain_invalid:quarantined:{quarantine}"),
        installer_path: String::new(),
        updater_verification: Value::Null,
        handoff_identity: Value::Null,
        process_id: Value::Null,
    };
    let hash = hash_entry(&entry);
    entry.hash = hash.clone();
    let canonical = entry.to_canonical_json();
    let line = format!("{},\"hash\":\"{hash}\"}}\n", &canonical[..canonical.len() - 1]);
    let mut file = open_audit_file(user_data_path, true)?.ok_or("update_audit_unwritable")?;
    file.seek(SeekFrom::End(0))
        .and_then(|_| file.write_all(line.as_bytes()))
        .and_then(|()| file.sync_all())
        .map_err(|_| "update_audit_unwritable")?;
    Ok(entry)
}

fn append_audit_entry_with_io<WriteFrame, SyncFrame>(
    user_data_path: &Path,
    input: AuditAppend<'_>,
    write_frame: WriteFrame,
    sync_frame: SyncFrame,
) -> Result<AuditEntry, &'static str>
where
    WriteFrame: FnOnce(&mut File, &[u8]) -> io::Result<()>,
    SyncFrame: FnOnce(&File) -> io::Result<()>,
{
    append_audit_entry_with_io_and_bounds(
        user_data_path,
        input,
        AUDIT_MAX_BYTES,
        AUDIT_MAX_FILES,
        write_frame,
        sync_frame,
    )
}

#[cfg(test)]
fn append_audit_entry_with_bounds(
    user_data_path: &Path,
    input: AuditAppend<'_>,
    max_bytes: u64,
    max_files: u32,
) -> Result<AuditEntry, &'static str> {
    append_audit_entry_with_io_and_bounds(
        user_data_path,
        input,
        max_bytes,
        max_files,
        |file, bytes| file.write_all(bytes),
        File::sync_all,
    )
}

#[cfg(test)]
fn append_audit_entry_with_bounds_and_rotation_failure(
    user_data_path: &Path,
    input: AuditAppend<'_>,
    max_bytes: u64,
    max_files: u32,
    fail_after: usize,
) -> Result<AuditEntry, &'static str> {
    ROTATION_FAILURE_AFTER.with(|remaining| remaining.set(Some(fail_after)));
    let result = append_audit_entry_with_bounds(user_data_path, input, max_bytes, max_files);
    ROTATION_FAILURE_AFTER.with(|remaining| remaining.set(None));
    result
}

#[cfg(test)]
fn append_audit_entry_with_bounds_and_interrupted_rotation(
    user_data_path: &Path,
    input: AuditAppend<'_>,
    max_bytes: u64,
    max_files: u32,
    fail_after: usize,
) -> Result<AuditEntry, &'static str> {
    LEAVE_INTERRUPTED_ROTATION.with(|enabled| enabled.set(true));
    let result = append_audit_entry_with_bounds_and_rotation_failure(
        user_data_path,
        input,
        max_bytes,
        max_files,
        fail_after,
    );
    LEAVE_INTERRUPTED_ROTATION.with(|enabled| enabled.set(false));
    result
}

/// Appends one entry, after serializing and verifying everything before it.
pub fn append_audit_entry(
    user_data_path: &Path,
    input: AuditAppend<'_>,
) -> Result<AuditEntry, &'static str> {
    append_audit_entry_with_io(
        user_data_path,
        input,
        |file, bytes| file.write_all(bytes),
        File::sync_all,
    )
}

fn rollback_artifact_matches(
    user_data_path: &Path,
    previous_version: &str,
    file_name: &str,
    expected_size: u64,
    expected_sha512: &[u8; 64],
) -> bool {
    let staging_path = user_data_path.join(STAGING_DIR);
    let artifact_path = staging_path.join(previous_version).join(file_name);
    // Reject a final symlink before canonicalization, then canonicalize both
    // ends so an intermediate version-directory junction cannot redirect the
    // receipt outside the staging authority.
    match fs::symlink_metadata(&artifact_path) {
        Ok(metadata) if metadata.file_type().is_file() => {}
        _ => return false,
    }
    let canonical_staging = match fs::canonicalize(&staging_path) {
        Ok(path) => path,
        Err(_) => return false,
    };
    let canonical_artifact = match fs::canonicalize(&artifact_path) {
        Ok(path) => path,
        Err(_) => return false,
    };
    let relative = match canonical_artifact.strip_prefix(&canonical_staging) {
        Ok(relative) if relative.components().next().is_some() => relative,
        _ => return false,
    };
    if relative
        .components()
        .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return false;
    }
    let metadata = match fs::metadata(&canonical_artifact) {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return false,
    };
    // The streamed count below is authoritative. This metadata check is merely
    // a cheap rejection and is not trusted as byte evidence by itself.
    if metadata.len() != expected_size {
        return false;
    }
    let mut file = match File::open(&canonical_artifact) {
        Ok(file) => file,
        Err(_) => return false,
    };
    let mut hasher = Sha512::new();
    let mut total = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(_) => return false,
        };
        total = match total.checked_add(read as u64) {
            Some(total) if total <= expected_size => total,
            _ => return false,
        };
        hasher.update(&buffer[..read]);
    }
    total == expected_size && hasher.finalize().as_slice() == expected_sha512
}

/// Reads the legacy v1 rollback baseline for upgrade/UI compatibility only.
///
/// `Ok(None)` means there is none, which is a real answer: no install has
/// replaced a staged version yet. The four projected fields are informational;
/// this reader MUST NEVER authorize a native rollback. Native authorization has
/// to bind its own verified artifact and exact recorded baseline independently.
pub fn read_rollback_record(user_data_path: &Path) -> Result<Option<Value>, &'static str> {
    let path = rollback_path(user_data_path);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("update_rollback_unreadable"),
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|_| "update_rollback_record_invalid")?;
    let object = parsed.as_object().ok_or("update_rollback_record_invalid")?;
    if !object
        .get("schema")
        .and_then(Value::as_str)
        .is_some_and(is_accepted_rollback_schema)
    {
        return Err("update_rollback_record_invalid");
    }
    let previous_version = object
        .get("previousVersion")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !is_version(previous_version) {
        return Err("update_rollback_record_invalid");
    }
    let to_version = object
        .get("toVersion")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !is_version(to_version) {
        return Err("update_rollback_record_invalid");
    }
    let file_name = object
        .get("fileName")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !is_confined_file_name(file_name) {
        return Err("update_rollback_record_invalid");
    }
    let expected_size = object
        .get("sizeBytes")
        .and_then(Value::as_u64)
        .filter(|size| *size > 0)
        .ok_or("update_rollback_record_invalid")?;
    let expected_sha512 = object
        .get("sha512")
        .and_then(Value::as_str)
        .and_then(decode_sha512)
        .ok_or("update_rollback_record_invalid")?;
    let staged = rollback_artifact_matches(
        user_data_path,
        previous_version,
        file_name,
        expected_size,
        &expected_sha512,
    );
    // The contract's shape: the four fields the renderer reads, and `staged`
    // stating whether the baseline artifact is actually there to point at.
    Ok(Some(json!({
        "previousVersion": previous_version,
        "toVersion": to_version,
        "recordedAt": object.get("recordedAt").and_then(Value::as_str).unwrap_or_default(),
        "staged": staged,
    })))
}

#[cfg(test)]
#[path = "update_receipts_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "update_receipts_marker_publication_tests.rs"]
mod marker_publication_tests;

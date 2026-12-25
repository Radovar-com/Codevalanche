//! The one way a rewritten `events.jsonl` replaces the live one, and the
//! backups a pass keeps until it may no longer need them
//! (`codevalancheAgentDurableEventLogCompactionRecovery.ts`).
//!
//! THE SWAP, under `initialize.lock` + `events.append.lock`: the signed
//! `events.compaction.json` is written and fsynced; the temp file is renamed
//! over `events.jsonl`; the ledger, the head and the anchor are written and the
//! backup labelled committed; the transaction file goes. A kill at any instant
//! is finished or undone by the next open (`store_archive::recover`).
use codevalanche_fs_journal::io_scope;
use super::{create_new_under, iso, write_durably, CResult, Fault};
use codevalanche_agent_durable_writer::RecordVerifier;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

pub(crate) const TRANSACTION: &str = "events.compaction.json";
const DOMAIN: &str = "codevalanche-agent-durable-event-log-compaction-transaction-v1";
pub(crate) const BACKUPS_DIR: &str = "backups";
pub(crate) const BACKUP_MANIFEST: &str = "backup.json";
pub(crate) const COMPACTION_LOCK: &str = "compaction.lock";
const BACKUP_FILES: [&str; 6] =
    ["events.jsonl", "events.head.json", "anchor.head.json", "manifest.json", "events.archive-ledger.json", BACKUP_MANIFEST];

pub(crate) struct Transaction {
    pub pass_id: String,
    pub previous_head: String,
    pub next_head: String,
    pub next_ledger: String,
    pub temp_events: String,
    pub events_bytes: u64,
    pub events_sha256: String,
    pub backup_dir: String,
}

pub(super) fn transaction_bytes(verifier:&RecordVerifier,tx:&Transaction)->CResult<String> {
    let mut unsigned = json!({
        "v": 1, "kind": "compaction", "passId": tx.pass_id, "previousHead": tx.previous_head, "nextHead": tx.next_head,
        "nextLedger": tx.next_ledger, "tempEvents": tx.temp_events, "eventsBytes": tx.events_bytes,
        "eventsSha256": tx.events_sha256, "backupDir": tx.backup_dir,
    });
    let mac = verifier.sign(DOMAIN, &unsigned);
    unsigned["mac"] = json!(mac);
    Ok(format!("{}\n",serde_json::to_string_pretty(&unsigned).map_err(|e|e.to_string())?))
}

/// `swapCodevalancheAgentJournalUnderLocks` for a compaction. The caller holds
/// both journal locks, verified the temp file against the next head and ledger,
/// and checked the live journal is still exactly the previous head.
pub(crate) fn swap(root: &Path, anchor: &Path, verifier: &RecordVerifier, tx: &Transaction,raw:&str, fault: &Fault,changed:&mut bool) -> CResult<()> {
    let transaction = root.join(TRANSACTION);
    if transaction.try_exists().map_err(|e| e.to_string())? {
        return Err("codevalanche_agent_event_log_swap_already_pending".into());
    }
    write_durably(root,&transaction,raw.as_bytes())?;
    fault.at("transaction-written")?;
    if let Err(error) = rename_with_retry(root, &root.join(&tx.temp_events), &root.join("events.jsonl")) {
        // The rename is atomic: it failed, so the live journal is the old one.
        let _ = io_scope::remove_file(&transaction);
        return Err(error);
    }
    *changed=true;
    let finished = (|| {
        fault.at("events-renamed")?;
        write_durably(root, &root.join(super::ledger::LEDGER), tx.next_ledger.as_bytes())?;
        fault.at("ledger-written")?;
        write_durably(root, &root.join("events.head.json"), tx.next_head.as_bytes())?;
        codevalanche_projects::fs::write_atomic(anchor, tx.next_head.as_bytes()).map_err(|e| e.message)?;
        fault.at("head-written")?;
        // #182: from here the backup is the journal before a swap that happened.
        label(root, &root.join(&tx.backup_dir), &[("state", json!("committed"))]);
        io_scope::remove_file(&transaction).map_err(|e| e.to_string())
    })();
    if let Err(error) = finished {
        // A simulated kill leaves everything for the next open, as a real one would.
        if !fault.killed() {
            crate::store_archive::recover_swap(root, anchor, verifier).map_err(|e| e.message)?;
        }
        return Err(error);
    }
    Ok(())
}

/// `renameWithRetry`: a scanner holding the file open makes a rename fail for a moment.
pub(crate) fn rename_with_retry(root: &Path, from: &Path, to: &Path) -> CResult<()> {
    let target = super::contained(root, to)?;
    for attempt in 0.. {
        match io_scope::rename(from, &target) {
            Ok(()) => return Ok(()),
            Err(e) if attempt < 9 && e.kind() == std::io::ErrorKind::PermissionDenied => {
                std::thread::sleep(std::time::Duration::from_millis(50 * (attempt + 1)));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    unreachable!()
}

/// Leftovers of an attempt that never reached its transaction file.
pub(crate) fn remove_temp_journals(root: &Path) {
    let Ok(entries) = io_scope::read_dir(root) else { return };
    let pattern = regex::Regex::new(r"^events\.jsonl\.(?:compacting|restoring)-[A-Za-z0-9-]+$").expect("static pattern");
    for entry in entries.flatten() {
        if entry.file_name().to_str().is_some_and(|n| pattern.is_match(n)) {
            let _ = io_scope::remove_file(entry.path());
        }
    }
}

/// n10 H2.5 with #182: the temps of a restore, copies of a backup and so of
/// the journal before masking. The caller holds `compaction.lock`.
pub(crate) fn remove_restoring_temps(root: &Path) {
    let Ok(entries) = io_scope::read_dir(root) else { return };
    let pattern = regex::Regex::new(r"^events\.jsonl\.restoring-[A-Za-z0-9-]+$").expect("static pattern");
    for entry in entries.flatten() {
        if entry.file_name().to_str().is_some_and(|n| pattern.is_match(n)) {
            let _ = io_scope::remove_file(entry.path());
        }
    }
}

/// An archive temp file belongs to an attempt that never reached its swap.
pub(crate) fn remove_orphan_archive_temps(root: &Path) {
    let directory = root.join(super::archive::ARCHIVE_DIR);
    if io_scope::symlink_metadata(&directory).map(|m| m.file_type().is_symlink()).unwrap_or(true) {
        return;
    }
    for entry in io_scope::read_dir(&directory).into_iter().flatten().flatten() {
        if entry.file_name().to_str().is_some_and(|n| n.ends_with(".jsonl.gz.tmp")) {
            let _ = io_scope::remove_file(entry.path());
        }
    }
}

pub(crate) fn sha256_of_file(path: &Path, bytes: u64) -> CResult<String> {
    let mut digest = Sha256::new();
    copy_range(path, 0, bytes, |chunk| {
        digest.update(chunk);
        Ok(())
    })?;
    Ok(format!("{:x}", digest.finalize()))
}

/// Exactly the bytes `[start, end)`, 1 MiB at a time; fails if the file is shorter.
pub(crate) fn copy_range(path: &Path, start: u64, end: u64, mut sink: impl FnMut(&[u8]) -> CResult<()>) -> CResult<()> {
    if end <= start {
        return Ok(());
    }
    let mut file = io_scope::File::open(path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buffer = vec![0u8; 1 << 20];
    let mut position = start;
    while position < end {
        let want = ((end - position) as usize).min(buffer.len());
        let got = file.read(&mut buffer[..want]).map_err(|e| e.to_string())?;
        if got == 0 {
            return Err("codevalanche_agent_journal_prefix_truncated".into());
        }
        sink(&buffer[..got])?;
        position += got as u64;
    }
    Ok(())
}

pub(crate) fn read_backup(dir: &Path) -> CResult<Value> {
    let backup: Value = serde_json::from_slice(&io_scope::read(dir.join(BACKUP_MANIFEST)).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if backup["format"] != "codevalanche.journal-compaction-backup.v1" {
        return Err("codevalanche_agent_journal_backup_format_unknown".into());
    }
    Ok(backup)
}

/// `labelCodevalancheAgentJournalCompactionBackup`: never fails the caller.
pub(crate) fn label(root: &Path, dir: &Path, fields: &[(&str, Value)]) {
    let Ok(mut backup) = read_backup(dir) else { return };
    for (key, value) in fields {
        backup[*key] = value.clone();
    }
    backup["updatedAt"] = json!(iso(super::now_ms()));
    if let Ok(text) = serde_json::to_string_pretty(&backup) {
        let _ = write_durably(root, &dir.join(BACKUP_MANIFEST), format!("{text}\n").as_bytes());
    }
}

/// A prepared backup an earlier attempt made, still exactly the start of the live journal.
pub(crate) struct Reusable {
    pub dir: PathBuf,
    pub backup: Value,
}
fn candidate_rejection(root:&Path,dir:&Path,signer:&RecordVerifier)->CResult<PathBuf> {
    let file=super::contained(root,&dir.join("events.jsonl"))?;
    let meta=io_scope::metadata(&file).map_err(|e|e.to_string())?;
    let tag=signer.sign("codevalanche.journal-backup-integrity-refusal.v1",
        &json!({"logId":signer.manifest()["audit"]["logId"],"name":dir.file_name().and_then(|v|v.to_str()),
            "version":format!("{:?}",super::source_version::read(&file)),"length":meta.len(),"mtime":format!("{:?}",meta.modified().ok())}));
    Ok(root.join(format!("events.compaction-rejected-backup.{tag}")))
}

pub(super) fn mark_rejected(root:&Path,dir:&Path,signer:&RecordVerifier)->CResult<()> {
    write_durably(root,&candidate_rejection(root,dir,signer)?,&[])
}

pub(crate) fn find_reusable(root: &Path, log_id: &Value, head: &Value,cached:Option<&str>,signer:&RecordVerifier) -> Option<Reusable> {
    let mut names: Vec<String> = io_scope::read_dir(root.join(BACKUPS_DIR))
        .ok()?
        .flatten()
        .filter_map(|e| e.file_name().to_str().map(str::to_owned))
        .collect();
    names.sort();
    names.reverse();
    for name in names {
        let dir = root.join(BACKUPS_DIR).join(&name);
        let Ok(backup) = read_backup(&dir) else { continue };
        let (Some(bytes), Some(count)) = (backup["eventsBytes"].as_u64(), backup["eventCount"].as_u64()) else { continue };
        if backup["state"] != "prepared" || backup["logId"] != *log_id {
            continue;
        }
        if bytes > head["eventsBytes"].as_u64().unwrap_or(0) || count > head["eventCount"].as_u64().unwrap_or(0) {
            continue;
        }
        let copy = dir.join("events.jsonl");
        if io_scope::metadata(&copy).map(|m| m.len()).unwrap_or(u64::MAX) != bytes {
            continue;
        }
        if candidate_rejection(root,&dir,signer).ok().is_some_and(|path|path.exists()) {continue;}
        let sha = backup["eventsSha256"].as_str().unwrap_or("");
        let prefix=match cached {
            Some(text)=>text.as_bytes().get(..usize::try_from(bytes).ok()?).map(super::sha256_hex),
            None=>sha256_of_file(&root.join("events.jsonl"),bytes).ok(),
        };
        // write_backup independently verifies the complete on-disk copy after
        // an extension is durable. Here we only identify the authenticated prefix.
        if prefix.as_deref()!=Some(sha) {continue;}
        return Some(Reusable { dir, backup });
    }
    None
}

pub(crate) struct Snapshot {
    pub head: Value,
    pub head_raw: String,
    pub anchor_raw: String,
    pub manifest_raw: String,
}

fn backup_document(anchor:&Path,log_id:&Value,snapshot:&Snapshot,reusable:Option<&Reusable>,now_ms:i64,copied:&str,had_ledger:bool)->CResult<Value> {
    let events_bytes=snapshot.head["eventsBytes"].as_u64().ok_or("journal_integer_invalid")?;
    let now = iso(now_ms);
    Ok(json!({
        "format": "codevalanche.journal-compaction-backup.v1",
        "state": "prepared",
        "createdAt": reusable.map(|r| r.backup["createdAt"].clone()).unwrap_or(json!(now)),
        "updatedAt": now,
        "logId": log_id,
        "eventCount": snapshot.head["eventCount"],
        "eventsBytes": events_bytes,
        "eventsSha256": copied,
        "auditBytes": snapshot.head["auditBytes"],
        "anchorPath": anchor.to_str().ok_or("journal_path_not_utf8")?,
        "hadLedger": had_ledger,
        "restore": "Before the compaction this folder names, the journal was: events.jsonl here (the first eventsBytes bytes), events.head.json here, and the anchor (anchor.head.json here, at anchorPath). events.audit.jsonl was never changed. Lines added after the compaction are kept by restoreCodevalancheAgentJournalFromBackupUnderLocks.",
    }))
}

/// These are distinct, mandatory v1 control-file writes in a successful swap.
/// The transaction itself contains both head strings as escaped JSON.
pub(super) fn minimum_control_writes(
    anchor:&Path,log_id:&Value,snapshot:&Snapshot,reusable:Option<&Reusable>,now:i64,
    source_digest:&str,prior_ledger:Option<&str>,next_head:&Value,
)->CResult<u64> {
    let backup=backup_document(anchor,log_id,snapshot,reusable,now,source_digest,prior_ledger.is_some())?;
    let pretty_len=|value:&Value|serde_json::to_vec_pretty(value).map(|b|b.len() as u64+1).map_err(|e|e.to_string());
    let prepared=pretty_len(&backup)?;
    let head=pretty_len(next_head)?;
    let mirrored=(snapshot.head_raw.len()+snapshot.anchor_raw.len()+snapshot.manifest_raw.len()+prior_ledger.unwrap_or("").len()) as u64;
    // Digest and MAC are fixed-width in both the new ledger and its copy in
    // the signed swap intent. Optional backup relabelling is excluded.
    let ledger_floor=serde_json::to_vec(&json!({"v":1,"logId":log_id,"keyId":snapshot.head["keyId"],
        "lineCount":snapshot.head["eventCount"],"rewrittenCount":0,"bitmap":"","digest":"0".repeat(64),"passes":[],"mac":"0".repeat(64)}))
        .map_err(|e|e.to_string())?.len() as u64+1;
    Ok(mirrored+prepared+snapshot.head_raw.len() as u64+3*head+2*ledger_floor)
}

/// `writeBackup`: a byte copy of the committed `events.jsonl`, verified by
/// reading it back against the live bytes, with the head, anchor, manifest
/// and ledger beside it, then its label. Returns the dir and the copy's sha256.
/// `prefix`: the digest so far of the reusable copy this pass read back, and
/// of the unchanged live bytes it names; only what follows is read.
pub(crate) fn write_backup(
    root: &Path,
    anchor: &Path,
    log_id: &Value,
    snapshot: &Snapshot,
    reusable: Option<&Reusable>,
    now_ms: i64,
    verified:Option<(&str,Option<&str>,Option<&str>)>,
    mirror:Option<&mut dyn FnMut(&mut io_scope::File)->CResult<()>>,
    prefix:Option<&Sha256>,
    signer:&RecordVerifier,
    fault:&super::Fault,
) -> CResult<(PathBuf, String)> {
    let dir = match reusable {
        Some(r) => r.dir.clone(),
        None => root.join(BACKUPS_DIR).join(format!("journal-{}Z-{}", stamp(now_ms), super::uuid8())),
    };
    let birth=if reusable.is_none() {
        let marker=super::backup_recovery::birth(root,&dir,signer)?;
        fault.at("backup-birth-durable")?;
        fs::create_dir(super::contained(root,&dir)?).map_err(|e|e.to_string())?;
        fault.at("backup-directory-created")?;
        Some(marker)
    } else {None};
    let events_bytes = snapshot.head["eventsBytes"].as_u64().ok_or("journal_integer_invalid")?;
    let copy = dir.join("events.jsonl");
    let from = reusable.and_then(|r| r.backup["eventsBytes"].as_u64()).unwrap_or(0);
    let undo=super::backup_recovery::Undo::begin(root,&dir,from,reusable.is_none(),signer)?;
    let saved=(||->CResult<String> {
    {
        let mut file = if reusable.is_some() {
            io_scope::Tracked::new(codevalanche_fs_journal::atomic::open_existing_for_write(&super::contained(root, &copy)?).map_err(|e| e.to_string())?, &copy, 0)
        } else {
            create_new_under(root, &copy)?
        };
        file.seek(SeekFrom::Start(from)).map_err(|e| e.to_string())?;
        if let Some(fill)=mirror {
            if from!=0 {return Err("compaction_mirrored_prefix_invalid".into());}
            fill(&mut file)?;
        } else if let Some((_,_,Some(text)))=verified {
            let cached=text.as_bytes().get(from as usize..events_bytes as usize).ok_or("compaction_verified_source_missing")?;
            for chunk in cached.chunks(64*1024) {
                file.write_all(chunk).map_err(|e|e.to_string())?;
                fault.at("backup-chunk-written")?;
            }
        } else {
            copy_range(&root.join("events.jsonl"), from, events_bytes, |chunk| {
                file.write_all(chunk).map_err(|e| e.to_string())?;
                fault.at("backup-chunk-written")
            })?;
        }
        file.set_len(events_bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
    }
    fault.at("backup-copy-synced")?;
    let digest_of = |path: &Path| -> CResult<String> {
        let (mut digest, known) = prefix.map_or((Sha256::new(), 0), |digest| (digest.clone(), from));
        copy_range(path, known, events_bytes, |chunk| {
            digest.update(chunk);
            Ok(())
        })?;
        Ok(format!("{:x}", digest.finalize()))
    };
    let copied = digest_of(&copy)?;
    let live=match verified {Some((digest,_,_))=>digest.to_owned(),None=>digest_of(&root.join("events.jsonl"))?};
    if copied != live {
        fault.at("backup-rejected-before-debit")?;
        return Err("codevalanche_agent_journal_compaction_backup_mismatch".into());
    }
    undo.protect_controls()?;
    undo.publish("events.head.json", snapshot.head_raw.as_bytes(), fault)?;
    fault.at("backup-head-published")?;
    undo.publish("anchor.head.json", snapshot.anchor_raw.as_bytes(), fault)?;
    undo.publish("manifest.json", snapshot.manifest_raw.as_bytes(), fault)?;
    let ledger=match verified {Some((_,ledger,_))=>ledger.map(str::to_owned),None=>super::ledger::read_raw(root)?};
    match &ledger {
        Some(raw) => undo.publish(super::ledger::LEDGER, raw.as_bytes(), fault)?,
        None => {
            let _ = io_scope::remove_file(dir.join(super::ledger::LEDGER));
        }
    }
    let backup=backup_document(anchor,log_id,snapshot,reusable,now_ms,&copied,ledger.is_some())?;
    undo.publish(BACKUP_MANIFEST,format!("{}\n", serde_json::to_string_pretty(&backup).map_err(|e| e.to_string())?).as_bytes(),fault)?;
    fault.at("backup-label-published")?;
    Ok(copied)
    })();
    match saved {
        Ok(digest)=>{undo.commit()?;if let Some(m)=birth {super::backup_recovery::finish_birth(&m)?;}Ok((dir,digest))}
        Err(error)=>{if !fault.killed(){undo.restore()?;if let Some(m)=birth {super::backup_recovery::finish_birth(&m)?;}}Err(error)}
    }
}

/// `removeCodevalancheAgentJournalCompactionBackup`: the copy first, its label
/// last; nothing for a link or a folder holding anything a backup never holds.
pub(crate) fn remove_backup(dir: &Path) -> bool {
    let Ok(meta) = io_scope::symlink_metadata(dir) else { return false };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return false;
    }
    let Ok(entries) = io_scope::read_dir(dir) else { return false };
    let temp = regex::Regex::new(r"\.\d+\.[0-9a-f-]{36}\.tmp$").expect("static pattern");
    let mut names = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else { return false };
        if !BACKUP_FILES.contains(&temp.replace(&name, "").as_ref()) {
            return false;
        }
        if !io_scope::symlink_metadata(entry.path()).is_ok_and(|m| m.is_file()) {
            return false;
        }
        names.push(name);
    }
    names.sort_by_key(|n| n == BACKUP_MANIFEST);
    for name in names {
        if io_scope::remove_file(dir.join(name)).is_err() {
            return false;
        }
    }
    fs::remove_dir(dir).is_ok()
}

/// `removeCommittedCodevalancheAgentJournalCompactionBackups`; the caller holds `compaction.lock`.
pub(crate) fn remove_committed_backups(root: &Path) -> u64 {
    if root.join(TRANSACTION).exists() {
        return 0;
    }
    let backups = root.join(BACKUPS_DIR);
    if io_scope::symlink_metadata(&backups).map(|m| m.file_type().is_symlink()).unwrap_or(true) {
        return 0;
    }
    let mut removed = 0;
    for entry in io_scope::read_dir(&backups).into_iter().flatten().flatten() {
        let dir = entry.path();
        let Ok(backup) = read_backup(&dir) else {
            if !io_scope::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_symlink())
                && io_scope::read_dir(&dir).is_ok_and(|mut d| d.next().is_none())
            {
                let _ = fs::remove_dir(&dir);
            }
            continue;
        };
        if backup["state"] == "committed" && backup.get("retained").is_none_or(Value::is_null) && remove_backup(&dir) {
            removed += 1;
        }
    }
    let _ = fs::remove_dir(&backups);
    removed
}

/// `new Date(ms).toISOString().replace(/[-:.]/g, "").slice(0, 15)`.
pub(crate) fn stamp(now_ms: i64) -> String {
    iso(now_ms).replace(['-', ':', '.'], "")[..15].to_owned()
}

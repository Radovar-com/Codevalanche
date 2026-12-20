//! Settle a signed archive intent after publication or a cold restart.
use super::{
    archive, can_retire_archives, contained, expiry_policy, io_scope, journal_locks, ledger,
    verify_destination, versions, write_durably, CResult, RuntimeStore, VerifiedVersions, DOMAIN, RECEIPT,
};
use crate::journal_compaction::{cost, expiry_checkpoint};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

pub(super) fn recover_verified(store: &RuntimeStore, verified: Option<&VerifiedVersions>) -> CResult<()> {
    let root = store.journal_root();
    let authority = store.compaction_exclusive(|journal| journal.record_verifier())?;
    let receipt = contained(root, &root.join(RECEIPT))?;
    let mut tx: Value = serde_json::from_slice(&io_scope::read(&receipt).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let mac = tx
        .as_object_mut()
        .and_then(|m| m.shift_remove("mac"))
        .ok_or("expiry_receipt_invalid")?;
    if tx["logId"] != authority.manifest()["audit"]["logId"]
        || !authority.verify(DOMAIN, &tx, mac.as_str().unwrap_or(""))
    {
        return Err("expiry_receipt_invalid".into());
    }
    cost::check_intent(&mac)?;
    if cost::legacy_resume()? {
        if tx["ioBalance"] == 1 {
            return Err("archive_restart_balance_missing".into());
        }
        cost::adopt_legacy(root, &authority, &mac)?;
    }
    let abandoned = cost::unpublished_recovery()?;
    // The intent already includes the exact signed predecessor. Authenticate
    // that copy now and require byte equality with the live ledger under
    // the journal locks. An interrupted attempt need only read it once.
    let raw = if abandoned.is_some() {
        tx["priorLedger"]
            .as_str()
            .ok_or("expiry_ledger_missing")?
            .to_owned()
    } else {
        ledger::read_raw(root)?.ok_or("expiry_ledger_missing")?
    };
    let current = ledger::parse(&raw, &authority)?;
    // Borrow the authenticated documents once. Match the first pass with
    // each id, just like the ordered ledger walk.
    let mut passes = HashMap::new();
    for pass in current.document["passes"]
        .as_array()
        .ok_or("expiry_ledger_missing")?
    {
        if let Some(id) = pass["id"].as_str() {
            passes.entry(id).or_insert(pass);
        }
    }
    let mut scratch_ids = Vec::new();
    let mut obsolete = Vec::new();
    let mut active_replacements = Vec::new();
    let mut names = HashSet::new();
    let additional = match tx.get("additional") {
        Some(pairs) => pairs.as_array().ok_or("expiry_receipt_invalid")?.as_slice(),
        None => &[],
    };
    for pair in std::iter::once(&tx).chain(additional) {
        let validated = |field: &str| {
            pair[field]
                .as_str()
                .filter(|id| crate::projection::valid_id(id))
                .ok_or("expiry_receipt_invalid")
        };
        let old = validated("old")?;
        let new = validated("new")?;
        if !names.insert(old) || !names.insert(new) {
            return Err("expiry_receipt_invalid".into());
        }
        scratch_ids.push(new);
        obsolete.push(match (passes.contains_key(old), passes.get(new)) {
            (true, None) => new,
            (false, Some(&pass)) => {
                active_replacements.push((old, new, pass));
                old
            }
            _ => return Err("expiry_generation_ambiguous".into()),
        });
    }
    if !can_retire_archives(root)? {
        return Err("expiry_backup_pending".into());
    }
    if let Some(intent) = abandoned {
        if tx["ioBalance"] != 1
            || !active_replacements.is_empty()
            || obsolete
                .iter()
                .any(|id| passes.keys().any(|active| active.eq_ignore_ascii_case(id)))
        {
            return Err("expiry_generation_ambiguous".into());
        }
        store.wire_shadows().map_err(|e| e.message)?;
        let directory = root.to_owned();
        let candidates: Vec<String> = obsolete.into_iter().map(str::to_owned).collect();
        store.compaction_exclusive(move |_| -> CResult<()> {
            let _locks = journal_locks(&directory)?;
            if !can_retire_archives(&directory)?
                || ledger::read_raw(&directory)?.as_ref() != Some(&raw)
                || directory
                    .join("events.transaction.json")
                    .try_exists()
                    .map_err(|e| e.to_string())?
            {
                return Err("journal_changed".into());
            }
            preserve_candidate(&directory, intent, &candidates)
        })??;
        return cost::finish_expiry();
    }
    // The previous files are the recovery copy until the published bytes on
    // disk have been confirmed. A v1 intent can identify the active pair too.
    for &(_, new, active) in &active_replacements {
        // Only this owner's full verification can populate the map. A new
        // owner, changing files or an unavailable OS witness pays full readback.
        if let Some(witnesses) = verified {
            if witnesses
                .get(new)
                .is_some_and(|stamp| versions(root, new).as_ref() == Some(stamp))
            {
                continue;
            }
            // Keep both generations and the signed intent. The next owner
            // authenticates the destination on its separate recovery balance.
            return Ok(());
        }
        if let Err(error) = verify_destination(root, active) {
            // Only a positive integrity finding justifies changing a signed ledger.
            // Budget exhaustion, sharing violations and device errors are retryable.
            if !matches!(
                error.as_str(),
                "archive_generation_invalid"
                    | "archive_index_invalid"
                    | "archive_size_invalid"
                    | "expiry_destination_missing"
                    | "expiry_destination_digest_mismatch"
            ) {
                return Err(error);
            }
            if let Some(previous) = tx["priorLedger"].as_str() {
                let mut prior = ledger::parse(previous, &authority)?;
                let fallback = std::mem::take(
                    prior.document["passes"]
                        .as_array_mut()
                        .ok_or("expiry_ledger_missing")?,
                );
                if !active_replacements
                    .iter()
                    .all(|(old, _, _)| fallback.iter().any(|p| p["id"].as_str() == Some(*old)))
                {
                    return Err("expiry_generation_ambiguous".into());
                }
                let directory = root.to_owned();
                let prior_raw = previous.to_owned();
                let expected = raw;
                store.compaction_exclusive(move |_| -> CResult<()> {
                    let _locks = journal_locks(&directory)?;
                    if ledger::read_raw(&directory)?.as_ref() != Some(&expected) {
                        return Err("journal_changed".into());
                    }
                    for pass in fallback {
                        let (path, index, _) = expiry_policy::source_index(&directory, &pass)?;
                        archive::verify_member_index(&path, &index)?;
                    }
                    write_durably(&directory, &directory.join(ledger::LEDGER), prior_raw.as_bytes())
                })??;
            }
            return Err(error);
        }
    }
    // Signed journals have one native owner. LegacyReader::restore locks its
    // string table from before it reads the ledger until it finishes the gzip.
    // Taking that mutex after publication drains every reader of the old ID.
    store.wire_shadows().map_err(|e| e.message)?;
    // Scratch always belongs to the candidate, even when that candidate has
    // become active and the obsolete archive belongs to its predecessor.
    for new in scratch_ids {
        let scratch = archive::paths(root, new).archive.with_extension("order.tmp");
        match io_scope::remove_file(contained(root, &scratch)?) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    for id in obsolete {
        let paths = archive::paths(root, id);
        for path in [paths.archive, paths.index] {
            let path = contained(root, &path)?;
            match io_scope::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
        }
    }
    expiry_checkpoint::clear(root)?;
    io_scope::remove_file(receipt).map_err(|e| e.to_string())?;
    cost::finish_expiry()
}

pub(in crate::journal_compaction) fn backup_directory(
    root: &Path,
    intent: u128,
) -> CResult<std::path::PathBuf> {
    let dir = contained(root, &root.join(format!("archive-recovery-{intent:032x}")))?;
    if !dir.try_exists().map_err(|e| e.to_string())? {
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
    }
    codevalanche_projects::fs::assert_physical_directory(&dir).map_err(|e| e.message)?;
    Ok(dir)
}

// No publication, file copying, or deletion. A retry finds earlier moves
// already complete. An existing destination never authorizes overwriting it.
// The signed receipt remains the restart signal until the last durable move.
fn preserve_candidate(root: &Path, intent: u128, candidates: &[String]) -> CResult<()> {
    use codevalanche_fs_journal::atomic::{move_entry_no_replace, sync_dir};
    use expiry_checkpoint::{CURSOR, PLAN, WORK};
    let backup = backup_directory(root, intent)?;
    let archives = root.join(archive::ARCHIVE_DIR);
    codevalanche_projects::fs::assert_physical_directory(&archives).map_err(|e| e.message)?;
    let preserve = |path: &Path, required: bool| -> CResult<()> {
        let from = contained(root, path)?;
        match io_scope::symlink_metadata(&from) {
            Ok(meta) if meta.is_file() => {
                #[cfg(windows)]
                if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
                    return Err("archive_recovery_source_invalid".into());
                }
            }
            Err(e) if !required && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            _ => return Err("archive_recovery_source_invalid".into()),
        }
        let dest = contained(
            root,
            &backup.join(from.file_name().ok_or("archive_recovery_source_invalid")?),
        )?;
        if dest.try_exists().map_err(|e| e.to_string())? {
            return Err("archive_recovery_backup_conflict".into());
        }
        move_entry_no_replace(&from, &dest).map_err(|e| e.to_string())
    };
    for id in candidates {
        let paths = archive::paths(root, id);
        preserve(&paths.archive.with_extension("order.tmp"), false)?;
        preserve(&paths.index, false)?;
        preserve(&paths.archive, false)?;
    }
    for name in [WORK, PLAN, CURSOR] {
        preserve(&root.join(name), false)?;
    }
    for dir in [backup.as_path(), &archives, root] {
        sync_dir(dir).map_err(|e| e.to_string())?;
    }
    preserve(&root.join(RECEIPT), true)?;
    sync_dir(&backup).map_err(|e| e.to_string())?;
    sync_dir(root).map_err(|e| e.to_string())
}

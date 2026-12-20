//! Local-prefix-cache multi-effect custody, durability, recovery and replay.
//!
//! Effects are executable only through an accepted resource-typed borrowed
//! guard. Product admission, vendor wiring and migration cutover remain
//! disconnected until their separate authorities are integrated.

use codevalanche_host_api::request::{WireLocalPrefixCacheCommit, WirePrefixCacheDeleteTarget};
use codevalanche_host_api::response::{
    WireLocalPrefixCacheCommitted, WirePrefixCacheDeletedTarget, WirePrefixCacheIndexReceipt,
    WirePrefixCacheSaveReceipt,
};
use codevalanche_host_api::{HostRequest, HostResponse};
use codevalanche_fs_journal::ops::{FileOp, Precondition, TransactionId, TransactionPlan};
use codevalanche_fs_journal::txn::{Transaction, TransactionContext};
use codevalanche_fs_journal::{FsError, FsErrorCode, FsLimits};
use codevalanche_fs_journal::recovery::TransactionVerdict;
use serde::Deserialize;
use std::fs::File;
use std::path::{Path, PathBuf};

const MAX_INDEX_BYTES: usize = 64 * 1024;
const MAX_DELETE_TARGETS: usize = 64;

#[derive(Debug)]
pub struct EffectError {
    pub code: &'static str,
    pub detail: String,
    pub caller_fixable: bool,
}

impl EffectError {
    fn permanent(code: &'static str, detail: impl Into<String>) -> Self {
        Self { code, detail: detail.into(), caller_fixable: false }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpectedHandleRole {
    RequestLease,
    CacheRoot,
    PendingSlot,
    IndexBefore,
    DeleteTarget,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedHandle {
    pub role: ExpectedHandleRole,
    pub path: PathBuf,
    pub identity_sha256: Option<String>,
    pub directory: bool,
}

pub fn committed_replay_paths(
    request: &WireLocalPrefixCacheCommit,
) -> Result<[PathBuf; 5], &'static str> {
    validate_dormant_request(request)?;
    let request_sha256 = codevalanche_sha256::sha256_hex(
        &serde_json::to_vec(&HostRequest::FsLocalPrefixCacheCommit(request.clone()))
            .map_err(|_| "local_prefix_cache_request_invalid")?,
    );
    let transaction_id = transaction_id(request, &request_sha256)
        .map_err(|_| "local_prefix_cache_request_invalid")?;
    let state_dir = state_dir(request).map_err(|_| "local_prefix_cache_request_invalid")?;
    Ok([
        request_lease_path(request)?,
        request.cache_root.clone(),
        request.cache_root.join(&request.final_filename),
        request.cache_root.join(&request.index_filename),
        receipt_path(&state_dir, &transaction_id),
    ])
}

#[cfg(windows)]
pub fn validate_committed_replay(
    request: &WireLocalPrefixCacheCommit,
    handles: &mut [File],
) -> Result<(), String> {
    if !matches!(handles.len(), 3 | 4) {
        return Err("local_prefix_cache_replay_handle_count_invalid".into());
    }
    let request_sha256 = codevalanche_sha256::sha256_hex(
        &serde_json::to_vec(&HostRequest::FsLocalPrefixCacheCommit(request.clone()))
            .map_err(|_| "local_prefix_cache_replay_request_invalid")?,
    );
    let transaction_id = transaction_id(request, &request_sha256)
        .map_err(|error| error.code.to_owned())?;
    let state_dir = state_dir(request).map_err(|error| error.code.to_owned())?;
    let limits = limits(request, MAX_INDEX_BYTES);
    let Some(TransactionVerdict::Complete { applied, committed_at_ms, .. }) =
        codevalanche_fs_journal::recovery::transaction_verdict(
            &state_dir,
            &transaction_id,
            &limits,
        )
        .map_err(|_| "local_prefix_cache_replay_journal_invalid")?
    else {
        return Err("local_prefix_cache_replay_not_committed".into());
    };
    if identity_sha256(&handles[0], true).map_err(|error| error.code.to_owned())?
        != request.cache_root_identity_sha256
    {
        return Err("local_prefix_cache_replay_root_mismatch".into());
    }
    let (slot_bytes, slot_sha256) =
        hash_handle(&mut handles[1], request.save_bytes).map_err(|error| error.code.to_owned())?;
    let slot_identity = identity_sha256(&handles[1], false)
        .map_err(|error| error.code.to_owned())?;
    if slot_bytes != request.save_bytes || slot_sha256 != request.save_sha256 {
        return Err("local_prefix_cache_replay_slot_mismatch".into());
    }
    let index_bytes = codevalanche_native_protocol::bulk::base64_decode(
        &request.index_document_base64,
    )
    .map_err(|_| "local_prefix_cache_replay_index_invalid")?;
    let (_, index_sha256) = hash_handle(&mut handles[2], index_bytes.len() as u64)
        .map_err(|error| error.code.to_owned())?;
    let index_identity = identity_sha256(&handles[2], false)
        .map_err(|error| error.code.to_owned())?;
    if index_sha256 != request.index_after_sha256 {
        return Err("local_prefix_cache_replay_index_mismatch".into());
    }
    for target in &request.delete_targets {
        require_absent_for_replay(&request.cache_root.join(&target.filename))
            .map_err(|error| error.code.to_owned())?;
    }
    let deleted = request
        .delete_targets
        .iter()
        .map(|target| WirePrefixCacheDeletedTarget {
            filename: target.filename.clone(),
            identity_sha256: target.identity_sha256.clone(),
        })
        .collect::<Vec<_>>();
    let digest = transaction_receipt_sha256(
        &transaction_id,
        applied,
        committed_at_ms,
        &slot_identity,
        &index_identity,
        &deleted,
    )
    .map_err(|error| error.code.to_owned())?;
    let expected = build_committed(
        request,
        &request_sha256,
        slot_identity,
        index_identity,
        deleted,
        digest,
    );
    if handles.len() == 4 {
        let receipt_bytes = read_bounded_handle(&mut handles[3], 64 * 1024)
            .map_err(|error| error.code.to_owned())?;
        let response: HostResponse = serde_json::from_slice(&receipt_bytes)
            .map_err(|_| "local_prefix_cache_replay_receipt_invalid")?;
        if response != HostResponse::LocalPrefixCacheCommitted(expected) {
            return Err("local_prefix_cache_replay_receipt_mismatch".into());
        }
    } else {
        let receipt = receipt_path(&state_dir, &transaction_id);
        match std::fs::symlink_metadata(&receipt) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err("local_prefix_cache_replay_receipt_handle_missing".into()),
        }
        let replayed = replay_committed(
            request,
            &request_sha256,
            &transaction_id,
            &state_dir,
            applied,
            committed_at_ms,
        )
        .map_err(|error| error.code.to_owned())?;
        if replayed != HostResponse::LocalPrefixCacheCommitted(expected) {
            return Err("local_prefix_cache_replay_reconstruction_mismatch".into());
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IndexDocument {
    format: String,
    namespace: String,
    entries: Vec<IndexEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IndexEntry {
    affinity: String,
    filename: String,
    size_bytes: u64,
    sha256: String,
    last_used_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestLeaseDocument {
    schema: String,
    generation: String,
    migration_receipt_sha256: String,
    operation_id: String,
    request_lease_id: String,
    cache_root_identity_sha256: String,
    package_identity_sha256: String,
    protocol_sha256: String,
    anchor_identity_sha256: String,
}

pub fn request_lease_path(request: &WireLocalPrefixCacheCommit) -> Result<PathBuf, &'static str> {
    if !valid_request_lease_id(&request.request_lease_id) {
        return Err("local_prefix_cache_request_lease_invalid");
    }
    Ok(PathBuf::from(format!(
        "{}.lock",
        request.cache_root.to_string_lossy()
    ))
    .join("requests")
    .join(format!("{}.json", request.request_lease_id)))
}

#[cfg(windows)]
pub fn validate_request_lease_handle(
    request: &WireLocalPrefixCacheCommit,
    lease: &mut File,
    protocol_sha256: &str,
    anchor_identity_sha256: &str,
) -> Result<(), String> {
    let bytes = read_bounded_handle(lease, 16 * 1024).map_err(|error| error.code.to_owned())?;
    if codevalanche_sha256::sha256_hex(&bytes) != request.request_lease_digest {
        return Err("local_prefix_cache_request_lease_digest_mismatch".into());
    }
    let document: RequestLeaseDocument = serde_json::from_slice(&bytes)
        .map_err(|_| "local_prefix_cache_request_lease_invalid")?;
    if document.schema != "codevalanche.prefix-cache-request-lease/v1"
        || !valid_id(&document.generation)
        || !sha256(&document.migration_receipt_sha256)
        || document.operation_id != request.operation_id
        || document.request_lease_id != request.request_lease_id
        || document.cache_root_identity_sha256 != request.cache_root_identity_sha256
        || !sha256(&document.package_identity_sha256)
        || document.protocol_sha256 != protocol_sha256
        || document.anchor_identity_sha256 != anchor_identity_sha256
    {
        return Err("local_prefix_cache_request_lease_correlation_mismatch".into());
    }
    Ok(())
}

pub fn validate_dormant_request(
    request: &WireLocalPrefixCacheCommit,
) -> Result<Vec<ExpectedHandle>, &'static str> {
    if request.resource != "local-prefix-cache"
        || !valid_id(&request.operation_id)
        || !valid_id(&request.request_lease_id)
        || !sha256(&request.request_lease_digest)
        || !request.cache_root.is_absolute()
        || !sha256(&request.cache_root_identity_sha256)
        || !sha256(&request.cache_namespace_sha256)
        || request.slot_id != 0
        || !sha256(&request.affinity_sha256)
        || request
            .slot_identity_before_sha256
            .as_deref()
            .is_some_and(|value| !sha256(value))
        || !publication_id(&request.publication_id)
        || request.save_bytes == 0
        || request.save_bytes > request.file_upper_bound_bytes
        || !sha256(&request.save_sha256)
        || request.index_filename != "index.json"
        || request.index_pending_filename != "index.pending"
        || request
            .index_before_sha256
            .as_deref()
            .is_some_and(|value| !sha256(value))
        || !sha256(&request.index_after_sha256)
        || request.index_after_sha256 == request.index_before_sha256.as_deref().unwrap_or_default()
        || !(2..=64).contains(&request.max_entries)
        || request.entry_count_after > request.max_entries
        || request.file_upper_bound_bytes == 0
        || request.total_upper_bound_bytes < request.file_upper_bound_bytes.saturating_mul(2)
        || request.total_bytes_after > request.total_upper_bound_bytes
        || request.total_bytes_after < request.save_bytes
        || request.delete_targets.len() > MAX_DELETE_TARGETS
    {
        return Err("local_prefix_cache_request_invalid");
    }
    if request.pending_filename
        != format!(
            "{}.{}.pending",
            request.affinity_sha256, request.publication_id
        )
        || request.final_filename
            != format!(
                "{}.{}.slot",
                request.affinity_sha256, request.publication_id
            )
    {
        return Err("local_prefix_cache_request_invalid");
    }
    let mut previous: Option<&str> = None;
    for target in &request.delete_targets {
        if !owned_slot_filename(&target.filename)
            || !sha256(&target.identity_sha256)
            || !sha256(&target.sha256)
            || target.size_bytes == 0
            || target.size_bytes > request.file_upper_bound_bytes
            || previous.is_some_and(|value| value >= target.filename.as_str())
        {
            return Err("local_prefix_cache_request_invalid");
        }
        previous = Some(&target.filename);
    }
    if request
        .slot_identity_before_sha256
        .as_deref()
        .is_some_and(|identity| {
            !request
                .delete_targets
                .iter()
                .any(|target| target.identity_sha256 == identity)
        })
    {
        return Err("local_prefix_cache_request_invalid");
    }

    let index_bytes =
        codevalanche_native_protocol::bulk::base64_decode(&request.index_document_base64)
            .map_err(|_| "local_prefix_cache_request_invalid")?;
    if index_bytes.is_empty()
        || index_bytes.len() > MAX_INDEX_BYTES
        || codevalanche_sha256::sha256_hex(&index_bytes) != request.index_after_sha256
    {
        return Err("local_prefix_cache_request_invalid");
    }
    let index: IndexDocument =
        serde_json::from_slice(&index_bytes).map_err(|_| "local_prefix_cache_request_invalid")?;
    if index.format != "codevalanche.prompt_cache_index.v1"
        || index.namespace != request.cache_namespace_sha256
        || index.entries.len() != request.entry_count_after as usize
        || index.entries.len() > request.max_entries as usize
        || index.entries.iter().any(|entry| {
            !sha256(&entry.affinity)
                || !owned_slot_filename(&entry.filename)
                || entry.size_bytes == 0
                || entry.size_bytes > request.file_upper_bound_bytes
                || !sha256(&entry.sha256)
                || entry.last_used_ms == 0
        })
        || index
            .entries
            .iter()
            .try_fold(0_u64, |total, entry| total.checked_add(entry.size_bytes))
            != Some(request.total_bytes_after)
        || !index.entries.iter().any(|entry| {
            entry.affinity == request.affinity_sha256
                && entry.filename == request.final_filename
                && entry.size_bytes == request.save_bytes
                && entry.sha256 == request.save_sha256
        })
    {
        return Err("local_prefix_cache_request_invalid");
    }

    let root = &request.cache_root;
    let mut handles = vec![
        ExpectedHandle {
            role: ExpectedHandleRole::RequestLease,
            path: request_lease_path(request)?,
            identity_sha256: None,
            directory: false,
        },
        ExpectedHandle {
            role: ExpectedHandleRole::CacheRoot,
            path: root.clone(),
            identity_sha256: Some(request.cache_root_identity_sha256.clone()),
            directory: true,
        },
        ExpectedHandle {
            role: ExpectedHandleRole::PendingSlot,
            path: root.join(&request.pending_filename),
            identity_sha256: None,
            directory: false,
        },
    ];
    handles.extend(request.delete_targets.iter().map(|target| ExpectedHandle {
        role: ExpectedHandleRole::DeleteTarget,
        path: root.join(&target.filename),
        identity_sha256: Some(target.identity_sha256.clone()),
        directory: false,
    }));
    if request.index_before_sha256.is_some() {
        handles.push(ExpectedHandle {
            role: ExpectedHandleRole::IndexBefore,
            path: root.join(&request.index_filename),
            identity_sha256: None,
            directory: false,
        });
    }
    Ok(handles)
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value.bytes().enumerate().all(|(index, byte)| {
            byte.is_ascii_alphanumeric()
                || (index > 0 && matches!(byte, b'.' | b'_' | b':' | b'-'))
        })
}

fn valid_request_lease_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()
            }
        })
}

fn sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn publication_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn owned_slot_filename(value: &str) -> bool {
    let mut parts = value.split('.');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some(affinity), Some(publication), Some("slot"), None)
            if sha256(affinity) && publication_id(publication)
    )
}

#[cfg(windows)]
pub fn execute(
    request: &WireLocalPrefixCacheCommit,
    handles: &mut [File],
) -> Result<HostResponse, EffectError> {
    use std::io::Write;
    use std::os::windows::fs::OpenOptionsExt;

    validate_dormant_request(request)
        .map_err(|reason| EffectError::permanent("local_prefix_cache_request_invalid", reason))?;
    let index_bytes = codevalanche_native_protocol::bulk::base64_decode(
        &request.index_document_base64,
    )
    .map_err(|error| EffectError::permanent("local_prefix_cache_request_invalid", error))?;
    let request_sha256 = codevalanche_sha256::sha256_hex(
        &serde_json::to_vec(&HostRequest::FsLocalPrefixCacheCommit(request.clone()))
            .map_err(|error| EffectError::permanent("local_prefix_cache_serialize_failed", error.to_string()))?,
    );
    let transaction_id = transaction_id(request, &request_sha256)?;
    let state_dir = state_dir(request)?;
    let limits = limits(request, index_bytes.len());
    let now_ms = now_ms()?;

    if let Some(verdict) = codevalanche_fs_journal::recovery::transaction_verdict(
        &state_dir,
        &transaction_id,
        &limits,
    )
    .map_err(journal_error)?
    {
        return match verdict {
            TransactionVerdict::Complete { applied, committed_at_ms, .. } => {
                replay_committed(
                    request,
                    &request_sha256,
                    &transaction_id,
                    &state_dir,
                    applied,
                    committed_at_ms,
                )
            }
            TransactionVerdict::NeedsRollback { .. }
            | TransactionVerdict::NeverStarted { .. } => {
                codevalanche_fs_journal::recovery::recover(
                    &request.cache_root,
                    &state_dir,
                    now_ms,
                    &limits,
                )
                .map_err(journal_error)?;
                Err(EffectError::permanent(
                    "local_prefix_cache_recovered_retry_required",
                    "the exact interrupted transaction was rolled back; retry with a fresh operation id and renewed identities",
                ))
            }
            TransactionVerdict::RolledBackAlready { .. } => Err(EffectError::permanent(
                "local_prefix_cache_retired",
                "the exact transaction was already rolled back",
            )),
            TransactionVerdict::Impossible { reason, .. } => Err(EffectError::permanent(
                "local_prefix_cache_recovery_failed",
                reason,
            )),
        };
    }

    let recovery = codevalanche_fs_journal::recovery::recover(
        &request.cache_root,
        &state_dir,
        now_ms,
        &limits,
    )
    .map_err(journal_error)?;
    if !recovery.failed.is_empty() {
        return Err(EffectError::permanent(
            "local_prefix_cache_recovery_failed",
            format!("prior recovery has {} failed transaction(s)", recovery.failed.len()),
        ));
    }

    let common_count = Path::new(&format!("{}.lock", request.cache_root.to_string_lossy()))
        .ancestors()
        .count()
        + 2;
    let root_index = common_count + 1;
    let pending_index = root_index + 1;
    let delete_start = pending_index + 1;
    let index_before_index = delete_start + request.delete_targets.len();
    if handles.len()
        != common_count
            + 3
            + request.delete_targets.len()
            + usize::from(request.index_before_sha256.is_some())
    {
        return Err(EffectError::permanent(
            "local_prefix_cache_handle_count_invalid",
            "borrowed handle set changed after admission",
        ));
    }

    let plan = TransactionPlan {
        id: transaction_id.clone(),
        root: request.cache_root.clone(),
        ops: transaction_ops(request, &index_bytes),
        summary: format!(
            "local-prefix-cache {} {}",
            request.operation_id, request_sha256
        ),
    };
    let mut transaction = Transaction::begin(
        TransactionContext {
            root: request.cache_root.clone(),
            state_dir: state_dir.clone(),
            limits,
            commit_observer: None,
        },
        plan,
        now_ms,
    )
    .map_err(journal_error)?;
    transaction.prepare(now_ms).map_err(journal_error)?;
    transaction.arm_custodied(now_ms).map_err(journal_error)?;

    let effect = (|| -> Result<
        (String, String, Vec<WirePrefixCacheDeletedTarget>, String),
        EffectError,
    > {
        flush_file(&handles[pending_index])?;
        transaction
            .apply_custodied(0, now_ms, |operation| {
                let FileOp::Move { to, .. } = operation else {
                    return Err(FsError::transaction_state("slot publication plan drifted"));
                };
                rename_handle(
                    &handles[pending_index],
                    &request.cache_root.join(to),
                    false,
                )
                .map_err(effect_as_fs)
            })
            .map_err(journal_error)?;
        flush_directory(&handles[root_index], &request.cache_root)?;
        let (slot_bytes, slot_sha256) = hash_handle(&mut handles[pending_index], request.save_bytes)?;
        if slot_bytes != request.save_bytes || slot_sha256 != request.save_sha256 {
            return Err(EffectError::permanent(
                "local_prefix_cache_slot_readback_mismatch",
                "published slot bytes changed during handle-retained readback",
            ));
        }
        let slot_identity = identity_sha256(&handles[pending_index], false)?;
        pause_test_boundary(&request.cache_root, "after-slot")?;

        let index_operation = 1;
        let mut index_pending: Option<File> = None;
        transaction
            .apply_custodied(index_operation, now_ms, |operation| {
                let FileOp::CustodiedReplace {
                    staging,
                    target,
                    replaced,
                    content,
                    ..
                } = operation
                else {
                    return Err(FsError::transaction_state("index publication plan drifted"));
                };
                let pending_path = request.cache_root.join(staging);
                let mut pending = codevalanche_fs_journal::atomic::open_with_options(&pending_path, |options| {
                    options.create_new(true).read(true).write(true)
                        .access_mode(windows::GENERIC_READ | windows::GENERIC_WRITE | windows::DELETE_ACCESS)
                        .share_mode(windows::FILE_SHARE_READ | windows::FILE_SHARE_WRITE)
                        .custom_flags(windows::FILE_FLAG_OPEN_REPARSE_POINT);
                })
                    .map_err(|error| effect_as_fs(EffectError::permanent(
                        "local_prefix_cache_index_stage_failed",
                        error.to_string(),
                    )))?;
                pending.write_all(content).map_err(|error| {
                    effect_as_fs(EffectError::permanent(
                        "local_prefix_cache_index_stage_failed",
                        error.to_string(),
                    ))
                })?;
                pending.sync_all().map_err(|error| {
                    effect_as_fs(EffectError::permanent(
                        "local_prefix_cache_index_sync_failed",
                        error.to_string(),
                    ))
                })?;
                flush_file(&pending).map_err(effect_as_fs)?;
                if request.index_before_sha256.is_some() {
                    rename_handle(
                        &handles[index_before_index],
                        &request.cache_root.join(replaced),
                        false,
                    )
                    .map_err(effect_as_fs)?;
                    pause_test_boundary(&request.cache_root, "mid-index")
                        .map_err(effect_as_fs)?;
                }
                rename_handle(&pending, &request.cache_root.join(target), false)
                    .map_err(effect_as_fs)?;
                if request.index_before_sha256.is_some() {
                    mark_delete(&handles[index_before_index]).map_err(effect_as_fs)?;
                }
                index_pending = Some(pending);
                Ok(())
            })
            .map_err(journal_error)?;
        flush_directory(&handles[root_index], &request.cache_root)?;
        let mut index_file = index_pending.ok_or_else(|| {
            EffectError::permanent(
                "local_prefix_cache_index_handle_missing",
                "index publication did not retain its staging handle",
            )
        })?;
        let (index_size, index_sha256) = hash_handle(&mut index_file, index_bytes.len() as u64)?;
        if index_size != index_bytes.len() as u64 || index_sha256 != request.index_after_sha256 {
            return Err(EffectError::permanent(
                "local_prefix_cache_index_readback_mismatch",
                "published index bytes changed during handle-retained readback",
            ));
        }
        let index_identity = identity_sha256(&index_file, false)?;
        pause_test_boundary(&request.cache_root, "after-index")?;

        let mut deleted = Vec::with_capacity(request.delete_targets.len());
        for (offset, target) in request.delete_targets.iter().enumerate() {
            let operation_index = 2 + offset;
            transaction
                .apply_custodied(operation_index, now_ms, |operation| {
                    let FileOp::DeleteFile { .. } = operation else {
                        return Err(FsError::transaction_state("delete plan drifted"));
                    };
                    mark_delete(&handles[delete_start + offset]).map_err(effect_as_fs)
                })
                .map_err(journal_error)?;
            deleted.push(WirePrefixCacheDeletedTarget {
                filename: target.filename.clone(),
                identity_sha256: target.identity_sha256.clone(),
            });
            pause_test_boundary(&request.cache_root, "after-delete")?;
        }
        flush_directory(&handles[root_index], &request.cache_root)?;
        let receipt = transaction.commit_custodied(now_ms).map_err(journal_error)?;
        pause_test_boundary(&request.cache_root, "after-journal-commit")?;
        let transaction_receipt_sha256 = transaction_receipt_sha256(
            &transaction_id,
            receipt.applied,
            receipt.finished_ms,
            &slot_identity,
            &index_identity,
            &deleted,
        )?;
        Ok((
            slot_identity,
            index_identity,
            deleted,
            transaction_receipt_sha256,
        ))
    })();

    let (slot_identity, index_identity, deleted_targets, transaction_receipt_sha256) = match effect {
        Ok(value) => value,
        Err(error) => {
            transaction.defer_custodied_recovery();
            return Err(error);
        }
    };
    let committed = build_committed(
        request,
        &request_sha256,
        slot_identity,
        index_identity,
        deleted_targets,
        transaction_receipt_sha256,
    );
    persist_receipt(&state_dir, &transaction_id, &committed)?;
    pause_test_boundary(&request.cache_root, "after-commit")?;
    Ok(HostResponse::LocalPrefixCacheCommitted(committed))
}

#[cfg(not(windows))]
pub fn execute(
    _request: &WireLocalPrefixCacheCommit,
    _handles: &mut [File],
) -> Result<HostResponse, EffectError> {
    Err(EffectError::permanent(
        "local_prefix_cache_unsupported",
        "local prefix-cache custody is Windows-only",
    ))
}

fn transaction_ops(request: &WireLocalPrefixCacheCommit, index_bytes: &[u8]) -> Vec<FileOp> {
    let mut ops = vec![
        FileOp::Move {
            from: PathBuf::from(&request.pending_filename),
            to: PathBuf::from(&request.final_filename),
            overwrite: false,
            precondition: Precondition::ContentHash { sha256: request.save_sha256.clone() },
        },
        FileOp::CustodiedReplace {
            staging: PathBuf::from(&request.index_pending_filename),
            target: PathBuf::from(&request.index_filename),
            replaced: PathBuf::from(format!(
                ".index.replaced.{}",
                request.publication_id
            )),
            content: index_bytes.to_vec(),
            precondition: request
                .index_before_sha256
                .as_ref()
                .map_or(Precondition::Absent, |sha256| Precondition::ContentHash {
                    sha256: sha256.clone(),
                }),
        },
    ];
    ops.extend(request.delete_targets.iter().map(delete_op));
    ops
}

fn delete_op(target: &WirePrefixCacheDeleteTarget) -> FileOp {
    FileOp::DeleteFile {
        path: PathBuf::from(&target.filename),
        precondition: Precondition::ContentHash { sha256: target.sha256.clone() },
    }
}

fn limits(request: &WireLocalPrefixCacheCommit, index_bytes: usize) -> FsLimits {
    FsLimits {
        max_file_bytes: request.file_upper_bound_bytes.max(index_bytes as u64),
        max_transaction_bytes: request
            .total_upper_bound_bytes
            .saturating_mul(2)
            .saturating_add(index_bytes as u64),
        max_transaction_ops: 2 + request.delete_targets.len(),
        max_blob_store_bytes: request.total_upper_bound_bytes.saturating_mul(4),
        ..FsLimits::DEFAULT
    }
}

fn state_dir(request: &WireLocalPrefixCacheCommit) -> Result<PathBuf, EffectError> {
    let parent = request.cache_root.parent().ok_or_else(|| {
        EffectError::permanent("local_prefix_cache_root_invalid", "cache root has no parent")
    })?;
    Ok(parent.join(format!(
        ".codevalanche-prefix-cache-journal.{}",
        &request.cache_namespace_sha256[..16]
    )))
}

fn transaction_id(
    request: &WireLocalPrefixCacheCommit,
    request_sha256: &str,
) -> Result<TransactionId, EffectError> {
    let digest = codevalanche_sha256::sha256_hex(
        format!("{}\0{}\0{request_sha256}", request.resource, request.operation_id).as_bytes(),
    );
    TransactionId::parse(&digest).ok_or_else(|| {
        EffectError::permanent("local_prefix_cache_transaction_id_invalid", "derived id invalid")
    })
}

fn now_ms() -> Result<i64, EffectError> {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| EffectError::permanent("local_prefix_cache_clock_invalid", error.to_string()))?
        .as_millis();
    i64::try_from(millis).map_err(|_| {
        EffectError::permanent("local_prefix_cache_clock_invalid", "clock overflow")
    })
}

fn journal_error(error: FsError) -> EffectError {
    EffectError::permanent("local_prefix_cache_journal_failed", error.to_string())
}

fn effect_as_fs(error: EffectError) -> FsError {
    FsError::new(FsErrorCode::Io, format!("{}: {}", error.code, error.detail))
}

#[cfg(windows)]
fn replay_committed(
    request: &WireLocalPrefixCacheCommit,
    request_sha256: &str,
    transaction_id: &TransactionId,
    state_dir: &Path,
    applied: usize,
    committed_at_ms: i64,
) -> Result<HostResponse, EffectError> {
    let receipt_path = receipt_path(state_dir, transaction_id);
    let persisted = match std::fs::symlink_metadata(&receipt_path) {
        Ok(metadata) => {
            if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 64 * 1024 {
                return Err(EffectError::permanent(
                    "local_prefix_cache_receipt_invalid",
                    "durable receipt is not one bounded regular file",
                ));
            }
            let bytes = std::fs::read(&receipt_path).map_err(|error| {
                EffectError::permanent("local_prefix_cache_receipt_read_failed", error.to_string())
            })?;
            let response: HostResponse = serde_json::from_slice(&bytes).map_err(|error| {
                EffectError::permanent("local_prefix_cache_receipt_invalid", error.to_string())
            })?;
            let HostResponse::LocalPrefixCacheCommitted(committed) = response else {
                return Err(EffectError::permanent(
                    "local_prefix_cache_receipt_invalid",
                    "durable receipt has the wrong response family",
                ));
            };
            Some(committed)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            return Err(EffectError::permanent(
                "local_prefix_cache_receipt_read_failed",
                error.to_string(),
            ))
        }
    };

    let mut slot = open_readback(&request.cache_root.join(&request.final_filename))?;
    let (slot_bytes, slot_sha256) = hash_handle(&mut slot, request.save_bytes)?;
    let slot_identity = identity_sha256(&slot, false)?;
    if slot_bytes != request.save_bytes || slot_sha256 != request.save_sha256 {
        return Err(EffectError::permanent(
            "local_prefix_cache_committed_readback_mismatch",
            "committed slot no longer matches its journal",
        ));
    }
    let index_bytes = codevalanche_native_protocol::bulk::base64_decode(
        &request.index_document_base64,
    )
    .map_err(|error| EffectError::permanent("local_prefix_cache_request_invalid", error))?;
    let mut index = open_readback(&request.cache_root.join(&request.index_filename))?;
    let (_, index_sha256) = hash_handle(&mut index, index_bytes.len() as u64)?;
    let index_identity = identity_sha256(&index, false)?;
    if index_sha256 != request.index_after_sha256 {
        return Err(EffectError::permanent(
            "local_prefix_cache_committed_readback_mismatch",
            "committed index no longer matches its journal",
        ));
    }
    for target in &request.delete_targets {
        require_absent_for_replay(&request.cache_root.join(&target.filename))?;
    }
    let deleted_targets = request
        .delete_targets
        .iter()
        .map(|target| WirePrefixCacheDeletedTarget {
            filename: target.filename.clone(),
            identity_sha256: target.identity_sha256.clone(),
        })
        .collect::<Vec<_>>();
    let expected_digest = transaction_receipt_sha256(
        transaction_id,
        applied,
        committed_at_ms,
        &slot_identity,
        &index_identity,
        &deleted_targets,
    )?;
    let rebuilt = build_committed(
        request,
        request_sha256,
        slot_identity,
        index_identity,
        deleted_targets,
        expected_digest,
    );
    let committed = match persisted {
        Some(committed) => {
            if committed != rebuilt {
                return Err(EffectError::permanent(
                    "local_prefix_cache_receipt_correlation_mismatch",
                    "durable receipt does not correlate with journal and readback",
                ));
            }
            committed
        }
        None => {
            persist_receipt(state_dir, transaction_id, &rebuilt)?;
            rebuilt
        }
    };
    Ok(HostResponse::LocalPrefixCacheCommitted(committed))
}

fn build_committed(
    request: &WireLocalPrefixCacheCommit,
    request_sha256: &str,
    slot_identity: String,
    index_identity: String,
    deleted_targets: Vec<WirePrefixCacheDeletedTarget>,
    transaction_receipt_sha256: String,
) -> WireLocalPrefixCacheCommitted {
    WireLocalPrefixCacheCommitted {
        resource: request.resource.clone(),
        operation_id: request.operation_id.clone(),
        request_sha256: request_sha256.to_owned(),
        request_lease_id: request.request_lease_id.clone(),
        request_lease_digest: request.request_lease_digest.clone(),
        cache_root_identity_sha256: request.cache_root_identity_sha256.clone(),
        cache_namespace_sha256: request.cache_namespace_sha256.clone(),
        slot_id: request.slot_id,
        slot_identity_before_sha256: request.slot_identity_before_sha256.clone(),
        slot_identity_after_sha256: slot_identity,
        save: WirePrefixCacheSaveReceipt {
            filename: request.final_filename.clone(),
            bytes: request.save_bytes,
            sha256: request.save_sha256.clone(),
        },
        index: WirePrefixCacheIndexReceipt {
            filename: request.index_filename.clone(),
            before_sha256: request.index_before_sha256.clone(),
            after_sha256: request.index_after_sha256.clone(),
            entry_count_after: request.entry_count_after,
            total_bytes_after: request.total_bytes_after,
            identity_after_sha256: index_identity,
        },
        deleted_targets,
        transaction_receipt_sha256,
        handles_retained_through_commit: true,
        durable: true,
        committed: true,
    }
}

fn transaction_receipt_sha256(
    transaction_id: &TransactionId,
    applied: usize,
    committed_at_ms: i64,
    slot_identity: &str,
    index_identity: &str,
    deleted_targets: &[WirePrefixCacheDeletedTarget],
) -> Result<String, EffectError> {
    serde_json::to_vec(&(
        transaction_id,
        applied,
        committed_at_ms,
        slot_identity,
        index_identity,
        deleted_targets,
    ))
    .map(|bytes| codevalanche_sha256::sha256_hex(&bytes))
    .map_err(|error| {
        EffectError::permanent("local_prefix_cache_receipt_serialize_failed", error.to_string())
    })
}

#[cfg(windows)]
fn open_readback(path: &Path) -> Result<File, EffectError> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(
            windows::FILE_SHARE_READ | windows::FILE_SHARE_WRITE | windows::FILE_SHARE_DELETE,
        )
        .custom_flags(windows::FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| {
            EffectError::permanent("local_prefix_cache_committed_readback_failed", error.to_string())
        })
}

fn require_absent_for_replay(path: &Path) -> Result<(), EffectError> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Ok(_) => Err(EffectError::permanent(
            "local_prefix_cache_committed_readback_mismatch",
            format!("deleted target reappeared: {}", path.display()),
        )),
        Err(error) => Err(EffectError::permanent(
            "local_prefix_cache_committed_readback_failed",
            error.to_string(),
        )),
    }
}

fn persist_receipt(
    state_dir: &Path,
    transaction_id: &TransactionId,
    committed: &WireLocalPrefixCacheCommitted,
) -> Result<(), EffectError> {
    let bytes = serde_json::to_vec(&HostResponse::LocalPrefixCacheCommitted(committed.clone())).map_err(|error| {
        EffectError::permanent("local_prefix_cache_receipt_serialize_failed", error.to_string())
    })?;
    let path = receipt_path(state_dir, transaction_id);
    let receipt_limits = FsLimits {
        max_file_bytes: 64 * 1024,
        max_transaction_bytes: 64 * 1024,
        ..FsLimits::DEFAULT
    };
    codevalanche_fs_journal::atomic::write_atomic(
        &path,
        &bytes,
        &codevalanche_fs_journal::atomic::AtomicWriteOptions {
            create_parents: true,
            ..codevalanche_fs_journal::atomic::AtomicWriteOptions::durable()
        },
        &receipt_limits,
    )
    .map_err(journal_error)?;
    Ok(())
}

fn receipt_path(state_dir: &Path, transaction_id: &TransactionId) -> PathBuf {
    state_dir.join(format!("{}.receipt.json", transaction_id.as_str()))
}

#[cfg(windows)]
fn pause_test_boundary(root: &Path, phase: &str) -> Result<(), EffectError> {
    if std::env::var("NODE_ENV").as_deref() != Ok("test")
        || std::env::var("CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_PHASE").as_deref() != Ok(phase)
    {
        return Ok(());
    }
    let expected = std::env::var_os("CODEVALANCHE_SHARE_LEASE_TEST_PAUSE_ROOT")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| EffectError::permanent("local_prefix_cache_test_pause_invalid", "pause root invalid"))?;
    let physical_expected = std::fs::canonicalize(&expected).map_err(|error| {
        EffectError::permanent("local_prefix_cache_test_pause_invalid", error.to_string())
    })?;
    let physical_root = std::fs::canonicalize(root).map_err(|error| {
        EffectError::permanent("local_prefix_cache_test_pause_invalid", error.to_string())
    })?;
    if physical_expected != physical_root {
        return Err(EffectError::permanent(
            "local_prefix_cache_test_pause_invalid",
            "pause root does not match cache root",
        ));
    }
    let pending = root.join(format!("native-prefix-{phase}.json"));
    let continue_path = root.join(format!("native-prefix-continue-{phase}"));
    codevalanche_fs_journal::atomic::write_scratch_file(
        &pending,
        format!("{{\"pid\":{},\"phase\":{phase:?}}}\n", std::process::id()).as_bytes(),
    )
    .map_err(|error| EffectError::permanent("local_prefix_cache_test_pause_failed", error.to_string()))?;
    let started = std::time::Instant::now();
    while !continue_path.exists() {
        if started.elapsed() > std::time::Duration::from_secs(30) {
            return Err(EffectError::permanent(
                "local_prefix_cache_test_pause_timeout",
                format!("test did not continue {phase}"),
            ));
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    Ok(())
}

#[cfg(windows)]
fn flush_file(file: &File) -> Result<(), EffectError> {
    if unsafe { windows::FlushFileBuffers(file_handle(file)) } == 0 {
        return Err(EffectError::permanent(
            "local_prefix_cache_flush_failed",
            std::io::Error::last_os_error().to_string(),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn flush_directory(directory: &File, path: &Path) -> Result<(), EffectError> {
    use std::os::windows::fs::OpenOptionsExt;

    if unsafe { windows::FlushFileBuffers(file_handle(directory)) } != 0 {
        return Ok(());
    }
    let writable = std::fs::OpenOptions::new()
        .access_mode(windows::GENERIC_READ | windows::GENERIC_WRITE)
        .share_mode(windows::FILE_SHARE_READ | windows::FILE_SHARE_WRITE)
        .custom_flags(
            windows::FILE_FLAG_BACKUP_SEMANTICS | windows::FILE_FLAG_OPEN_REPARSE_POINT,
        )
        .open(path)
        .map_err(|error| {
            EffectError::permanent("local_prefix_cache_directory_flush_failed", error.to_string())
        })?;
    flush_file(&writable)
}

#[cfg(windows)]
fn hash_handle(file: &mut File, expected_bytes: u64) -> Result<(u64, String), EffectError> {
    use std::io::{Read, Seek, SeekFrom};

    let size = file
        .metadata()
        .map_err(|error| EffectError::permanent("local_prefix_cache_readback_failed", error.to_string()))?
        .len();
    if size != expected_bytes {
        return Err(EffectError::permanent(
            "local_prefix_cache_readback_mismatch",
            format!("expected {expected_bytes} bytes, found {size}"),
        ));
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| EffectError::permanent("local_prefix_cache_readback_failed", error.to_string()))?;
    let mut hasher = codevalanche_sha256::Sha256::new();
    let mut remaining = size;
    let mut buffer = [0_u8; 64 * 1024];
    while remaining > 0 {
        let limit = usize::try_from(remaining.min(buffer.len() as u64)).unwrap();
        let read = file
            .read(&mut buffer[..limit])
            .map_err(|error| EffectError::permanent("local_prefix_cache_readback_failed", error.to_string()))?;
        if read == 0 {
            return Err(EffectError::permanent(
                "local_prefix_cache_readback_mismatch",
                "file ended before its metadata length",
            ));
        }
        hasher.update(&buffer[..read]);
        remaining -= read as u64;
    }
    Ok((size, codevalanche_sha256::to_hex(&hasher.finalize())))
}

#[cfg(windows)]
fn read_bounded_handle(file: &mut File, max_bytes: u64) -> Result<Vec<u8>, EffectError> {
    use std::io::{Read, Seek, SeekFrom};

    let size = file
        .metadata()
        .map_err(|error| EffectError::permanent("local_prefix_cache_receipt_read_failed", error.to_string()))?
        .len();
    if size == 0 || size > max_bytes {
        return Err(EffectError::permanent(
            "local_prefix_cache_receipt_invalid",
            format!("receipt size {size} exceeds bound {max_bytes}"),
        ));
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| EffectError::permanent("local_prefix_cache_receipt_read_failed", error.to_string()))?;
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| EffectError::permanent("local_prefix_cache_receipt_read_failed", error.to_string()))?;
    if bytes.len() as u64 != size {
        return Err(EffectError::permanent(
            "local_prefix_cache_receipt_invalid",
            "receipt changed during readback",
        ));
    }
    Ok(bytes)
}

#[cfg(windows)]
fn identity_sha256(file: &File, directory: bool) -> Result<String, EffectError> {
    let mut information = windows::FileInformation::default();
    if unsafe { windows::GetFileInformationByHandle(file_handle(file), &mut information) } == 0 {
        return Err(EffectError::permanent(
            "local_prefix_cache_identity_failed",
            std::io::Error::last_os_error().to_string(),
        ));
    }
    if information.attributes & windows::FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (information.attributes & windows::FILE_ATTRIBUTE_DIRECTORY != 0) != directory
        || (!directory && information.links != 1)
    {
        return Err(EffectError::permanent(
            "local_prefix_cache_identity_mismatch",
            "handle kind, reparse state, or link count changed",
        ));
    }
    let identity = format!(
        "{:08x}:{:08x}{:08x}",
        information.volume, information.file_index_high, information.file_index_low
    );
    Ok(codevalanche_sha256::sha256_hex(identity.as_bytes()))
}

#[cfg(all(windows, target_pointer_width = "64"))]
fn rename_handle(
    file: &File,
    target: &Path,
    replace: bool,
) -> Result<(), EffectError> {
    use std::os::windows::ffi::OsStrExt;

    if !target.is_absolute() {
        return Err(EffectError::permanent(
            "local_prefix_cache_rename_invalid",
            "handle rename target is not absolute",
        ));
    }
    let name = target.as_os_str().encode_wide().collect::<Vec<_>>();
    let name_bytes = name.len().checked_mul(2).ok_or_else(|| {
        EffectError::permanent("local_prefix_cache_rename_invalid", "filename length overflow")
    })?;
    let total = 20_usize.checked_add(name_bytes.saturating_add(2)).ok_or_else(|| {
        EffectError::permanent("local_prefix_cache_rename_invalid", "rename buffer overflow")
    })?;
    let mut storage = vec![0_usize; total.div_ceil(std::mem::size_of::<usize>())];
    let bytes = storage.as_mut_ptr().cast::<u8>();
    unsafe {
        std::ptr::write_unaligned(bytes.cast::<u32>(), u32::from(replace));
        std::ptr::write_unaligned(bytes.add(8).cast::<windows::Handle>(), std::ptr::null_mut());
        std::ptr::write_unaligned(bytes.add(16).cast::<u32>(), name_bytes as u32);
        std::ptr::copy_nonoverlapping(name.as_ptr().cast::<u8>(), bytes.add(20), name_bytes);
    }
    if unsafe {
        windows::SetFileInformationByHandle(
            file_handle(file),
            windows::FILE_RENAME_INFO_CLASS,
            bytes.cast(),
            total as u32,
        )
    } == 0
    {
        return Err(EffectError::permanent(
            "local_prefix_cache_rename_failed",
            std::io::Error::last_os_error().to_string(),
        ));
    }
    Ok(())
}

#[cfg(all(windows, not(target_pointer_width = "64")))]
fn rename_handle(
    _file: &File,
    _target: &Path,
    _replace: bool,
) -> Result<(), EffectError> {
    Err(EffectError::permanent(
        "local_prefix_cache_unsupported",
        "handle rename requires a 64-bit Windows target",
    ))
}

#[cfg(windows)]
fn mark_delete(file: &File) -> Result<(), EffectError> {
    let mut flags = windows::FILE_DISPOSITION_DELETE
        | windows::FILE_DISPOSITION_POSIX_SEMANTICS
        | windows::FILE_DISPOSITION_IGNORE_READONLY;
    if unsafe {
        windows::SetFileInformationByHandle(
            file_handle(file),
            windows::FILE_DISPOSITION_INFO_EX_CLASS,
            (&mut flags as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
    } == 0
    {
        return Err(EffectError::permanent(
            "local_prefix_cache_delete_failed",
            std::io::Error::last_os_error().to_string(),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn file_handle(file: &File) -> windows::Handle {
    use std::os::windows::io::{AsRawHandle, RawHandle};
    file.as_raw_handle() as RawHandle as windows::Handle
}

#[cfg(windows)]
mod windows {
    pub type Handle = *mut core::ffi::c_void;

    pub const DELETE_ACCESS: u32 = 0x0001_0000;
    pub const GENERIC_READ: u32 = 0x8000_0000;
    pub const GENERIC_WRITE: u32 = 0x4000_0000;
    pub const FILE_SHARE_READ: u32 = 0x1;
    pub const FILE_SHARE_WRITE: u32 = 0x2;
    pub const FILE_SHARE_DELETE: u32 = 0x4;
    pub const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    pub const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    pub const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
    pub const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    pub const FILE_RENAME_INFO_CLASS: u32 = 3;
    pub const FILE_DISPOSITION_INFO_EX_CLASS: u32 = 21;
    pub const FILE_DISPOSITION_DELETE: u32 = 0x1;
    pub const FILE_DISPOSITION_POSIX_SEMANTICS: u32 = 0x2;
    pub const FILE_DISPOSITION_IGNORE_READONLY: u32 = 0x10;

    #[repr(C)]
    #[derive(Default)]
    pub struct FileTime {
        low: u32,
        high: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct FileInformation {
        pub attributes: u32,
        created: FileTime,
        accessed: FileTime,
        written: FileTime,
        pub volume: u32,
        size_high: u32,
        size_low: u32,
        pub links: u32,
        pub file_index_high: u32,
        pub file_index_low: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn SetFileInformationByHandle(
            file: Handle,
            class: u32,
            information: *mut core::ffi::c_void,
            size: u32,
        ) -> i32;
        pub fn FlushFileBuffers(file: Handle) -> i32;
        pub fn GetFileInformationByHandle(
            file: Handle,
            information: *mut FileInformation,
        ) -> i32;
    }
}

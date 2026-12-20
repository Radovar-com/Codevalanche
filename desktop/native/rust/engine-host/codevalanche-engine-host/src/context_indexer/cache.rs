//! On-demand persistence of the regenerable workspace index.
use super::{
    indexed_file_document, io_error, is_reparse_point, normalize_path, read_snapshot_state,
    ContextIndexError, ContextIndexSnapshot, INDEX_SCHEMA_VERSION,
};
use codevalanche_fs_journal::atomic;
use serde_json::json;
use std::fs;
use std::path::Path;
use codevalanche_platform_core::index::{idle_generation, open_snapshot};
// Per account/workspace: two generations and at most one in-flight write.
// An oversized result is still returned to the caller, just not cached.
const SNAPSHOT_BYTES: u64 = 128 * 1024 * 1024;

pub(super) fn persist_snapshot(
    state_dir: &Path,
    snapshot: &ContextIndexSnapshot,
) -> Result<(), ContextIndexError> {
    persist_bounded(state_dir, snapshot, SNAPSHOT_BYTES)
}

pub(super) fn persist_bounded(
    state_dir: &Path,
    snapshot: &ContextIndexSnapshot,
    budget: u64,
) -> Result<(), ContextIndexError> {
    let current = state_dir.join("index-v1.json");
    let previous = state_dir.join("index-v1.previous.json");
    let lock = state_dir.join("index-v1.writer.lock");
    assert_regular_or_absent(&lock)?;
    let writer = atomic::open_lock_file(&lock).map_err(io_error)?;
    // A competing engine already warming this cache needs no duplicate.
    match writer.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Ok(()),
        Err(std::fs::TryLockError::Error(error)) => return Err(io_error(error)),
    }
    assert_regular_or_absent(&current)?;
    assert_regular_or_absent(&previous)?;
    if !idle_generation(&current).map_err(io_error)? || (!snapshot.recovered && !idle_generation(&previous).map_err(io_error)?) {
        return Ok(());
    }
    let Some(bytes) = encode_snapshot(snapshot, budget)? else {
        return Ok(());
    };
    let limits = codevalanche_fs_journal::FsLimits {
        max_file_bytes: budget,
        ..codevalanche_fs_journal::FsLimits::DEFAULT
    };
    let failed = |e| io_error(std::io::Error::other(e));
    let mut stage = atomic::AtomicWrite::begin_under(
        state_dir,
        &current,
        &atomic::AtomicWriteOptions::durable(),
        &limits,
    )
    .map_err(failed)?;
    stage.write_all(&bytes).map_err(failed)?;
    stage.prepare().map_err(failed)?;
    // Keep the last readable generation until a replacement is ready. The
    // retained stage cleans itself up on every error, including a locked file.
    let rotate = !snapshot.recovered && current.try_exists().map_err(io_error)?;
    if rotate {
        atomic::move_entry(&current, &previous).map_err(io_error)?;
    }
    if let Err(error) = stage.commit_writable() {
        if rotate && matches!(current.try_exists(), Ok(false)) {
            let _ = atomic::move_entry(&previous, &current);
        }
        return Err(failed(error));
    }
    Ok(())
}

pub(super) fn load_prior_snapshot(
    state_dir: &Path,
    account_id: &str,
    workspace_id: &str,
    workspace_root: &Path,
) -> (Option<ContextIndexSnapshot>, bool) {
    for (index, name) in ["index-v1.json", "index-v1.previous.json"]
        .iter()
        .enumerate()
    {
        let path = state_dir.join(name);
        if let Some(snapshot) = read_cached_index(&path) {
            if snapshot.account_id == account_id
                && snapshot.workspace_id == workspace_id
                && snapshot.workspace_root == normalize_path(workspace_root)
            {
                return (Some(snapshot), index == 1);
            }
        }
    }
    (None, false)
}

// Read and validate a snapshot through a single handle. In particular a
// metadata check followed by fs::read would let a growing file evade the cap.
fn read_cached_index(path: &Path) -> Option<ContextIndexSnapshot> {
    use std::io::Read;
    let file = open_snapshot(path)?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || is_reparse_point(&metadata) || metadata.len() > SNAPSHOT_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(SNAPSHOT_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != metadata.len() {
        return None;
    }
    read_snapshot_state(serde_json::from_slice(&bytes).ok()?)
}

/// Keep at most one file's JSON tree alongside the encoded result. A very
/// large workspace can answer the request without ever opening a stage.
fn encode_snapshot(
    snapshot: &ContextIndexSnapshot,
    budget: u64,
) -> Result<Option<Vec<u8>>, ContextIndexError> {
    let failed = |e: serde_json::Error| {
        ContextIndexError::new("context_index_state_encode_failed", e.to_string())
    };
    let mut bytes = serde_json::to_vec(&json!({
        "schemaVersion": INDEX_SCHEMA_VERSION,
        "accountId": snapshot.account_id,
        "workspaceId": snapshot.workspace_id,
        "workspaceRoot": snapshot.workspace_root,
        "requestId": snapshot.request_id,
        "embeddingModel": snapshot.embedding_model,
        "rootHash": snapshot.root_hash,
    }))
    .map_err(failed)?;
    // Append the array to the compact object emitted by serde_json. Every
    // string, number and array element is still escaped by the serializer.
    bytes.pop();
    bytes.extend_from_slice(b",\"files\":[");
    let mut record = Vec::new();
    for (i, file) in snapshot.files.iter().enumerate() {
        if i != 0 {
            bytes.push(b',');
        }
        let remaining = budget.saturating_sub(bytes.len() as u64 + 2);
        if file.content.len() as u64 > remaining {
            return Ok(None);
        }
        record.clear();
        serde_json::to_writer(&mut record, &indexed_file_document(file)).map_err(failed)?;
        if record.len() as u64 > remaining {
            return Ok(None);
        }
        bytes.extend_from_slice(&record);
    }
    bytes.extend_from_slice(b"]}");
    Ok((bytes.len() as u64 <= budget).then_some(bytes))
}

fn assert_regular_or_absent(path: &Path) -> Result<(), ContextIndexError> {
    match fs::symlink_metadata(path) {
        Ok(metadata)
            if metadata.is_file()
                && !metadata.file_type().is_symlink()
                && !is_reparse_point(&metadata) =>
        {
            Ok(())
        }
        Ok(_) => Err(ContextIndexError::new(
            "context_index_state_escape_refused",
            normalize_path(path),
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error(error)),
    }
}

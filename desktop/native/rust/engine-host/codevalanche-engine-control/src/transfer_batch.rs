use std::fs;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use super::{
    free_space_bytes, publish, space, stage_part, staging_partial_path, CatalogEntry, DownloadSource,
    PublishFailure, TransferOutcome, TransferRequest,
};

/// Bug 11: every part of the artifact (the first, then a split set's further
/// parts) is staged, resumed and verified on its own, exactly as a single
/// file is; only when all are verified are they published together, so a
/// reader sees no part or every part.
pub(super) fn run_transfer_core(
    request: &TransferRequest<'_>,
    mut on_progress: impl FnMut(u64, u64),
    source: Option<Arc<dyn DownloadSource>>,
) -> TransferOutcome {
    let entry = request.entry;
    let parts: Vec<CatalogEntry> = std::iter::once(entry.clone())
        .chain(entry.extra_parts.iter().map(|part| CatalogEntry {
            file: part.file.clone(),
            size_bytes: part.size_bytes,
            sha256: part.sha256.clone(),
            download_url: part.download_url.clone(),
            extra_parts: Vec::new(),
            ..entry.clone()
        }))
        .collect();
    let total: u64 = parts
        .iter()
        .map(|part| part.size_bytes)
        .fold(0u64, u64::saturating_add);
    let estimates: Vec<u64> = parts
        .iter()
        .map(|part| {
            let partial = staging_partial_path(request.model_store_root, part);
            let existing = fs::metadata(&partial)
                .map(|meta| meta.len())
                .ok()
                .filter(|len| *len <= part.size_bytes)
                .unwrap_or(0);
            part.size_bytes.saturating_sub(existing)
        })
        .collect();
    let mut total_outstanding = estimates.iter().copied().fold(0u64, u64::saturating_add);
    let mut reservation = space::Reservation::default();
    if total_outstanding > 0 {
        if let Some(free) = free_space_bytes(request.model_store_root) {
            if free < total_outstanding {
                return TransferOutcome::disk_full(Some(total_outstanding), Some(free), "");
            }
        }
    }
    let split = parts.len() > 1;
    let mut staged = Vec::with_capacity(parts.len());
    let mut before = 0u64;
    for (part, estimate) in parts.iter().zip(estimates) {
        total_outstanding = total_outstanding.saturating_sub(estimate);
        let part_request = TransferRequest {
            entry: part,
            model_store_root: request.model_store_root,
            control: Arc::clone(&request.control),
            receipt_extras: None,
        };
        let offset = before;
        let outcome = stage_part(
            &part_request,
            |done, size| if split { on_progress(offset + done, total) } else { on_progress(done, size) },
            source.clone(),
            &mut reservation,
            total_outstanding,
        );
        match outcome {
            Ok(verified) => staged.push((staging_partial_path(request.model_store_root, part), part, verified)),
            Err(outcome) => return outcome,
        }
        before += part.size_bytes;
    }
    if request.control.cancel.load(Ordering::Acquire) {
        for (partial, _, _) in &staged {
            let _ = fs::remove_file(partial);
        }
        let _ = fs::remove_dir(
            request
                .model_store_root
                .join(crate::registry::STAGING_DIR)
                .join(&entry.id),
        );
        return TransferOutcome::Canceled;
    }
    if request.control.pause.load(Ordering::Acquire) {
        return TransferOutcome::Paused;
    }
    let verified = staged[0].2.clone();
    match publish(request, &staged) {
        Ok(()) => TransferOutcome::Published { sha256: verified },
        Err(PublishFailure { canceled: true, .. }) => {
            for (partial, _, _) in &staged {
                let _ = fs::remove_file(partial);
            }
            let _ = fs::remove_dir(
                request
                    .model_store_root
                    .join(crate::registry::STAGING_DIR)
                    .join(&entry.id),
            );
            TransferOutcome::Canceled
        }
        Err(PublishFailure { detail, disk_full_error: true, .. }) => TransferOutcome::disk_full(
            Some(total),
            free_space_bytes(request.model_store_root),
            &detail,
        ),
        Err(PublishFailure { detail, .. }) => TransferOutcome::refused("publish_failed", detail),
    }
}

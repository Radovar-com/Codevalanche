//! The pull engine (WO-RUST-LOCAL-ENGINE-R1, slice R1-C2).
//!
//! Staging conventions are the DOWNLOADER LANE'S, kept byte-compatible so the
//! TypeScript store's foreign-partial reconciliation continues to recognize
//! everything this module leaves behind:
//!
//!   - in-progress bytes live at `<staging>/<sha256>.part`, never at a final path;
//!   - a resume RE-HASHES the existing prefix from disk (no stored hasher
//!     state, no "these bytes were fine last time");
//!   - verification re-reads the COMPLETE staged file from disk before any
//!     publication — it certifies what a reader will find;
//!   - a digest mismatch QUARANTINES the staged bytes (`<sha256>.rejected-<n>`)
//!     so the next press starts clean and the evidence survives;
//!   - publication is `fs::rename` of the verified file into the final model
//!     directory plus the durable receipt write — a reader sees nothing or the
//!     complete artifact.
//!
//! There is NO digest-free download: an entry whose catalog projection carries
//! an empty sha256 is refused before a socket opens (`digest_missing`), the
//! same typed fatal the downloader satellite emits.
//!
//! TLS: production URLs are https, and this binary terminates TLS through the
//! OPERATING SYSTEM's stack (ureq + native-tls = SChannel on Windows) — the
//! same trust-base argument as the BCryptGenRandom token: the OS's crypto is
//! already inside every process's trust base, so integrity costs no
//! third-party crypto code. This is the TLS decision the downloader lane
//! recorded as the prerequisite for a default flip, taken here explicitly.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use codevalanche_fs_journal::atomic;
use codevalanche_sha256::{to_hex, Sha256};

use crate::catalog::CatalogEntry;

const IO_CHUNK_BYTES: usize = 64 * 1024;

/// Shared pause/cancel switchboard for one in-flight transfer. The HTTP
/// control endpoints flip these; the transfer loop observes them between
/// chunks, so a pause lands within one chunk's worth of bytes.
pub struct TransferControl {
    pub pause: AtomicBool,
    pub cancel: AtomicBool,
}

impl TransferControl {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { pause: AtomicBool::new(false), cancel: AtomicBool::new(false) })
    }
}

/// Measured bytes behind a `disk_full` refusal (F-05). Both fields are
/// OPTIONAL because both are measurements: `needed` is known only once the
/// artifact size and the prefix already on disk are known, and `free` only
/// when the OS answers for the staging volume. A field nobody measured is
/// ABSENT, never a zero somebody could mistake for a reading.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DiskShortfall {
    pub needed_bytes: Option<u64>,
    pub free_bytes: Option<u64>,
}

pub enum TransferOutcome {
    /// Verified and published; receipt written. Carries the verified digest.
    Published { sha256: String },
    /// User-initiated pause; the partial stays for resume.
    Paused,
    /// User-initiated cancel; the partial was removed.
    Canceled,
    /// Typed refusal; nothing observable changed beyond a possible quarantine.
    /// `disk` is populated for the `disk_full` class only: a STABLE code plus
    /// measured bytes, so no reader has to pattern-match a localized OS
    /// sentence ("There is not enough space on the disk. (os error 112)") to
    /// know the user needs space rather than a retry.
    Refused { code: &'static str, detail: String, disk: Option<DiskShortfall> },
}

impl TransferOutcome {
    fn refused(code: &'static str, detail: String) -> Self {
        TransferOutcome::Refused { code, detail, disk: None }
    }

    /// The one place a disk-full refusal is spelled. The message deliberately
    /// carries BOTH the human words and the machine numbers, and keeps the OS
    /// text: the typed `code` is what new readers should switch on, while the
    /// shipped humanizer already matches `disk space` and `needed=`.
    fn disk_full(needed_bytes: Option<u64>, free_bytes: Option<u64>, os_detail: &str) -> Self {
        let mut detail = String::from("not enough disk space to finish this download");
        if let Some(needed) = needed_bytes {
            detail.push_str(&format!("; needed={needed}"));
        }
        if let Some(free) = free_bytes {
            detail.push_str(&format!(" free={free}"));
        }
        if !os_detail.is_empty() {
            detail.push_str(&format!(" ({os_detail})"));
        }
        TransferOutcome::Refused {
            code: "disk_full",
            detail,
            disk: Some(DiskShortfall { needed_bytes, free_bytes }),
        }
    }
}

pub struct TransferRequest<'a> {
    pub entry: &'a CatalogEntry,
    pub model_store_root: &'a Path,
    pub control: Arc<TransferControl>,
    /// Discovery pulls (LM Studio parity) carry provenance the baked catalog
    /// cannot know — source URL, upstream revision, license, display name.
    /// Merged ADDITIVELY into the published receipt; `None` keeps the catalog
    /// receipt byte-shape untouched. When set, the published artifact's GGUF
    /// header is also parsed (bounded, the registry's parser) so the receipt
    /// records architecture/context/layers as OBSERVED from the bytes, not as
    /// claimed by the requester.
    pub receipt_extras: Option<serde_json::Value>,
}

pub fn staging_partial_path(model_store_root: &Path, entry: &CatalogEntry) -> PathBuf {
    model_store_root
        .join(crate::registry::STAGING_DIR)
        .join(&entry.id)
        .join(format!("{}.part", entry.sha256))
}

pub fn final_model_dir(model_store_root: &Path, entry: &CatalogEntry) -> PathBuf {
    model_store_root.join(&entry.id)
}

pub fn run_transfer(
    request: &TransferRequest<'_>,
    on_progress: impl FnMut(u64, u64),
) -> TransferOutcome {
    run_transfer_core(request, on_progress, None)
}

/// Existing transfer integrity and publication, fed by an admitted in-process source.
pub trait DownloadSource: Send + Sync {
    fn open(&self, url: &str, start: u64, total: u64) -> Result<DownloadResponse, String>;
}
pub struct DownloadResponse {
    pub status: u16,
    pub content_range: Option<String>,
    pub reader: Box<dyn Read + Send>,
}
pub fn run_transfer_with_source(
    request: &TransferRequest<'_>,
    on_progress: impl FnMut(u64, u64),
    source: Arc<dyn DownloadSource>,
) -> TransferOutcome {
    run_transfer_core(request, on_progress, Some(source))
}
/// 10 Dec 2026: one further file — the vision adapter (`mmproj-*.gguf`) — added
/// to an INSTALLED model, so a model downloaded before adapters were fetched
/// can see images without downloading its weights again. The file is staged
/// and verified like any part, moved beside the weights, then named in the
/// receipt's `splitParts`. An adapter already beside the weights (a crash
/// between the move and the receipt write) is re-hashed and adopted, or
/// removed when it is not the pinned bytes, so the two-entry rule holds again.
pub fn add_installed_part(
    model_store_root: &Path,
    entry: &CatalogEntry,
    part: &crate::catalog::ArtifactPart,
    source: Arc<dyn DownloadSource>,
) -> TransferOutcome {
    let model_dir = final_model_dir(model_store_root, entry);
    let receipt_path = model_dir.join("model.json");
    let mut receipt: serde_json::Value = match fs::read_to_string(&receipt_path).ok().and_then(|raw| serde_json::from_str(&raw).ok()) {
        Some(receipt) => receipt,
        None => return TransferOutcome::refused("receipt_unreadable", "the installed model has no readable receipt".into()),
    };
    if !crate::registry::is_safe_file_name(&part.file)
        || receipt["splitParts"].as_array().is_some_and(|parts| parts.iter().any(|p| p["file"] == part.file.as_str()))
    {
        return TransferOutcome::refused("part_invalid", format!("{} cannot be added", part.file));
    }
    let part_entry = CatalogEntry {
        file: part.file.clone(),
        size_bytes: part.size_bytes,
        sha256: part.sha256.to_ascii_lowercase(),
        download_url: part.download_url.clone(),
        extra_parts: Vec::new(),
        ..entry.clone()
    };
    let control = TransferControl::new();
    let target = model_dir.join(&part.file);
    if target.is_file() {
        match hash_file_cancellable(&target, &control) {
            Ok(HashFileOutcome::Done(sha)) if sha == part_entry.sha256 => {}
            _ => {
                let _ = fs::remove_file(&target);
                return TransferOutcome::refused("digest_mismatch", format!("{} was not the pinned bytes", part.file));
            }
        }
    } else {
        let request = TransferRequest { entry: &part_entry, model_store_root, control, receipt_extras: None };
        if let Err(outcome) = stage_part(&request, |_, _| {}, Some(source)) {
            return outcome;
        }
        let partial = staging_partial_path(model_store_root, &part_entry);
        if let Err(error) = atomic::move_entry(&partial, &target) {
            return TransferOutcome::refused("publish_failed", format!("publishing {}: {error}", part.file));
        }
        let _ = fs::remove_dir(model_store_root.join(crate::registry::STAGING_DIR).join(&entry.id));
    }
    let total = receipt["totalSizeBytes"].as_u64().or_else(|| receipt["sizeBytes"].as_u64()).unwrap_or(0);
    let listed = serde_json::json!({"file": part.file, "sizeBytes": part.size_bytes, "sha256": part_entry.sha256});
    match receipt["splitParts"].as_array_mut() {
        Some(parts) => parts.push(listed),
        None => receipt["splitParts"] = serde_json::json!([listed]),
    }
    receipt["totalSizeBytes"] = serde_json::json!(total.saturating_add(part.size_bytes));
    if let Err(error) = atomic::replace_file(&receipt_path, receipt.to_string().as_bytes()) {
        return TransferOutcome::refused("publish_failed", format!("writing receipt: {error}"));
    }
    TransferOutcome::Published { sha256: part_entry.sha256 }
}

/// Bug 11: every part of the artifact (the first, then a split set's further
/// parts) is staged, resumed and verified on its own, exactly as a single
/// file is; only when all are verified are they published together, so a
/// reader sees no part or every part.
fn run_transfer_core(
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
    let total_outstanding: u64 = parts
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
        .fold(0u64, u64::saturating_add);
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
    for part in &parts {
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

/// One file staged and verified: its verified digest, or the outcome that ends the transfer.
fn stage_part(
    request: &TransferRequest<'_>,
    mut on_progress: impl FnMut(u64, u64),
    source: Option<Arc<dyn DownloadSource>>,
) -> Result<String, TransferOutcome> {
    let entry = request.entry;
    if entry.sha256.len() != 64 || !entry.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(TransferOutcome::refused(
            "digest_missing",
            "There is no digest-free download; the catalog entry carries no usable sha256."
                .to_string(),
        ));
    }
    if !entry.architecture_runnable {
        return Err(TransferOutcome::refused(
            "architecture_unsupported",
            format!("{} cannot run on this Codevalanche build.", entry.label),
        ));
    }

    let partial_path = staging_partial_path(request.model_store_root, entry);
    // The folder staging_partial_path puts the partial file in.
    let staging_dir = request.model_store_root.join(crate::registry::STAGING_DIR).join(&entry.id);
    if let Err(error) = fs::create_dir_all(&staging_dir) {
        if is_disk_full(&error) {
            return Err(TransferOutcome::disk_full(
                Some(entry.size_bytes),
                free_space_bytes(&staging_dir),
                &error.to_string(),
            ));
        }
        return Err(TransferOutcome::refused("storage_failed", format!("staging directory: {error}")));
    }

    // Resume: re-hash whatever prefix is on disk. A partial larger than the
    // artifact can never be a prefix of it — discard and start clean.
    let mut hasher = Sha256::new();
    let mut completed: u64 = match hash_existing_prefix_cancellable(&partial_path, &mut hasher, &request.control) {
        Ok(HashPrefixOutcome::Done(bytes)) if bytes <= entry.size_bytes => bytes,
        Ok(HashPrefixOutcome::Done(_)) => {
            let _ = fs::remove_file(&partial_path);
            hasher = Sha256::new();
            0
        }
        Ok(HashPrefixOutcome::Paused) => return Err(TransferOutcome::Paused),
        Ok(HashPrefixOutcome::Canceled) => {
            let _ = fs::remove_file(&partial_path);
            let _ = fs::remove_dir(&staging_dir);
            return Err(TransferOutcome::Canceled);
        }
        Err(_) => {
            let _ = fs::remove_file(&partial_path);
            hasher = Sha256::new();
            0
        }
    };
    on_progress(completed, entry.size_bytes);

    // F-05 PREFLIGHT: the artifact size is a known fact and the free space on
    // the staging volume is measurable, so a transfer that CANNOT fit is
    // refused before a socket opens rather than after tens of minutes of
    // bytes. Measured-only: when the OS does not answer for the volume, the
    // transfer proceeds and the write-path classification still catches it.
    let outstanding = entry.size_bytes.saturating_sub(completed);
    if outstanding > 0 {
        if let Some(free) = free_space_bytes(&staging_dir) {
            if free < outstanding {
                return Err(TransferOutcome::disk_full(Some(outstanding), Some(free), ""));
            }
        }
    }

    if completed < entry.size_bytes {
        let outcome = stream_remaining(
            request,
            &partial_path,
            &mut hasher,
            &mut completed,
            &mut on_progress,
            source,
        );
        match outcome {
            StreamOutcome::Complete => {}
            StreamOutcome::Paused => return Err(TransferOutcome::Paused),
            StreamOutcome::Canceled => {
                let _ = fs::remove_file(&partial_path);
                let _ = fs::remove_dir(&staging_dir);
                return Err(TransferOutcome::Canceled);
            }
            StreamOutcome::Refused { code, detail, disk } => {
                return Err(TransferOutcome::Refused { code, detail, disk })
            }
        }
    }

    // Verification RE-READS the staged bytes from disk: it certifies what a
    // reader will find, not what the transfer believed it wrote.
    let verified = match hash_file_cancellable(&partial_path, &request.control) {
        Ok(HashFileOutcome::Done(digest)) => digest,
        Ok(HashFileOutcome::Paused) => return Err(TransferOutcome::Paused),
        Ok(HashFileOutcome::Canceled) => {
            let _ = fs::remove_file(&partial_path);
            let _ = fs::remove_dir(&staging_dir);
            return Err(TransferOutcome::Canceled);
        }
        Err(error) => {
            return Err(TransferOutcome::refused(
                "staging_artifact_invalid",
                format!("staged bytes unreadable for verification: {error}"),
            ))
        }
    };
    if verified != entry.sha256 {
        let quarantine = quarantine_path(&partial_path);
        // Retain one forensic copy per artifact; failed retries must not consume
        // another full model's worth of storage each time.
        if let Ok(entries) = fs::read_dir(&staging_dir) {
            let prefix = format!("{}.rejected-", entry.sha256);
            for old in entries.flatten() {
                if old.file_name().to_string_lossy().strip_prefix(&prefix)
                    .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())) {
                    if let Err(error) = fs::remove_file(old.path()) {
                        let _ = fs::remove_file(&partial_path);
                        return Err(TransferOutcome::refused("storage_failed", format!("retiring previous quarantine: {error}")));
                    }
                }
            }
        }
        let _ = atomic::move_entry(&partial_path, &quarantine);
        return Err(TransferOutcome::refused(
            "digest_mismatch",
            format!(
                "expected {}, computed {}; staged bytes quarantined at {}",
                entry.sha256,
                verified,
                quarantine.display()
            ),
        ));
    }

    Ok(verified)
}

enum StreamOutcome {
    Complete,
    Paused,
    Canceled,
    Refused { code: &'static str, detail: String, disk: Option<DiskShortfall> },
}

impl StreamOutcome {
    fn refused(code: &'static str, detail: String) -> Self {
        StreamOutcome::Refused { code, detail, disk: None }
    }

    fn disk_full(needed_bytes: Option<u64>, free_bytes: Option<u64>, os_detail: &str) -> Self {
        match TransferOutcome::disk_full(needed_bytes, free_bytes, os_detail) {
            TransferOutcome::Refused { code, detail, disk } => {
                StreamOutcome::Refused { code, detail, disk }
            }
            _ => unreachable!("disk_full always builds a refusal"),
        }
    }
}

enum DownloadChunk {
    Head { status: u16, content_range: Option<String> },
    Data(Vec<u8>),
    Eof,
    Failed { code: &'static str, detail: String },
}

fn download_pump(request: &TransferRequest<'_>, completed: u64, source: Option<Arc<dyn DownloadSource>>) -> std::sync::mpsc::Receiver<DownloadChunk> {
    let (sender, receiver) = std::sync::mpsc::sync_channel(4);
    let url = request.entry.download_url.clone();
    let control = Arc::clone(&request.control);
    let total = request.entry.size_bytes;
    std::thread::spawn(move || {
        if control.cancel.load(Ordering::SeqCst) || control.pause.load(Ordering::SeqCst) { return; }
        let response = if let Some(source) = source {
            match source.open(&url, completed, total) {
                Ok(response) => response,
                Err(detail) => { let _ = sender.send(DownloadChunk::Failed { code: "transport_failed", detail }); return; }
            }
        } else {
          let agent = match build_agent() {
            Ok(agent) => agent,
            Err(detail) => { let _ = sender.send(DownloadChunk::Failed { code: "transport_failed", detail }); return; }
        };
        let mut request = agent.get(&url);
        if completed > 0 { request = request.set("Range", &format!("bytes={completed}-")); }
        let response = match request.call() {
            Ok(response) => response,
            Err(ureq::Error::Status(status, _)) => {
                let _ = sender.send(DownloadChunk::Failed { code: "http_status_unexpected", detail: format!("origin answered HTTP {status}") }); return;
            }
            Err(error) => {
                let _ = sender.send(DownloadChunk::Failed { code: "transport_failed", detail: error.to_string() }); return;
            }
        };
          DownloadResponse { status: response.status(), content_range: response.header("Content-Range").map(str::to_string), reader: response.into_reader() }
        };
        let head = DownloadChunk::Head { status: response.status, content_range: response.content_range };
        if sender.send(head).is_err() { return; }
        let mut reader = response.reader;
        loop {
            if control.cancel.load(Ordering::SeqCst) || control.pause.load(Ordering::SeqCst) { return; }
            let mut chunk = vec![0u8; IO_CHUNK_BYTES];
            match reader.read(&mut chunk) {
                Ok(0) => { let _ = sender.send(DownloadChunk::Eof); return; }
                Ok(read) => { chunk.truncate(read); if sender.send(DownloadChunk::Data(chunk)).is_err() { return; } }
                Err(error) => {
                    let _ = sender.send(DownloadChunk::Failed { code: "transport_failed", detail: format!("mid-transfer read: {error}") }); return;
                }
            }
        }
    });
    receiver
}

fn stream_remaining(
    request: &TransferRequest<'_>, partial_path: &Path, hasher: &mut Sha256,
    completed: &mut u64, on_progress: &mut impl FnMut(u64, u64),
    source: Option<Arc<dyn DownloadSource>>,
) -> StreamOutcome {
    let entry = request.entry;
    let receiver = download_pump(request, *completed, source);
    // Only this loop owns the staging file. The socket worker can finish late,
    // but it can never append after Pause/Cancel or overwrite a resumed pull.
    let mut file: Option<File> = None;
    loop {
        if request.control.cancel.load(Ordering::SeqCst) { return StreamOutcome::Canceled; }
        if request.control.pause.load(Ordering::SeqCst) {
            if let Some(file) = &file { let _ = file.sync_all(); }
            return StreamOutcome::Paused;
        }
        let chunk = match receiver.recv_timeout(Duration::from_millis(250)) {
            Ok(chunk) => chunk,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                if request.control.cancel.load(Ordering::SeqCst) { return StreamOutcome::Canceled; }
                if request.control.pause.load(Ordering::SeqCst) {
                    if let Some(file) = &file { let _ = file.sync_all(); }
                    return StreamOutcome::Paused;
                }
                return StreamOutcome::refused("transport_failed", "download reader disconnected".into());
            }
        };
        match chunk {
            DownloadChunk::Head { status, content_range } => {
                if *completed > 0 && status == 200 {
                    *hasher = Sha256::new(); *completed = 0;
                    if let Err(error) = fs::remove_file(partial_path) {
                        if error.kind() != std::io::ErrorKind::NotFound {
                            return StreamOutcome::refused("storage_failed", format!("discarding stale partial: {error}"));
                        }
                    }
                } else if status == 206 {
                    let range = content_range.as_deref().and_then(|value| value.strip_prefix("bytes "))
                        .and_then(|value| value.split_once('/'))
                        .and_then(|(span, total)| Some((span.split_once('-')?, total)))
                        .and_then(|((start, end), total)| Some((start.parse::<u64>().ok()?, end.parse::<u64>().ok()?, total.parse::<u64>().ok()?)));
                    if !range.is_some_and(|(start, end, total)| start == *completed && end >= start && end < total && total == entry.size_bytes) {
                        return StreamOutcome::refused("range_not_satisfied", "origin returned a mismatched Content-Range".into());
                    }
                } else if *completed > 0 {
                    return StreamOutcome::refused("range_not_satisfied", format!("resume expected 206, origin answered {status}"));
                }
                file = match atomic::open_append(partial_path) {
                    Ok(file) => Some(file),
                    Err(error) => {
                        if is_disk_full(&error) {
                            return StreamOutcome::disk_full(Some(entry.size_bytes.saturating_sub(*completed)), free_space_bytes(staging_volume(partial_path)), &error.to_string());
                        }
                        return StreamOutcome::refused("storage_failed", format!("opening staging partial: {error}"));
                    }
                };
            }
            DownloadChunk::Data(chunk) => {
                if *completed + chunk.len() as u64 > entry.size_bytes {
                    return StreamOutcome::refused("oversize_body", format!("origin sent more than the declared {} bytes", entry.size_bytes));
                }
                let Some(file) = &mut file else { return StreamOutcome::refused("transport_failed", "download bytes arrived before headers".into()); };
                if let Err(error) = file.write_all(&chunk) {
                    if is_disk_full(&error) {
                        return StreamOutcome::disk_full(Some(entry.size_bytes.saturating_sub(*completed)), free_space_bytes(staging_volume(partial_path)), &error.to_string());
                    }
                    return StreamOutcome::refused("storage_failed", format!("writing staging partial: {error}"));
                }
                hasher.update(&chunk); *completed += chunk.len() as u64;
                on_progress(*completed, entry.size_bytes);
            }
            DownloadChunk::Failed { code, detail } => {
                if request.control.cancel.load(Ordering::SeqCst) { return StreamOutcome::Canceled; }
                if request.control.pause.load(Ordering::SeqCst) {
                    if let Some(file) = &file { let _ = file.sync_all(); }
                    return StreamOutcome::Paused;
                }
                return StreamOutcome::refused(code, detail);
            }
            DownloadChunk::Eof => break,
        }
    }
    if let Some(file) = file {
        if let Err(error) = file.sync_all() {
            if is_disk_full(&error) {
                return StreamOutcome::disk_full(Some(entry.size_bytes.saturating_sub(*completed)), free_space_bytes(staging_volume(partial_path)), &error.to_string());
            }
            return StreamOutcome::refused("storage_failed", format!("syncing staging partial: {error}"));
        }
    }
    if *completed != entry.size_bytes {
        return StreamOutcome::refused("truncated_transfer", format!("origin closed at {} of {} bytes", completed, entry.size_bytes));
    }
    StreamOutcome::Complete
}

/// TLS through the OS (native-tls -> SChannel on Windows); plain http stays
/// available for the conformance grader's local origin.
fn build_agent() -> Result<ureq::Agent, String> {
    let connector = native_tls::TlsConnector::new()
        .map_err(|error| format!("os tls connector unavailable: {error}"))?;
    Ok(ureq::AgentBuilder::new()
        .tls_connector(Arc::new(connector))
        .timeout_read(Duration::from_secs(120))
        .timeout_write(Duration::from_secs(120))
        .build())
}

/// A publication failure, already CLASSIFIED. The publish step touches the
/// final store (rename + receipt), so it can hit ENOSPC just like the staged
/// write; carrying the classification out of the function means the caller
/// does not re-parse an error message to learn what happened.
struct PublishFailure {
    detail: String,
    disk_full_error: bool,
    canceled: bool,
}

fn publish_failure(context: &str, error: std::io::Error) -> PublishFailure {
    PublishFailure {
        detail: format!("{context}: {error}"),
        disk_full_error: is_disk_full(&error),
        canceled: false,
    }
}

fn publish(
    request: &TransferRequest<'_>,
    staged: &[(PathBuf, &CatalogEntry, String)],
) -> Result<(), PublishFailure> {
    if request.control.cancel.load(Ordering::Acquire) {
        return Err(PublishFailure {
            detail: "canceled before publish".to_string(),
            disk_full_error: false,
            canceled: true,
        });
    }
    let entry = request.entry;
    let verified_sha256 = &staged[0].2;
    let model_dir = final_model_dir(request.model_store_root, entry);
    // A pre-existing final directory is a superseded install being replaced by
    // an explicit pull; remove it so the two-entry rule holds afterwards.
    if model_dir.exists() {
        fs::remove_dir_all(&model_dir).map_err(|error| publish_failure("clearing final dir", error))?;
    }
    fs::create_dir_all(&model_dir).map_err(|error| publish_failure("creating final dir", error))?;
    let target = model_dir.join(&entry.file);
    for (partial, part, _) in staged {
        atomic::move_entry(partial, &model_dir.join(&part.file))
            .map_err(|error| publish_failure("publishing artifact", error))?;
    }

    let mut receipt = serde_json::json!({
        "tag": entry.tag,
        "modelId": entry.model_id,
        "label": entry.label,
        "repo": entry.repo,
        "file": entry.file,
        "quant": entry.quant,
        "sizeBytes": entry.size_bytes,
        "downloadedAt": iso_now(),
        "sha256": verified_sha256,
    });
    if staged.len() > 1 {
        receipt["splitParts"] = serde_json::json!(staged[1..]
            .iter()
            .map(|(_, part, sha)| serde_json::json!({"file": part.file, "sizeBytes": part.size_bytes, "sha256": sha}))
            .collect::<Vec<_>>());
        receipt["totalSizeBytes"] = serde_json::json!(staged.iter().map(|(_, part, _)| part.size_bytes).sum::<u64>());
    }
    if let Some(extras) = &request.receipt_extras {
        if let (Some(receipt_map), Some(extra_map)) = (receipt.as_object_mut(), extras.as_object())
        {
            for (key, value) in extra_map {
                // The verified base facts stay authoritative; extras only add.
                if !receipt_map.contains_key(key) {
                    receipt_map.insert(key.clone(), value.clone());
                }
            }
            // Facts read from the published bytes beat every claim: a header
            // that parses records what the artifact IS; one that does not
            // leaves the fields absent rather than trusting the requester.
            if let Ok(header) = crate::registry::read_gguf_header(&target) {
                if let Some(architecture) = header.architecture {
                    receipt_map
                        .insert("architecture".to_string(), serde_json::json!(architecture));
                }
                if let Some(context_length) = header.context_length {
                    receipt_map.insert(
                        "contextWindowTokens".to_string(),
                        serde_json::json!(context_length),
                    );
                }
                if let Some(block_count) = header.block_count {
                    receipt_map.insert(
                        "gpuLayerCount".to_string(),
                        serde_json::json!(block_count.saturating_add(1)),
                    );
                }
            }
        }
    }
    let receipt_path = model_dir.join("model.json");
    atomic::replace_file(&receipt_path, receipt.to_string().as_bytes())
        .map_err(|error| publish_failure("writing receipt", std::io::Error::other(error)))?;
    let staging_dir = request
        .model_store_root
        .join(crate::registry::STAGING_DIR)
        .join(&entry.id);
    let _ = fs::remove_dir(&staging_dir);
    Ok(())
}

fn quarantine_path(partial_path: &Path) -> PathBuf {
    let mut counter = 0u32;
    loop {
        let candidate = partial_path.with_extension(format!("rejected-{counter}"));
        if !candidate.exists() {
            return candidate;
        }
        counter += 1;
    }
}

enum HashPrefixOutcome {
    Done(u64),
    Paused,
    Canceled,
}

enum HashFileOutcome {
    Done(String),
    Paused,
    Canceled,
}

fn hash_existing_prefix_cancellable(
    partial_path: &Path,
    hasher: &mut Sha256,
    control: &TransferControl,
) -> std::io::Result<HashPrefixOutcome> {
    let mut file = match File::open(partial_path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(HashPrefixOutcome::Done(0))
        }
        Err(error) => return Err(error),
    };
    let mut chunk = vec![0u8; IO_CHUNK_BYTES];
    let mut total = 0u64;
    loop {
        if control.cancel.load(Ordering::Acquire) {
            return Ok(HashPrefixOutcome::Canceled);
        }
        if control.pause.load(Ordering::Acquire) {
            return Ok(HashPrefixOutcome::Paused);
        }
        let read = file.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        hasher.update(&chunk[..read]);
        total += read as u64;
    }
    Ok(HashPrefixOutcome::Done(total))
}

fn hash_file_cancellable(
    path: &Path,
    control: &TransferControl,
) -> std::io::Result<HashFileOutcome> {
    let mut hasher = Sha256::new();
    match hash_existing_prefix_cancellable(path, &mut hasher, control)? {
        HashPrefixOutcome::Done(_) => Ok(HashFileOutcome::Done(to_hex(&hasher.finalize()))),
        HashPrefixOutcome::Paused => Ok(HashFileOutcome::Paused),
        HashPrefixOutcome::Canceled => Ok(HashFileOutcome::Canceled),
    }
}

/// ENOSPC, spelled the way each OS actually spells it. Windows reports
/// ERROR_DISK_FULL (112) and ERROR_HANDLE_DISK_FULL (39); POSIX reports
/// ENOSPC (28). The NUMBER is the stable fact — the message text is localized
/// and was exactly what the shipped UI could not match (F-05).
pub(crate) fn is_disk_full(error: &std::io::Error) -> bool {
    match error.raw_os_error() {
        #[cfg(windows)]
        Some(112) | Some(39) => true,
        #[cfg(not(windows))]
        Some(28) => true,
        _ => false,
    }
}

/// The directory whose volume holds the staging partial. The partial itself
/// may not exist yet, so the free-space question is asked of its parent.
fn staging_volume(partial_path: &Path) -> &Path {
    partial_path.parent().unwrap_or(partial_path)
}

/// Free bytes AVAILABLE TO THIS USER on the volume holding `path`, or None
/// when the OS does not answer. None is a measurement failure, never a zero:
/// a guessed zero would refuse every download on a platform this build cannot
/// interrogate.
#[cfg(windows)]
pub(crate) fn free_space_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            directory_name: *const u16,
            free_bytes_available_to_caller: *mut u64,
            total_number_of_bytes: *mut u64,
            total_number_of_free_bytes: *mut u64,
        ) -> i32;
    }

    // The directory must exist for the OS to name a volume; walk up until one
    // does (a staging tree is created before this is asked, but a caller that
    // asks about a not-yet-created final dir still gets the right volume).
    let mut probe = path;
    loop {
        if probe.is_dir() {
            break;
        }
        probe = probe.parent()?;
    }
    let mut wide: Vec<u16> = probe.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut available: u64 = 0;
    // SAFETY: `wide` is a NUL-terminated UTF-16 path that outlives the call,
    // and the three out-parameters are live u64s. Only the caller-available
    // figure is read; a nonzero return means the OS filled it.
    let ok = unsafe {
        let mut total: u64 = 0;
        let mut total_free: u64 = 0;
        GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, &mut total_free)
    };
    (ok != 0).then_some(available)
}

#[cfg(not(windows))]
pub(crate) fn free_space_bytes(_path: &Path) -> Option<u64> {
    // This binary ships on Windows; elsewhere the preflight is honestly absent
    // rather than guessed, and the write-path classification still applies.
    None
}

fn iso_now() -> String {
    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0);
    crate::iso8601_utc_ms(epoch_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(sha: &str, size: u64) -> CatalogEntry {
        CatalogEntry {
            id: "codevalanche-local-test-model".to_string(),
            tag: "test:1b".to_string(),
            label: "Test 1B".to_string(),
            repo: "example/test".to_string(),
            file: "test.gguf".to_string(),
            quant: "Q4_K_M".to_string(),
            size_bytes: size,
            sha256: sha.to_string(),
            download_url: "http://127.0.0.1:1/unreachable".to_string(),
            architecture_runnable: true,
            model_id: "creator-local:test:1b".to_string(),
            chat_template: None,
            extra_parts: Vec::new(),
        }
    }

    /// F-05: ENOSPC is recognised by its OS NUMBER, not by the localized
    /// sentence the shipped humanizer could not match.
    #[test]
    fn disk_full_is_recognised_by_the_os_error_number_not_its_wording() {
        #[cfg(windows)]
        {
            assert!(is_disk_full(&std::io::Error::from_raw_os_error(112)));
            assert!(is_disk_full(&std::io::Error::from_raw_os_error(39)));
        }
        #[cfg(not(windows))]
        assert!(is_disk_full(&std::io::Error::from_raw_os_error(28)));
        // Every other write failure keeps its own class.
        assert!(!is_disk_full(&std::io::Error::from_raw_os_error(5)));
        assert!(!is_disk_full(&std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "There is not enough space on the disk.",
        )));
    }

    /// The preflight: an artifact larger than the free space on the staging
    /// volume is refused with the typed code and BOTH measured numbers,
    /// before a socket opens (the entry's URL is unreachable on purpose, so
    /// reaching the network at all would fail differently).
    #[test]
    fn an_artifact_that_cannot_fit_is_refused_typed_with_measured_bytes() {
        let temp = std::env::temp_dir().join(format!("cec-diskfull-{}", std::process::id()));
        let free = free_space_bytes(&std::env::temp_dir());
        if free.is_none() {
            // Unmeasurable volume: the preflight is honestly absent here.
            return;
        }
        let impossible = entry(&"a".repeat(64), u64::MAX / 4);
        let request = TransferRequest {
            entry: &impossible,
            model_store_root: &temp,
            control: TransferControl::new(),
            receipt_extras: None,
        };
        match run_transfer(&request, |_, _| {}) {
            TransferOutcome::Refused { code, detail, disk } => {
                assert_eq!(code, "disk_full", "a stable typed class, not a message");
                let shortfall = disk.expect("the refusal carries the measured bytes");
                assert_eq!(shortfall.needed_bytes, Some(u64::MAX / 4));
                // Free space is re-measured at refusal time, so the two readings
                // need not be byte-identical - only the same measurable volume.
                assert!(shortfall.free_bytes.is_some(), "the volume answered for free space");
                assert!(shortfall.free_bytes.unwrap() < shortfall.needed_bytes.unwrap());
                // The shipped TypeScript humanizer matches `disk space` and
                // `needed=`; both stay present beside the typed code.
                assert!(detail.contains("disk space"), "{detail}");
                assert!(detail.contains("needed="), "{detail}");
                assert!(detail.contains("free="), "{detail}");
            }
            _ => panic!("expected the typed disk_full refusal"),
        }
        let _ = std::fs::remove_dir_all(&temp);
    }

    /// A transfer that FITS is never refused by the preflight: it proceeds and
    /// fails for its real reason (the fixture URL is unreachable).
    #[test]
    fn a_fitting_artifact_passes_the_preflight_and_fails_for_its_real_reason() {
        let temp = std::env::temp_dir().join(format!("cec-fits-{}", std::process::id()));
        let small = entry(&"a".repeat(64), 4);
        let request = TransferRequest {
            entry: &small,
            model_store_root: &temp,
            control: TransferControl::new(),
            receipt_extras: None,
        };
        match run_transfer(&request, |_, _| {}) {
            TransferOutcome::Refused { code, disk, .. } => {
                assert_ne!(code, "disk_full");
                assert_eq!(disk, None, "only the disk-full class carries byte measurements");
            }
            _ => panic!("the unreachable fixture origin must refuse"),
        }
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn an_empty_digest_refuses_before_any_socket() {
        let temp = std::env::temp_dir().join(format!("cec-transfer-{}", std::process::id()));
        let request = TransferRequest {
            entry: &entry("", 4),
            model_store_root: &temp,
            control: TransferControl::new(),
            receipt_extras: None,
        };
        match run_transfer(&request, |_, _| {}) {
            TransferOutcome::Refused { code, .. } => assert_eq!(code, "digest_missing"),
            _ => panic!("expected typed digest_missing refusal"),
        }
    }

    #[test]
    fn a_non_runnable_architecture_refuses_typed() {
        let temp = std::env::temp_dir().join(format!("cec-arch-{}", std::process::id()));
        let mut blocked = entry(&"a".repeat(64), 4);
        blocked.architecture_runnable = false;
        let request = TransferRequest {
            entry: &blocked,
            model_store_root: &temp,
            control: TransferControl::new(),
            receipt_extras: None,
        };
        match run_transfer(&request, |_, _| {}) {
            TransferOutcome::Refused { code, .. } => assert_eq!(code, "architecture_unsupported"),
            _ => panic!("expected typed architecture refusal"),
        }
    }
    struct Parts(std::collections::HashMap<String, Vec<u8>>);
    impl DownloadSource for Parts {
        fn open(&self, url: &str, start: u64, _total: u64) -> Result<DownloadResponse, String> {
            let bytes = self.0.get(url).ok_or_else(|| format!("no fixture for {url}"))?;
            Ok(DownloadResponse {
                status: if start == 0 { 200 } else { 206 },
                content_range: None,
                reader: Box::new(std::io::Cursor::new(bytes[start as usize..].to_vec())),
            })
        }
    }

    fn digest(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        to_hex(&hasher.finalize())
    }

    /// Bug 11: a split GGUF set downloads EVERY part, verifies each against
    /// its own digest, publishes them side by side under the model, and the
    /// store reads the published set back as one model with its total size.
    #[test]
    fn bug11_a_split_set_downloads_and_publishes_every_part() {
        let temp = std::env::temp_dir().join(format!("cec-split-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp);
        let first = b"GGUF-first-part".to_vec();
        let second = b"second-part-bytes".to_vec();
        let mut split = entry(&digest(&first), first.len() as u64);
        split.file = "m-00001-of-00002.gguf".to_string();
        split.download_url = "https://huggingface.co/x/y/resolve/r/Q4/m-00001-of-00002.gguf".to_string();
        split.extra_parts = vec![crate::catalog::ArtifactPart {
            file: "m-00002-of-00002.gguf".to_string(),
            size_bytes: second.len() as u64,
            sha256: digest(&second),
            download_url: "https://huggingface.co/x/y/resolve/r/Q4/m-00002-of-00002.gguf".to_string(),
        }];
        let source = Parts(
            [(split.download_url.clone(), first.clone()), (split.extra_parts[0].download_url.clone(), second.clone())]
                .into_iter()
                .collect(),
        );
        let request = TransferRequest {
            entry: &split,
            model_store_root: &temp,
            control: TransferControl::new(),
            receipt_extras: None,
        };
        let total = (first.len() + second.len()) as u64;
        let mut last = (0, 0);
        match run_transfer_with_source(&request, |done, size| last = (done, size), Arc::new(source)) {
            TransferOutcome::Published { sha256 } => assert_eq!(sha256, split.sha256),
            _ => panic!("a complete split set must publish"),
        }
        assert_eq!(last, (total, total), "progress covers the whole set");
        let model_dir = final_model_dir(&temp, &split);
        assert_eq!(std::fs::read(model_dir.join("m-00001-of-00002.gguf")).unwrap(), first);
        assert_eq!(std::fs::read(model_dir.join("m-00002-of-00002.gguf")).unwrap(), second);
        let listed = crate::store::read_store_entry(&model_dir).expect("the store accepts the published set");
        assert_eq!(listed["size"].as_u64(), Some(total), "{listed}");
        let receipt = crate::store::read_store_receipt_entry(&model_dir)
            .expect("receipt entry reads split set");
        assert_eq!(receipt.size_bytes, first.len() as u64, "size_bytes stays shard 1 length");
        assert_eq!(receipt.extra_parts.len(), 1, "splitParts must populate extra_parts");
        assert_eq!(receipt.extra_parts[0].size_bytes, second.len() as u64);
        assert_eq!(receipt.total_size_bytes(), total, "total_size_bytes sums all shards");
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn split_set_disk_preflight_checks_total_across_all_shards_before_opening_part_one() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct CountingSource(Arc<AtomicUsize>);
        impl DownloadSource for CountingSource {
            fn open(&self, _url: &str, _start: u64, _total: u64) -> Result<DownloadResponse, String> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Err("should_not_be_opened".to_string())
            }
        }
        let temp = std::env::temp_dir().join(format!("cec-split-preflight-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp);
        std::fs::create_dir_all(&temp).unwrap();
        let sha = "a".repeat(64);
        let mut split = entry(&sha, 128);
        split.file = "m-00001-of-00002.gguf".to_string();
        split.extra_parts = vec![crate::catalog::ArtifactPart {
            file: "m-00002-of-00002.gguf".to_string(),
            size_bytes: u64::MAX / 4,
            sha256: "b".repeat(64),
            download_url: "https://huggingface.co/x/y/resolve/r/Q4/m-00002-of-00002.gguf".to_string(),
        }];
        let opens = Arc::new(AtomicUsize::new(0));
        let request = TransferRequest {
            entry: &split,
            model_store_root: &temp,
            control: TransferControl::new(),
            receipt_extras: None,
        };
        let outcome = run_transfer_with_source(
            &request,
            |_, _| {},
            Arc::new(CountingSource(Arc::clone(&opens))),
        );
        let _ = std::fs::remove_dir_all(&temp);
        assert_eq!(opens.load(Ordering::SeqCst), 0, "must fail preflight before opening shard 1");
        match outcome {
            TransferOutcome::Refused { code, disk, .. } => {
                assert_eq!(code, "disk_full");
                assert!(disk.is_some());
            }
            other => panic!("expected disk_full refusal, got {:?}", std::mem::discriminant(&other)),
        }
    }

    #[test]
    fn cancel_flipped_at_end_of_stream_aborts_before_publish_and_cleans_staging() {
        struct CancelOnEofReader {
            data: Vec<u8>,
            pos: usize,
            control: Arc<TransferControl>,
        }
        impl Read for CancelOnEofReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.pos >= self.data.len() {
                    return Ok(0);
                }
                let n = (self.data.len() - self.pos).min(buf.len());
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                if self.pos >= self.data.len() {
                    // Simulate Cancel arriving right as the final chunk finishes writing
                    // (during verification / right before publish).
                    self.control.cancel.store(true, Ordering::Release);
                }
                Ok(n)
            }
        }
        struct CancelAtEndSource {
            bytes: Vec<u8>,
            control: Arc<TransferControl>,
        }
        impl DownloadSource for CancelAtEndSource {
            fn open(&self, _url: &str, _start: u64, _total: u64) -> Result<DownloadResponse, String> {
                Ok(DownloadResponse {
                    status: 200,
                    content_range: None,
                    reader: Box::new(CancelOnEofReader {
                        data: self.bytes.clone(),
                        pos: 0,
                        control: Arc::clone(&self.control),
                    }),
                })
            }
        }
        let temp = std::env::temp_dir().join(format!("cec-cancel-publish-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp);
        let payload = b"GGUF-cancel-race-test-payload".to_vec();
        let item = entry(&digest(&payload), payload.len() as u64);
        let control = TransferControl::new();
        let source = Arc::new(CancelAtEndSource {
            bytes: payload,
            control: Arc::clone(&control),
        });
        let request = TransferRequest {
            entry: &item,
            model_store_root: &temp,
            control,
            receipt_extras: None,
        };
        let outcome = run_transfer_with_source(&request, |_, _| {}, source);
        let final_dir = final_model_dir(&temp, &item);
        let staging_dir = temp.join(crate::registry::STAGING_DIR).join(&item.id);
        let final_exists = final_dir.exists();
        let staging_exists = staging_dir.exists();
        let _ = std::fs::remove_dir_all(&temp);
        assert!(
            matches!(outcome, TransferOutcome::Canceled),
            "cancel before publish must return Canceled, not publish"
        );
        assert!(!final_exists, "canceled transfer must never publish final model dir");
        assert!(!staging_exists, "canceled transfer must clean empty staging dir");
    }

    /// 10 Dec 2026: a model installed WITHOUT its vision adapter gets it later:
    /// only the adapter is downloaded and verified, it lands beside the
    /// weights, the receipt names it, and the store then reports the adapter
    /// (so the engine starts with `--mmproj`). A stray adapter left by a crash
    /// between the move and the receipt write is adopted when its bytes match.
    #[test]
    fn an_installed_model_gets_its_vision_adapter_without_redownloading_weights() {
        let temp = std::env::temp_dir().join(format!("cec-vision-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp);
        let weights = b"GGUF-weights".to_vec();
        let adapter = b"GGUF-mmproj-bytes".to_vec();
        let mut model = entry(&digest(&weights), weights.len() as u64);
        model.download_url = "https://huggingface.co/x/y/resolve/r/m.gguf".to_string();
        let source = Parts([(model.download_url.clone(), weights.clone())].into_iter().collect());
        let request = TransferRequest { entry: &model, model_store_root: &temp, control: TransferControl::new(), receipt_extras: None };
        assert!(matches!(run_transfer_with_source(&request, |_, _| {}, Arc::new(source)), TransferOutcome::Published { .. }));
        let model_dir = final_model_dir(&temp, &model);
        assert!(crate::store::read_store_receipt_entry(&model_dir).unwrap().vision_adapter().is_none());

        let part = crate::catalog::ArtifactPart {
            file: "mmproj-F16.gguf".to_string(),
            size_bytes: adapter.len() as u64,
            sha256: digest(&adapter),
            download_url: "https://huggingface.co/x/y/resolve/r/mmproj-F16.gguf".to_string(),
        };
        // Only the adapter's URL is served: the weights are never fetched again.
        let only_adapter = Arc::new(Parts([(part.download_url.clone(), adapter.clone())].into_iter().collect()));
        assert!(matches!(add_installed_part(&temp, &model, &part, only_adapter.clone()), TransferOutcome::Published { .. }));
        assert_eq!(std::fs::read(model_dir.join("mmproj-F16.gguf")).unwrap(), adapter);
        let installed = crate::store::read_store_receipt_entry(&model_dir).expect("the store still accepts the model");
        assert_eq!(installed.vision_adapter().map(|p| p.file.as_str()), Some("mmproj-F16.gguf"));
        assert_eq!(installed.total_size_bytes(), (weights.len() + adapter.len()) as u64);
        // Twice is refused: the receipt already names it.
        assert!(matches!(add_installed_part(&temp, &model, &part, only_adapter.clone()), TransferOutcome::Refused { .. }));

        // Crash recovery: the file is there, the receipt does not name it.
        let receipt_path = model_dir.join("model.json");
        let mut receipt: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&receipt_path).unwrap()).unwrap();
        receipt.as_object_mut().unwrap().remove("splitParts");
        receipt.as_object_mut().unwrap().remove("totalSizeBytes");
        std::fs::write(&receipt_path, receipt.to_string()).unwrap();
        assert!(crate::store::read_store_receipt_entry(&model_dir).is_none(), "an unlisted file hides the model");
        let offline = Arc::new(Parts(Default::default()));
        assert!(matches!(add_installed_part(&temp, &model, &part, offline), TransferOutcome::Published { .. }));
        assert!(crate::store::read_store_receipt_entry(&model_dir).unwrap().vision_adapter().is_some());
        let _ = std::fs::remove_dir_all(&temp);
    }
}

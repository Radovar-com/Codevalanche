//! Windows only. The host resolves an opaque source ID to its own private, local,
//! single-use staging directory. Never deserialize a path or a TempDir from IPC.
#![cfg(windows)]

use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::sync::atomic::{AtomicBool, Ordering};
use tempfile::TempDir;

#[path = "mix_export/mf.rs"]
mod mf;
#[path = "mix_export/scale.rs"]
mod scale;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SilentExport {
    pub source_id: String,
    pub duration_ms: u32,
    pub width: u32,
    pub height: u32,
    pub bitrate: u32,
    pub position: f64,
    pub mode: ExportMode,
}

#[derive(Debug, Deserialize)]
pub enum ExportMode {
    #[serde(rename = "silent-fill-30-v1")]
    SilentFill30,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub frames: u32,
    pub source_frames: u32,
    pub duration_ms: u32,
    pub bytes: u64,
    pub elapsed_ms: u64,
    pub hardware_reported: bool,
}

pub type Failure = &'static str;
const INVALID: Failure = "mix_export_invalid";
const UNSUPPORTED: Failure = "mix_export_unsupported";
const CANCELLED: Failure = "mix_export_cancelled";
const IO: Failure = "mix_export_io";
const LIMIT: u64 = 512 * 1024 * 1024;

fn check(cancelled: &AtomicBool) -> Result<(), Failure> {
    if cancelled.load(Ordering::Acquire) {
        Err(CANCELLED)
    } else {
        Ok(())
    }
}

/// Run on a blocking MTA thread. Progress is in whole percent.
/// Drop the entire job on any error. Expose result.mp4 only after Ok.
pub fn export_mp4(
    job: &TempDir,
    request: &SilentExport,
    cancelled: &AtomicBool,
    mut progress: impl FnMut(u32),
) -> Result<ExportResult, Failure> {
    let start = std::time::Instant::now();
    let ExportMode::SilentFill30 = request.mode;
    check(cancelled)?;
    let dir = job.path();
    if !(34..=300_000).contains(&request.duration_ms)
        || !(0.0..=1.0).contains(&request.position)
        || !(16..=96).contains(&request.source_id.len())
        || !request
            .source_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        || !matches!(
            (request.width, request.height),
            (1920, 1080) | (1080, 1920) | (1280, 720) | (720, 1280)
        )
        || !(1_000_000..=12_000_000).contains(&request.bitrate)
        || !dir.is_absolute()
        || dir.to_string_lossy().starts_with(r"\\")
    {
        return Err(INVALID);
    }
    let input = dir.join("source.mp4");
    let output = dir.join("result.mp4");
    const REPARSE: u32 = 0x400;
    const OPEN_REPARSE: u32 = 0x00200000;
    if fs::symlink_metadata(dir).map_err(|_| IO)?.file_attributes() & REPARSE != 0
        || output.try_exists().map_err(|_| IO)?
    {
        return Err(IO);
    }
    // Keep an open read-only handle denying replacement or mutation until MF closes.
    let mut guard = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .custom_flags(OPEN_REPARSE)
        .open(&input)
        .map_err(|_| IO)?;
    let meta = guard.metadata().map_err(|_| IO)?;
    if !meta.is_file()
        || meta.file_attributes() & REPARSE != 0
        || !(32..=320 * 1024 * 1024).contains(&meta.len())
    {
        return Err(INVALID);
    }
    let mut header = [0; 12];
    guard.read_exact(&mut header).map_err(|_| IO)?;
    if &header[4..8] != b"ftyp" {
        return Err(UNSUPPORTED);
    }
    let (frames, source_frames, hardware_reported) =
        mf::run(&input, &output, request, cancelled, &mut progress)?;
    check(cancelled)?;
    let bytes = fs::metadata(output).map_err(|_| IO)?.len();
    if !(32..=LIMIT).contains(&bytes) {
        return Err(IO);
    }
    progress(100);
    Ok(ExportResult {
        frames,
        source_frames,
        duration_ms: request.duration_ms,
        bytes,
        elapsed_ms: start.elapsed().as_millis() as u64,
        hardware_reported,
    })
}

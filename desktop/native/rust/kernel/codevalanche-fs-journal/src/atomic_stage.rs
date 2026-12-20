//! Exclusive staging-file name allocation for the atomic writer.

use super::{File, FsError, FsErrorCode, FsResult, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// How many names to try before giving up on finding a free temp path.
///
/// A collision means a previous process with the same pid died and left litter.
/// Sixty-four attempts clears any plausible amount of that; an unbounded loop
/// would spin forever against a directory that cannot accept new files at all.
const TEMP_NAME_ATTEMPTS: u32 = 64;

/// Monotonic per-process discriminator for temp names.
///
/// Shared by every `AtomicWrite` in the process so two threads staging writes to
/// the same target cannot pick the same staging path.
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Claims an unused staging path in `parent` and opens it exclusively.
///
/// `create_new` is what makes the deterministic name safe: two processes that
/// picked the same name cannot both get the handle, so the loser retries with
/// the next counter value instead of silently sharing a staging file.
pub(super) fn create_staging_file(
    parent: &Path,
    prefix: &str,
    mut open: impl FnMut(&Path) -> std::io::Result<File>,
) -> FsResult<(PathBuf, File)> {
    claim_staging_file(prefix, |name| open(&parent.join(name)))
        .map(|(name, file)| (parent.join(name), file))
        .map_err(|failure| match failure {
            StagingClaimError::Open { name, error } => FsError::from_io(
                &error,
                Some(&parent.join(name)),
                "could not create staging file next to target",
            ),
            StagingClaimError::Occupied(last) => {
                let pid = std::process::id();
                let detail = format!(
                    "no free staging name after {TEMP_NAME_ATTEMPTS} attempts; \
                     a previous run left litter with prefix {prefix}{pid}-"
                );
                match last {
                    Some(error) => FsError::from_io(&error, Some(parent), &detail),
                    None => FsError::new(FsErrorCode::Io, detail).with_path(parent),
                }
            }
        })
}

pub(super) enum StagingClaimError {
    Open { name: String, error: std::io::Error },
    Occupied(Option<std::io::Error>),
}

/// Both pathname and retained-directory callers supply an exclusive open.
pub(super) fn claim_staging_file(
    prefix: &str,
    mut open: impl FnMut(&str) -> std::io::Result<File>,
) -> Result<(String, File), StagingClaimError> {
    let pid = std::process::id();
    let mut last = None;
    for _ in 0..TEMP_NAME_ATTEMPTS {
        let serial = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let name = format!("{prefix}{pid}-{serial}");
        match open(&name) {
            Ok(file) => return Ok((name, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => last = Some(error),
            Err(error) => return Err(StagingClaimError::Open { name, error }),
        }
    }
    Err(StagingClaimError::Occupied(last))
}

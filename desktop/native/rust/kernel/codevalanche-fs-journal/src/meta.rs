//! File identity and metadata: what a path was, so a later step can prove it
//! still is.
//!
//! Two different questions get asked of a file, and conflating them is how
//! optimistic concurrency turns into silent clobbering:
//!
//! * *Is this the same file I looked at?* — answered by [`FileMeta`], cheap,
//!   size and mtime, good enough for a coarse guard on a large binary.
//! * *Is this byte-for-byte the content I read?* — answered by a SHA-256
//!   digest, expensive, and the only answer that survives an mtime whose
//!   resolution is coarser than the edit that changed it.
//!
//! Callers choose. The kernel never upgrades a metadata guard to a hash guard
//! on its own, because the cost difference on a 200 MB file is the difference
//! between a responsive product and a hung one.

pub use codevalanche_sha256::{to_hex as digest_hex, Sha256 as StreamingSha256};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::error::{FsError, FsErrorCode, FsResult};
use crate::limits::FsLimits;

/// What a path resolves to on disk.
///
/// `Symlink` is a distinct kind rather than something transparently followed:
/// a mutation kernel that follows a link it did not expect can be steered to
/// write outside its root by anyone who can create a link inside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileKind {
    File,
    Directory,
    /// A symbolic link, junction, or other reparse point, unfollowed.
    Symlink,
    /// Exists but is none of the above: a device, a pipe, a socket.
    Other,
    /// Nothing is at this path.
    Absent,
}

impl FileKind {
    #[inline]
    pub const fn exists(self) -> bool {
        !matches!(self, Self::Absent)
    }

    #[inline]
    pub const fn is_regular_file(self) -> bool {
        matches!(self, Self::File)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Directory => "directory",
            Self::Symlink => "symlink",
            Self::Other => "other",
            Self::Absent => "absent",
        }
    }
}

/// A snapshot of a path's observable state.
///
/// `modified_ms` is milliseconds since the Unix epoch, signed so that
/// pre-1970 timestamps (which exist in real archives) round-trip instead of
/// wrapping. A missing or unreadable mtime is `None` rather than zero —
/// zero is a legitimate timestamp and using it as a sentinel makes 1970 files
/// permanently "unchanged".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub kind: FileKind,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<i64>,
    pub read_only: bool,
    /// POSIX executable bit. Always false on Windows, where executability is a
    /// property of the extension rather than the inode.
    pub executable: bool,
}

impl FileMeta {
    /// The metadata of a path that does not exist.
    pub const ABSENT: Self = Self {
        kind: FileKind::Absent,
        size: 0,
        modified_ms: None,
        read_only: false,
        executable: false,
    };

    /// Reads metadata **without following** a final symlink.
    ///
    /// A missing path is not an error: it is [`FileKind::Absent`]. Callers that
    /// require existence say so through a precondition, which produces a typed
    /// refusal naming the path — much better than an `io::Error` from here.
    pub fn read(path: &Path) -> FsResult<Self> {
        match fs::symlink_metadata(path) {
            Ok(metadata) => Ok(Self::from_metadata(&metadata)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::ABSENT),
            Err(error) => Err(FsError::from_io(&error, Some(path), "could not read metadata")),
        }
    }

    fn from_metadata(metadata: &fs::Metadata) -> Self {
        let file_type = metadata.file_type();
        let kind = if file_type.is_symlink() {
            FileKind::Symlink
        } else if file_type.is_dir() {
            FileKind::Directory
        } else if file_type.is_file() {
            FileKind::File
        } else {
            FileKind::Other
        };
        Self {
            kind,
            size: if kind == FileKind::File { metadata.len() } else { 0 },
            modified_ms: metadata.modified().ok().and_then(system_time_to_millis),
            read_only: metadata.permissions().readonly(),
            executable: executable_bit(metadata),
        }
    }

    /// True when putting `prior` back would change nothing these fields record.
    /// The modification time is left out: a restore does not put it back.
    /// Says nothing about the content, which only a digest can.
    pub(crate) fn is_restored_to(&self, prior: &Self) -> bool {
        self.kind == prior.kind
            && self.size == prior.size
            && self.read_only == prior.read_only
            && self.executable == prior.executable
    }

    /// True when `other` could plausibly be the same content: same kind, same
    /// size, same mtime.
    ///
    /// "Plausibly" is the honest word. A filesystem with one-second mtime
    /// resolution can hide an edit that preserved the size. That is exactly why
    /// `Precondition::ContentHash`
    /// exists and why this method is never used to guard a small text file.
    pub fn matches(&self, other: &Self) -> bool {
        self.kind == other.kind && self.size == other.size && self.modified_ms == other.modified_ms
    }
}

/// Converts a `SystemTime` to signed epoch milliseconds, handling pre-epoch
/// times rather than saturating them to zero.
pub fn system_time_to_millis(time: SystemTime) -> Option<i64> {
    match time.duration_since(UNIX_EPOCH) {
        Ok(delta) => i64::try_from(delta.as_millis()).ok(),
        Err(error) => {
            let before = error.duration();
            i64::try_from(before.as_millis()).ok().map(|millis| -millis)
        }
    }
}

#[cfg(unix)]
fn executable_bit(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt as _;
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn executable_bit(_metadata: &fs::Metadata) -> bool {
    false
}

/// Hashes a file's bytes, streaming so that a large file does not have to be
/// resident, and refusing anything over the size budget.
pub fn hash_file(path: &Path, limits: &FsLimits) -> FsResult<String> {
    let meta = FileMeta::read(path)?;
    match meta.kind {
        FileKind::Absent => return Err(FsError::not_found(path)),
        FileKind::File => {}
        other => {
            return Err(FsError::new(
                FsErrorCode::WrongKind,
                format!("expected a file, found a {}", other.as_str()),
            )
            .with_path(path))
        }
    }
    limits.check_file_bytes(meta.size)?;

    let mut file = fs::File::open(path)
        .map_err(|error| FsError::from_io(&error, Some(path), "could not open file for hashing"))?;
    let mut hasher = codevalanche_sha256::Sha256::new();
    let mut buffer = vec![0_u8; 128 * 1024];
    let mut total: u64 = 0;
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| FsError::from_io(&error, Some(path), "could not read file"))?;
        if read == 0 {
            break;
        }
        total += read as u64;
        limits.check_file_bytes(total)?;
        hasher.update(&buffer[..read]);
    }
    Ok(codevalanche_sha256::to_hex(&hasher.finalize()))
}

/// Hashes an in-memory buffer with the same digest the file hasher produces.
pub fn hash_bytes(bytes: &[u8]) -> String {
    codevalanche_sha256::sha256_hex(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absent_paths_report_absent_rather_than_erroring() {
        let meta = FileMeta::read(Path::new("this-path-does-not-exist-9f3c1a")).expect("read");
        assert_eq!(meta.kind, FileKind::Absent);
        assert!(!meta.kind.exists());
        assert_eq!(meta, FileMeta::ABSENT);
    }

    #[test]
    fn pre_epoch_times_become_negative_not_zero() {
        let before = UNIX_EPOCH - std::time::Duration::from_millis(5000);
        assert_eq!(system_time_to_millis(before), Some(-5000));
        assert_eq!(system_time_to_millis(UNIX_EPOCH), Some(0));
    }

    #[test]
    fn hash_bytes_matches_the_published_empty_digest() {
        assert_eq!(
            hash_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hash_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn metadata_match_is_kind_size_and_mtime() {
        let base = FileMeta {
            kind: FileKind::File,
            size: 10,
            modified_ms: Some(1000),
            read_only: false,
            executable: false,
        };
        assert!(base.matches(&base));
        assert!(!base.matches(&FileMeta { size: 11, ..base.clone() }));
        assert!(!base.matches(&FileMeta { modified_ms: Some(1001), ..base.clone() }));
        assert!(!base.matches(&FileMeta { kind: FileKind::Directory, ..base.clone() }));
        // read_only is deliberately NOT part of identity: a permission change
        // does not change content, and treating it as a change would make every
        // chmod look like an edit.
        assert!(base.matches(&FileMeta { read_only: true, ..base.clone() }));
    }
}

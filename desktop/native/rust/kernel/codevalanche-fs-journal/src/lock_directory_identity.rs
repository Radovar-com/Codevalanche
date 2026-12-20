//! How a directory lock recognises the very folder it created (split out of `lock.rs`, by move only).
use std::fs::Metadata;

#[cfg(not(any(unix, windows)))]
use crate::meta::system_time_to_millis;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct DirectoryIdentity {
    primary: u64,
    secondary: u64,
}

#[cfg(unix)]
pub(super) fn directory_identity(metadata: &Metadata) -> DirectoryIdentity {
    use std::os::unix::fs::MetadataExt as _;
    DirectoryIdentity { primary: metadata.dev(), secondary: metadata.ino() }
}

#[cfg(windows)]
pub(super) fn directory_identity(metadata: &Metadata) -> DirectoryIdentity {
    use std::os::windows::fs::MetadataExt as _;
    DirectoryIdentity {
        // Stable Rust does not expose Windows' file index yet. Creation time is
        // a 100 ns value and, together with the live delete-denying handle and
        // separately compared mtime, distinguishes a replacement without an
        // unsafe Win32 call.
        primary: metadata.creation_time(),
        secondary: u64::from(metadata.file_attributes()),
    }
}

#[cfg(not(any(unix, windows)))]
pub(super) fn directory_identity(metadata: &Metadata) -> DirectoryIdentity {
    DirectoryIdentity {
        primary: metadata.len(),
        secondary: metadata
            .created()
            .ok()
            .and_then(system_time_to_millis)
            .and_then(|value| u64::try_from(value).ok())
            .unwrap_or(0),
    }
}

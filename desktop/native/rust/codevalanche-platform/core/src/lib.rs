//! OS primitives shared by the storage kernel and the higher-level platform.
//! This layer cannot depend on the process supervisor: it uses the kernel.
use std::{fs, io, path::Path};

pub mod index;
#[cfg(windows)]
pub use codevalanche_fs_journal_platform::publish_path;
#[cfg(any(unix, windows))]
pub use codevalanche_fs_journal_platform::symlink_file;
pub use codevalanche_fs_journal_platform::{is_reparse, open_generation, replace_contended, sweep_link};

pub const WINDOWS: bool = cfg!(windows);
pub const WINDOWS_ARM64: bool = WINDOWS && cfg!(target_arch = "aarch64");
pub const WINDOWS_PACKS_SUPPORTED: bool =
    WINDOWS_ARM64 || (WINDOWS && cfg!(target_arch = "x86_64"));
/// Legacy Windows feed names and runtime packages default to x64.
pub const WINDOWS_PACKAGE_ARCH: &str = if WINDOWS_ARM64 { "arm64" } else { "x64" };

pub fn path_key(value: &str) -> String {
    if WINDOWS {
        value.to_lowercase()
    } else {
        value.to_owned()
    }
}

pub fn same_path_text(left: &str, right: &str) -> bool {
    if WINDOWS {
        left.to_lowercase() == right.to_lowercase()
    } else {
        left == right
    }
}

pub fn drive_prefix(component: std::path::Component<'_>) -> bool {
    WINDOWS
        && matches!(component, std::path::Component::Prefix(p) if matches!(p.kind(), std::path::Prefix::Disk(_)))
}

pub fn file_held(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied
        || if WINDOWS {
            matches!(error.raw_os_error(), Some(32 | 33))
        } else {
            error.raw_os_error() == Some(16)
        }
}

pub const NON_LOCAL_ATTRIBUTES: u32 = 0x400 | 0x1000 | 0x40000 | 0x400000;

#[cfg(windows)]
pub fn local_entry(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & NON_LOCAL_ATTRIBUTES == 0
}

/// Open a reader that denies deletion where Windows sharing modes apply.
pub fn read_without_delete(path: &Path) -> io::Result<fs::File> {
    let mut open = fs::OpenOptions::new();
    open.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        open.share_mode(3);
    }
    open.open(path)
}

// The hidden-file factory is a fixture for the three persistence tests.
#[cfg(feature = "hidden-file-fixture")]
mod test_support;
#[cfg(feature = "hidden-file-fixture")]
pub use test_support::{create_hidden, hidden_attribute};

pub fn is_link_or_reparse(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink() || is_reparse(metadata)
}

//! Shared by direct file clients and the transaction journal. A single crate
//! owns the observer scope, lock state, error types and durable writer.
#![forbid(unsafe_code)]

#[path = "../../kernel/codevalanche-fs-journal/src/atomic.rs"]
pub mod atomic;
#[path = "../../kernel/codevalanche-fs-journal/src/capability.rs"]
mod capability;
#[path = "../../kernel/codevalanche-fs-journal/src/error.rs"]
pub mod error;
#[path = "../../kernel/codevalanche-fs-journal/src/io_scope.rs"]
pub mod io_scope;
#[path = "../../kernel/codevalanche-fs-journal/src/limits.rs"]
pub mod limits;
#[path = "../../kernel/codevalanche-fs-journal/src/lock.rs"]
pub mod lock;
#[path = "../../kernel/codevalanche-fs-journal/src/meta.rs"]
pub mod meta;
#[path = "../../kernel/codevalanche-fs-journal/src/paths.rs"]
pub mod paths;
#[path = "../../kernel/codevalanche-fs-journal/src/process_start.rs"]
pub mod process_start;
#[path = "../../kernel/codevalanche-fs-journal/src/sweep.rs"]
pub mod sweep;

pub use error::{FsError, FsErrorCode, FsResult};
pub use limits::FsLimits;
pub use meta::{FileKind, FileMeta};
pub use paths::{join_within, validate_within, SafeRelPath};

/// Internal bridge for replay. Keep the retained-handle operations out of
/// the public atomic writer and the journal's compatibility exports.
#[doc(hidden)]
pub mod journal_support {
    use crate::atomic::{AtomicWrite, AtomicWriteOptions};
    use crate::{FileMeta, FsLimits, FsResult};
    use cap_std::fs::{Dir, Permissions};
    use std::ffi::OsStr;
    use std::path::Path;

    pub use crate::capability::{
        file_meta, io_error, is_directory_link, is_link, sync_dir, HeldFolder, WorkspaceFs,
    };

    pub fn begin_at(
        parent: &Dir,
        name: &OsStr,
        diagnostic: &Path,
        options: &AtomicWriteOptions,
        limits: &FsLimits,
    ) -> FsResult<AtomicWrite> {
        AtomicWrite::begin_at(parent, name, diagnostic, options, limits)
    }

    pub fn commit_new(writer: AtomicWrite, filesystem: &WorkspaceFs) -> FsResult<()> {
        writer.commit_new(filesystem)
    }

    #[cfg(windows)]
    pub fn wait_out_busy<T>(act: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
        AtomicWrite::wait_out_busy(act)
    }

    pub fn set_cap_permissions(writer: &mut AtomicWrite, permissions: Permissions) -> FsResult<()> {
        writer.set_cap_permissions(permissions)
    }

    pub fn is_restored_to(current: &FileMeta, prior: &FileMeta) -> bool {
        current.is_restored_to(prior)
    }
}

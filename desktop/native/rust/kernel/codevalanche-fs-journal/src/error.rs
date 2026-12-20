//! Typed, fail-closed outcomes for the durable-write kernel.
//!
//! An `io::Error` is not an acceptable public failure here. The callers of this
//! crate have to decide whether to retry, roll back, escalate to the user, or
//! refuse a whole transaction, and those decisions cannot be made from an
//! errno. Every refusal below is a named variant with the context needed to
//! choose, and the originating `io::Error` is preserved as text for humans.

use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The stable machine code for a durable-write refusal.
///
/// These strings cross the process boundary into the TypeScript cockpit.
/// Renaming one is a protocol change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FsErrorCode {
    /// The path escaped the root it was required to stay inside.
    PathEscape,
    /// A path component was rejected: reserved device name, invalid character,
    /// trailing dot or space, or an absolute path where a relative one was
    /// required.
    InvalidPath,
    /// The target does not exist and the operation required it to.
    NotFound,
    /// The target exists and the operation required it not to.
    AlreadyExists,
    /// The target is a directory where a file was required, or the reverse.
    WrongKind,
    /// A symlink, junction, or reparse point was encountered where the
    /// operation refuses to follow one.
    UnexpectedLink,
    /// The operating system denied access.
    PermissionDenied,
    /// A file changed between the moment it was read and the moment the write
    /// would have landed. This is the optimistic-concurrency refusal.
    StaleBaseline,
    /// Another process or thread holds the lock and the wait budget expired.
    LockBusy,
    /// The lock file itself is unusable: corrupt, orphaned by a dead owner and
    /// unreclaimable, or on a filesystem that cannot host it.
    LockBroken,
    /// A bounded resource limit was reached: size, count, depth, or budget.
    LimitExceeded,
    /// A journal record failed its checksum or framing check.
    JournalCorrupt,
    /// The journal recorded a transaction this build cannot interpret.
    JournalVersion,
    /// A transaction was asked to do something its current state forbids.
    TransactionState,
    /// Two operations in one transaction target the same path.
    ConflictingOps,
    /// Recovery found a transaction it can neither complete nor undo without
    /// risking user data. The only safe action is to stop and report.
    RecoveryImpossible,
    /// The underlying filesystem call failed for a reason with no more specific
    /// variant. The detail carries the OS message.
    Io,
}

impl FsErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PathEscape => "path_escape",
            Self::InvalidPath => "invalid_path",
            Self::NotFound => "not_found",
            Self::AlreadyExists => "already_exists",
            Self::WrongKind => "wrong_kind",
            Self::UnexpectedLink => "unexpected_link",
            Self::PermissionDenied => "permission_denied",
            Self::StaleBaseline => "stale_baseline",
            Self::LockBusy => "lock_busy",
            Self::LockBroken => "lock_broken",
            Self::LimitExceeded => "limit_exceeded",
            Self::JournalCorrupt => "journal_corrupt",
            Self::JournalVersion => "journal_version",
            Self::TransactionState => "transaction_state",
            Self::ConflictingOps => "conflicting_ops",
            Self::RecoveryImpossible => "recovery_impossible",
            Self::Io => "io",
        }
    }

    /// True when retrying the identical operation could plausibly succeed.
    ///
    /// The transaction driver uses this to decide between a bounded retry and
    /// an immediate rollback. Guessing wrong in the safe direction costs a
    /// rollback; guessing wrong in the unsafe direction spins forever.
    pub const fn is_transient(self) -> bool {
        matches!(self, Self::LockBusy | Self::Io)
    }
}

impl fmt::Display for FsErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A durable-write refusal: what failed, where, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsError {
    pub code: FsErrorCode,
    /// Human-readable detail. Never parsed by callers.
    pub detail: String,
    /// The path the failure is about, when there is one. Always the path as the
    /// caller supplied it, never a canonicalized form, so the message matches
    /// what the user typed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The OS error message, preserved verbatim for humans.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_detail: Option<String>,
}

impl FsError {
    pub fn new(code: FsErrorCode, detail: impl Into<String>) -> Self {
        Self { code, detail: detail.into(), path: None, os_detail: None }
    }

    pub fn with_path(mut self, path: impl AsRef<Path>) -> Self {
        self.path = Some(path.as_ref().to_string_lossy().into_owned());
        self
    }

    pub fn with_os(mut self, error: &io::Error) -> Self {
        self.os_detail = Some(error.to_string());
        self
    }

    /// Maps an `io::Error` onto the closest typed variant.
    ///
    /// The mapping is deliberately conservative: anything not confidently
    /// recognized becomes [`FsErrorCode::Io`] rather than a specific code the
    /// caller might act on incorrectly.
    pub fn from_io(error: &io::Error, path: Option<&Path>, context: &str) -> Self {
        let code = match error.kind() {
            io::ErrorKind::NotFound => FsErrorCode::NotFound,
            io::ErrorKind::AlreadyExists => FsErrorCode::AlreadyExists,
            io::ErrorKind::PermissionDenied => FsErrorCode::PermissionDenied,
            io::ErrorKind::IsADirectory | io::ErrorKind::NotADirectory => FsErrorCode::WrongKind,
            _ => FsErrorCode::Io,
        };
        let mut mapped = Self::new(code, context.to_owned()).with_os(error);
        if let Some(path) = path {
            mapped = mapped.with_path(path);
        }
        mapped
    }

    pub fn path_escape(path: impl AsRef<Path>, detail: impl Into<String>) -> Self {
        Self::new(FsErrorCode::PathEscape, detail).with_path(path)
    }

    pub fn invalid_path(path: impl AsRef<Path>, detail: impl Into<String>) -> Self {
        Self::new(FsErrorCode::InvalidPath, detail).with_path(path)
    }

    pub fn not_found(path: impl AsRef<Path>) -> Self {
        Self::new(FsErrorCode::NotFound, "path does not exist").with_path(path)
    }

    pub fn already_exists(path: impl AsRef<Path>) -> Self {
        Self::new(FsErrorCode::AlreadyExists, "path already exists").with_path(path)
    }

    pub fn stale_baseline(path: impl AsRef<Path>, detail: impl Into<String>) -> Self {
        Self::new(FsErrorCode::StaleBaseline, detail).with_path(path)
    }

    pub fn limit_exceeded(detail: impl Into<String>) -> Self {
        Self::new(FsErrorCode::LimitExceeded, detail)
    }

    pub fn journal_corrupt(detail: impl Into<String>) -> Self {
        Self::new(FsErrorCode::JournalCorrupt, detail)
    }

    pub fn transaction_state(detail: impl Into<String>) -> Self {
        Self::new(FsErrorCode::TransactionState, detail)
    }

    pub fn conflicting_ops(path: impl AsRef<Path>, detail: impl Into<String>) -> Self {
        Self::new(FsErrorCode::ConflictingOps, detail).with_path(path)
    }

    /// The path this error is about, if any, as a `PathBuf`.
    pub fn path_buf(&self) -> Option<PathBuf> {
        self.path.as_ref().map(PathBuf::from)
    }
}

impl fmt::Display for FsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)?;
        if let Some(path) = &self.path {
            write!(f, " [{path}]")?;
        }
        if let Some(os) = &self.os_detail {
            write!(f, " ({os})")?;
        }
        Ok(())
    }
}

impl std::error::Error for FsError {}

/// The crate result alias.
pub type FsResult<T> = Result<T, FsError>;

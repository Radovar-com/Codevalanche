//! One error type for the whole store. Every variant carries a stable
//! [`StoreError::code`] so a caller can translate it; the `Display` text is for
//! logs only and is never meant to be shown to a person as-is.

use std::fmt;
use std::io;
use std::path::PathBuf;

pub type Result<T, E = StoreError> = std::result::Result<T, E>;

#[derive(Debug)]
pub enum StoreError {
    Sqlite(rusqlite::Error),
    Io {
        op: &'static str,
        path: PathBuf,
        source: io::Error,
    },
    Json(serde_json::Error),
    /// Another `Store` (in this process or another one) holds the database.
    AlreadyOpen(PathBuf),
    /// The file is a valid SQLite database that belongs to something else.
    /// It is never quarantined or touched: it is simply not ours.
    NotOurDatabase {
        path: PathBuf,
        application_id: i32,
    },
    /// The database was written by a newer build. Migrations are forward-only,
    /// so an older build refuses instead of guessing.
    SchemaTooNew {
        found: u32,
        supported: u32,
    },
    /// The main file is corrupt and no valid backup exists. Nothing was moved.
    Unrecoverable {
        path: PathBuf,
        reason: String,
        rejected_backups: Vec<(PathBuf, String)>,
    },
    /// The file could not be checked right now (locked by another process,
    /// disk full, an I/O error). That is not corruption: nothing was moved and
    /// a later open checks it again.
    Unavailable {
        path: PathBuf,
        reason: String,
    },
    /// Optimistic concurrency: the document revision was not the expected one.
    Conflict {
        domain: String,
        key: String,
        expected: Option<u64>,
        found: Option<u64>,
    },
    InvalidInput(String),
    /// The writer thread is gone (the store was closed).
    WriterGone,
    /// A write closure panicked; its transaction was rolled back.
    WriterPanicked,
}

impl StoreError {
    /// A stable, translatable key. UI text is looked up from this, never from
    /// `Display`.
    pub fn code(&self) -> &'static str {
        match self {
            StoreError::Sqlite(_) => "store.error.sqlite",
            StoreError::Io { .. } => "store.error.io",
            StoreError::Json(_) => "store.error.json",
            StoreError::AlreadyOpen(_) => "store.error.already_open",
            StoreError::NotOurDatabase { .. } => "store.error.not_our_database",
            StoreError::SchemaTooNew { .. } => "store.error.schema_too_new",
            StoreError::Unrecoverable { .. } => "store.error.unrecoverable",
            StoreError::Unavailable { .. } => "store.error.unavailable",
            StoreError::Conflict { .. } => "store.error.conflict",
            StoreError::InvalidInput(_) => "store.error.invalid_input",
            StoreError::WriterGone => "store.error.writer_gone",
            StoreError::WriterPanicked => "store.error.writer_panicked",
        }
    }

    pub(crate) fn io(op: &'static str, path: impl Into<PathBuf>, source: io::Error) -> Self {
        StoreError::Io {
            op,
            path: path.into(),
            source,
        }
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoreError::Sqlite(e) => write!(f, "sqlite: {e}"),
            StoreError::Io { op, path, source } => {
                write!(f, "{op} {}: {source}", path.display())
            }
            StoreError::Json(e) => write!(f, "json: {e}"),
            StoreError::AlreadyOpen(p) => write!(f, "database already open: {}", p.display()),
            StoreError::NotOurDatabase {
                path,
                application_id,
            } => write!(
                f,
                "{} is not a Codevalanche store (application_id {application_id:#x})",
                path.display()
            ),
            StoreError::SchemaTooNew { found, supported } => write!(
                f,
                "schema version {found} is newer than this build supports ({supported})"
            ),
            StoreError::Unrecoverable {
                path,
                reason,
                rejected_backups,
            } => write!(
                f,
                "{} is corrupt ({reason}) and none of {} backup(s) is usable",
                path.display(),
                rejected_backups.len()
            ),
            StoreError::Unavailable { path, reason } => write!(
                f,
                "{} could not be checked right now ({reason}); nothing was moved",
                path.display()
            ),
            StoreError::Conflict {
                domain,
                key,
                expected,
                found,
            } => write!(
                f,
                "revision conflict on {domain}/{key}: expected {expected:?}, found {found:?}"
            ),
            StoreError::InvalidInput(m) => write!(f, "invalid input: {m}"),
            StoreError::WriterGone => write!(f, "the store writer has stopped"),
            StoreError::WriterPanicked => write!(f, "a write panicked and was rolled back"),
        }
    }
}

impl std::error::Error for StoreError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            StoreError::Sqlite(e) => Some(e),
            StoreError::Io { source, .. } => Some(source),
            StoreError::Json(e) => Some(e),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::Sqlite(e)
    }
}

impl From<serde_json::Error> for StoreError {
    fn from(e: serde_json::Error) -> Self {
        StoreError::Json(e)
    }
}

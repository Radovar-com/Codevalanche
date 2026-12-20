//! Typed refusals for the index core.

use std::fmt;

use serde::{Deserialize, Serialize};

/// The stable machine code for an index-core refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IndexErrorCode {
    /// A path was outside the indexed root, or syntactically unusable.
    PathInvalid,
    /// The root does not exist or is not a directory.
    RootMissing,
    /// A bounded resource limit was reached: entries, depth, bytes, or time.
    LimitExceeded,
    /// A file could not be read.
    ReadFailed,
    /// A persisted index could not be parsed, or failed its checksum.
    IndexCorrupt,
    /// A persisted index was written by a newer format.
    IndexVersion,
    /// An ignore rule was syntactically invalid.
    MalformedRule,
    /// A query was syntactically invalid.
    MalformedQuery,
    /// The catalog and the filesystem disagree in a way that means the caller
    /// is holding a stale catalog and must refresh before proceeding.
    CatalogStale,
    /// The text kernel refused. Detail carries its code verbatim.
    TextKernel,
}

impl IndexErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PathInvalid => "path_invalid",
            Self::RootMissing => "root_missing",
            Self::LimitExceeded => "limit_exceeded",
            Self::ReadFailed => "read_failed",
            Self::IndexCorrupt => "index_corrupt",
            Self::IndexVersion => "index_version",
            Self::MalformedRule => "malformed_rule",
            Self::MalformedQuery => "malformed_query",
            Self::CatalogStale => "catalog_stale",
            Self::TextKernel => "text_kernel",
        }
    }

    /// True when the caller can fix this by changing the request.
    pub const fn is_caller_fixable(self) -> bool {
        matches!(self, Self::MalformedRule | Self::MalformedQuery | Self::PathInvalid)
    }
}

impl fmt::Display for IndexErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// An index-core refusal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexError {
    pub code: IndexErrorCode,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
}

impl IndexError {
    pub fn new(code: IndexErrorCode, detail: impl Into<String>) -> Self {
        Self { code, detail: detail.into(), path: None, upstream: None }
    }

    pub fn with_path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    pub fn limit_exceeded(detail: impl Into<String>) -> Self {
        Self::new(IndexErrorCode::LimitExceeded, detail)
    }

    pub fn malformed_query(detail: impl Into<String>) -> Self {
        Self::new(IndexErrorCode::MalformedQuery, detail)
    }

    pub fn malformed_rule(detail: impl Into<String>) -> Self {
        Self::new(IndexErrorCode::MalformedRule, detail)
    }

    pub fn index_corrupt(detail: impl Into<String>) -> Self {
        Self::new(IndexErrorCode::IndexCorrupt, detail)
    }

    pub fn read_failed(path: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::new(IndexErrorCode::ReadFailed, detail).with_path(path)
    }

    /// Wraps a text-kernel refusal, preserving its code.
    pub fn from_text(error: &codevalanche_text_core::TextError, path: Option<&str>) -> Self {
        let mut mapped = Self::new(IndexErrorCode::TextKernel, error.detail.clone());
        mapped.upstream = Some(error.code.as_str().to_owned());
        if let Some(path) = path {
            mapped.path = Some(path.to_owned());
        }
        mapped
    }
}

impl fmt::Display for IndexError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)?;
        if let Some(path) = &self.path {
            write!(f, " [{path}]")?;
        }
        Ok(())
    }
}

impl std::error::Error for IndexError {}

impl From<codevalanche_text_core::TextError> for IndexError {
    fn from(error: codevalanche_text_core::TextError) -> Self {
        Self::from_text(&error, None)
    }
}

/// The crate result alias.
pub type IndexResult<T> = Result<T, IndexError>;

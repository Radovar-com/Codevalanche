//! Typed refusals for the workspace mutation authority.
//!
//! Every code here is renderable: the cockpit maps it to a sentence the user
//! can act on. That is the test for whether a variant deserves to exist — if
//! two codes would produce the same user-facing sentence and the same next
//! step, they should be one code with different detail.

use std::fmt;

use serde::{Deserialize, Serialize};

/// The stable machine code for a workspace mutation refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceErrorCode {
    /// The path policy refused this path. The detail carries the rule that
    /// matched and the reason the policy supplied for it.
    PathRefused,
    /// The path is syntactically unusable: absolute, escaping, reserved, or
    /// containing a forbidden component.
    PathInvalid,
    /// The anchor text was not found in the target.
    AnchorNotFound,
    /// The anchor text occurs more than once and the edit did not say which.
    AnchorAmbiguous,
    /// The anchor is too short to be safely unique.
    AnchorTooShort,
    /// The anchor contains characters that make an exact match implausible —
    /// typically an agent pasting an ellipsis or a rendered placeholder.
    AnchorNotLiteral,
    /// The file changed since the caller read it.
    StaleTarget,
    /// The file could not be read or decoded as text.
    NotText,
    /// Two edits in one batch touch overlapping regions of the same file.
    OverlappingEdits,
    /// The batch contains no edits, or every edit was a no-op.
    EmptyBatch,
    /// A bounded resource limit was reached.
    LimitExceeded,
    /// The underlying durable-write kernel refused. The detail carries its
    /// code verbatim so the two error spaces stay distinguishable.
    DurableWrite,
    /// The text kernel refused. Detail carries its code verbatim.
    TextKernel,
    /// A receipt failed verification: the chain is broken or a digest does not
    /// match the bytes it claims to describe.
    ReceiptInvalid,
}

impl WorkspaceErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PathRefused => "path_refused",
            Self::PathInvalid => "path_invalid",
            Self::AnchorNotFound => "anchor_not_found",
            Self::AnchorAmbiguous => "anchor_ambiguous",
            Self::AnchorTooShort => "anchor_too_short",
            Self::AnchorNotLiteral => "anchor_not_literal",
            Self::StaleTarget => "stale_target",
            Self::NotText => "not_text",
            Self::OverlappingEdits => "overlapping_edits",
            Self::EmptyBatch => "empty_batch",
            Self::LimitExceeded => "limit_exceeded",
            Self::DurableWrite => "durable_write",
            Self::TextKernel => "text_kernel",
            Self::ReceiptInvalid => "receipt_invalid",
        }
    }

    /// True when the caller could plausibly fix this by editing the request —
    /// as opposed to a condition the caller cannot influence.
    ///
    /// The agent loop uses this to decide whether a retry with a better anchor
    /// is worth a turn, or whether the failure has to reach the user.
    pub const fn is_caller_fixable(self) -> bool {
        matches!(
            self,
            Self::AnchorNotFound
                | Self::AnchorAmbiguous
                | Self::AnchorTooShort
                | Self::AnchorNotLiteral
                | Self::OverlappingEdits
                | Self::EmptyBatch
        )
    }
}

impl fmt::Display for WorkspaceErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A workspace mutation refusal, with the evidence needed to render it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceError {
    pub code: WorkspaceErrorCode,
    pub detail: String,
    /// The workspace-relative path the refusal is about.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Index of the offending edit within the batch, when applicable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit_index: Option<usize>,
    /// For ambiguity refusals: the 1-based line numbers where the anchor was
    /// found, capped at the first ten so a pathological file cannot produce a
    /// megabyte of error.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub occurrences: Vec<usize>,
    /// The upstream code, when this error wraps one from another kernel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
}

impl WorkspaceError {
    pub fn new(code: WorkspaceErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
            path: None,
            edit_index: None,
            occurrences: Vec::new(),
            upstream: None,
        }
    }

    pub fn with_path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    pub fn with_edit(mut self, index: usize) -> Self {
        self.edit_index = Some(index);
        self
    }

    pub fn with_occurrences(mut self, mut lines: Vec<usize>) -> Self {
        lines.truncate(10);
        self.occurrences = lines;
        self
    }

    pub fn path_refused(path: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(WorkspaceErrorCode::PathRefused, reason).with_path(path)
    }

    pub fn anchor_not_found(path: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::new(WorkspaceErrorCode::AnchorNotFound, detail).with_path(path)
    }

    pub fn anchor_ambiguous(path: impl Into<String>, count: usize, lines: Vec<usize>) -> Self {
        Self::new(
            WorkspaceErrorCode::AnchorAmbiguous,
            format!("the anchor matches {count} times; it must match exactly once"),
        )
        .with_path(path)
        .with_occurrences(lines)
    }

    pub fn limit_exceeded(detail: impl Into<String>) -> Self {
        Self::new(WorkspaceErrorCode::LimitExceeded, detail)
    }

    /// Wraps a durable-write refusal, preserving its code for the cockpit.
    pub fn from_fs(error: &codevalanche_fs_journal::FsError) -> Self {
        let mut mapped = Self::new(WorkspaceErrorCode::DurableWrite, error.detail.clone());
        mapped.upstream = Some(error.code.as_str().to_owned());
        mapped.path.clone_from(&error.path);
        mapped
    }

    /// Wraps a text-kernel refusal, preserving its code for the cockpit.
    pub fn from_text(error: &codevalanche_text_core::TextError, path: Option<&str>) -> Self {
        let mut mapped = Self::new(WorkspaceErrorCode::TextKernel, error.detail.clone());
        mapped.upstream = Some(error.code.as_str().to_owned());
        if let Some(path) = path {
            mapped.path = Some(path.to_owned());
        }
        mapped
    }
}

impl fmt::Display for WorkspaceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)?;
        if let Some(path) = &self.path {
            write!(f, " [{path}]")?;
        }
        if let Some(index) = self.edit_index {
            write!(f, " (edit {index})")?;
        }
        Ok(())
    }
}

impl std::error::Error for WorkspaceError {}

impl From<codevalanche_fs_journal::FsError> for WorkspaceError {
    fn from(error: codevalanche_fs_journal::FsError) -> Self {
        Self::from_fs(&error)
    }
}

impl From<codevalanche_text_core::TextError> for WorkspaceError {
    fn from(error: codevalanche_text_core::TextError) -> Self {
        Self::from_text(&error, None)
    }
}

/// The crate result alias.
pub type WorkspaceResult<T> = Result<T, WorkspaceError>;

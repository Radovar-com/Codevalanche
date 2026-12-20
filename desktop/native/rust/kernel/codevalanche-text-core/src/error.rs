//! Typed, fail-closed outcomes for the text kernel.
//!
//! Every refusal in this crate is a named variant. There is no `Err(String)`
//! anywhere: the callers are protocol boundaries, and a protocol boundary that
//! forwards a prose message has already lost the ability to behave differently
//! for different failures.

use std::fmt;

use serde::{Deserialize, Serialize};

/// The stable machine code for a text-kernel refusal.
///
/// These strings cross the process boundary. Renaming one is a protocol change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextErrorCode {
    /// The input was not valid UTF-8 and lossy decoding was not permitted.
    InvalidUtf8,
    /// A byte offset did not land on a UTF-8 character boundary.
    NotCharBoundary,
    /// A line or column index addressed past the end of the document.
    OutOfRange,
    /// A unified diff could not be parsed.
    MalformedDiff,
    /// A hunk's context did not match the target at the stated location.
    ContextMismatch,
    /// The search string was not found where the operation required it.
    NoMatch,
    /// The search string matched more times than the operation permits.
    AmbiguousMatch,
    /// The search string was too short to be safely unique.
    NeedleTooShort,
    /// A pattern (glob or regex) was syntactically invalid.
    MalformedPattern,
    /// A bounded resource limit was reached: size, iterations, or nesting.
    LimitExceeded,
    /// Two edits in one batch touch overlapping regions.
    OverlappingEdits,
    /// The document changed underneath a previously computed plan.
    StaleBaseline,
}

impl TextErrorCode {
    /// The wire spelling, identical to the serde representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidUtf8 => "invalid_utf8",
            Self::NotCharBoundary => "not_char_boundary",
            Self::OutOfRange => "out_of_range",
            Self::MalformedDiff => "malformed_diff",
            Self::ContextMismatch => "context_mismatch",
            Self::NoMatch => "no_match",
            Self::AmbiguousMatch => "ambiguous_match",
            Self::NeedleTooShort => "needle_too_short",
            Self::MalformedPattern => "malformed_pattern",
            Self::LimitExceeded => "limit_exceeded",
            Self::OverlappingEdits => "overlapping_edits",
            Self::StaleBaseline => "stale_baseline",
        }
    }
}

impl fmt::Display for TextErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A refusal with enough structure for a caller to react, and enough detail for
/// a human to debug, without ever requiring the caller to parse prose.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextError {
    pub code: TextErrorCode,
    /// Human-readable detail. Never parsed by callers.
    pub detail: String,
    /// Byte offset in the subject document, when the failure has a location.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<usize>,
    /// 1-based line number in the subject document, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
}

impl TextError {
    pub fn new(code: TextErrorCode, detail: impl Into<String>) -> Self {
        Self { code, detail: detail.into(), offset: None, line: None }
    }

    pub fn at_offset(mut self, offset: usize) -> Self {
        self.offset = Some(offset);
        self
    }

    pub fn at_line(mut self, line: usize) -> Self {
        self.line = Some(line);
        self
    }

    pub fn invalid_utf8(detail: impl Into<String>) -> Self {
        Self::new(TextErrorCode::InvalidUtf8, detail)
    }

    pub fn out_of_range(detail: impl Into<String>) -> Self {
        Self::new(TextErrorCode::OutOfRange, detail)
    }

    pub fn malformed_diff(detail: impl Into<String>) -> Self {
        Self::new(TextErrorCode::MalformedDiff, detail)
    }

    pub fn context_mismatch(detail: impl Into<String>) -> Self {
        Self::new(TextErrorCode::ContextMismatch, detail)
    }

    pub fn no_match(detail: impl Into<String>) -> Self {
        Self::new(TextErrorCode::NoMatch, detail)
    }

    pub fn ambiguous_match(detail: impl Into<String>) -> Self {
        Self::new(TextErrorCode::AmbiguousMatch, detail)
    }

    pub fn malformed_pattern(detail: impl Into<String>) -> Self {
        Self::new(TextErrorCode::MalformedPattern, detail)
    }

    pub fn limit_exceeded(detail: impl Into<String>) -> Self {
        Self::new(TextErrorCode::LimitExceeded, detail)
    }
}

impl fmt::Display for TextError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)?;
        if let Some(line) = self.line {
            write!(f, " (line {line})")?;
        } else if let Some(offset) = self.offset {
            write!(f, " (offset {offset})")?;
        }
        Ok(())
    }
}

impl std::error::Error for TextError {}

/// The crate's result alias.
pub type TextResult<T> = Result<T, TextError>;

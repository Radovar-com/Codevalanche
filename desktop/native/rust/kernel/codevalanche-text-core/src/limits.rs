//! The bounded-resource envelope every operation in this crate runs inside.

use serde::{Deserialize, Serialize};

use crate::error::{TextError, TextResult};

/// Resource bounds for text operations.
///
/// A limit is not a suggestion: when one is reached the operation fails with
/// [`crate::TextErrorCode::LimitExceeded`] rather than degrading silently.
/// Callers that want a best-effort answer ask for it through the operation's
/// own options, never by raising a limit until the failure stops happening.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextLimits {
    /// Largest document, in bytes, that any operation will accept.
    pub max_document_bytes: usize,
    /// Largest number of lines a document may have.
    pub max_lines: usize,
    /// Largest single line, in bytes. Minified bundles are the reason this
    /// exists: a 40 MiB single line defeats every line-oriented algorithm.
    pub max_line_bytes: usize,
    /// Upper bound on the Myers edit-script search space (`D` in O(ND)).
    /// Beyond it the differ falls back to a whole-file replace rather than
    /// spending unbounded time proving a minimal script exists.
    pub max_diff_edit_distance: usize,
    /// Largest number of hunks a single unified diff may carry.
    pub max_hunks: usize,
    /// Largest number of matches a search will enumerate before refusing.
    pub max_matches: usize,
    /// Largest pattern, in bytes, accepted by the glob and regex compilers.
    pub max_pattern_bytes: usize,
    /// Upper bound on regex program steps per input byte. Bounds total work to
    /// `steps_per_byte * input_len`, which is what makes the matcher immune to
    /// catastrophic-backtracking inputs.
    pub max_regex_steps_per_byte: usize,
}

impl TextLimits {
    /// The limits the product ships with.
    ///
    /// Chosen so that every legitimate source file in a Codevalanche workspace fits
    /// comfortably, and a hostile or accidental giant is refused early with a
    /// typed error instead of exhausting the host.
    pub const DEFAULT: Self = Self {
        max_document_bytes: 64 * 1024 * 1024,
        max_lines: 4_000_000,
        max_line_bytes: 8 * 1024 * 1024,
        max_diff_edit_distance: 100_000,
        max_hunks: 20_000,
        max_matches: 100_000,
        max_pattern_bytes: 8 * 1024,
        max_regex_steps_per_byte: 64,
    };

    /// A deliberately tiny envelope for tests that need to prove a limit is
    /// enforced rather than merely declared.
    pub const TINY: Self = Self {
        max_document_bytes: 4096,
        max_lines: 256,
        max_line_bytes: 1024,
        max_diff_edit_distance: 64,
        max_hunks: 8,
        max_matches: 16,
        max_pattern_bytes: 64,
        max_regex_steps_per_byte: 8,
    };

    /// Refuses a document that exceeds the byte budget.
    pub fn check_document(&self, bytes: usize) -> TextResult<()> {
        if bytes > self.max_document_bytes {
            return Err(TextError::limit_exceeded(format!(
                "document is {bytes} bytes, limit is {}",
                self.max_document_bytes
            )));
        }
        Ok(())
    }

    /// Refuses a line count above the budget.
    pub fn check_lines(&self, lines: usize) -> TextResult<()> {
        if lines > self.max_lines {
            return Err(TextError::limit_exceeded(format!(
                "document has {lines} lines, limit is {}",
                self.max_lines
            )));
        }
        Ok(())
    }

    /// Refuses a single line above the byte budget.
    pub fn check_line_bytes(&self, bytes: usize, line: usize) -> TextResult<()> {
        if bytes > self.max_line_bytes {
            return Err(TextError::limit_exceeded(format!(
                "line {line} is {bytes} bytes, limit is {}",
                self.max_line_bytes
            ))
            .at_line(line + 1));
        }
        Ok(())
    }

    /// Refuses a pattern above the byte budget.
    pub fn check_pattern(&self, bytes: usize) -> TextResult<()> {
        if bytes > self.max_pattern_bytes {
            return Err(TextError::limit_exceeded(format!(
                "pattern is {bytes} bytes, limit is {}",
                self.max_pattern_bytes
            )));
        }
        Ok(())
    }

    /// The total regex step budget for a subject of `input_len` bytes.
    pub const fn regex_step_budget(&self, input_len: usize) -> usize {
        // The `+ 1` keeps an empty subject from getting a zero budget, which
        // would make every empty-input match report a budget exhaustion.
        self.max_regex_steps_per_byte.saturating_mul(input_len + 1)
    }
}

impl Default for TextLimits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

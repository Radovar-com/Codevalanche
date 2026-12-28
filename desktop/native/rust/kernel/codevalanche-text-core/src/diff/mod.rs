//! Line-oriented diffing, hunk grouping, unified-diff serialization, and
//! bounded hunk application.
//!
//! The pipeline is deliberately four separate stages, because each one is a
//! different kind of failure:
//!
//! 1. [`myers`] / [`patience`] produce an *edit script* — a minimal (or
//!    minimal-enough) sequence of [`DiffOp`]s. This stage cannot fail on
//!    content; it can only exhaust its edit-distance budget.
//! 2. [`hunk`] groups the script into reviewable [`Hunk`]s with context.
//! 3. [`unified`] serializes hunks to the textual unified format and parses
//!    that format back. Parsing is where malformed input is rejected.
//! 4. [`apply`] applies hunks to a target, which is where *context mismatch*
//!    lives — the only stage that can discover the world moved.
//!
//! Keeping them apart is what makes a patch-application failure diagnosable:
//! the caller learns whether the diff was malformed or the file had changed,
//! and those two need opposite responses.

pub mod apply;
pub mod hunk;
pub mod myers;
pub mod patience;
pub mod unified;

use serde::{Deserialize, Serialize};

pub use apply::{apply_hunks, apply_unified_diff, ApplyOptions, ApplyOutcome, HunkApplication};
pub use hunk::{group_hunks, Hunk, HunkLine, HunkLineKind};
pub use myers::{diff_lines, diff_lines_with};
pub use patience::diff_lines_patience;
pub use unified::{format_unified_diff, parse_unified_diff, FileHeader, UnifiedDiff};

/// One step of an edit script over line indices.
///
/// `Equal` is retained rather than implied: a consumer that groups hunks needs
/// to know how much unchanged material separates two changes, and recovering
/// that by subtraction is exactly the kind of arithmetic that produces
/// off-by-one patches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DiffOp {
    /// `count` lines are identical, starting at `old` in the old document and
    /// `new` in the new one.
    Equal { old: usize, new: usize, count: usize },
    /// `count` lines starting at `old` exist only in the old document.
    Delete { old: usize, count: usize },
    /// `count` lines starting at `new` exist only in the new document.
    Insert { new: usize, count: usize },
}

impl DiffOp {
    /// Lines consumed from the old document.
    #[inline]
    pub const fn old_len(&self) -> usize {
        match self {
            Self::Equal { count, .. } | Self::Delete { count, .. } => *count,
            Self::Insert { .. } => 0,
        }
    }

    /// Lines consumed from the new document.
    #[inline]
    pub const fn new_len(&self) -> usize {
        match self {
            Self::Equal { count, .. } | Self::Insert { count, .. } => *count,
            Self::Delete { .. } => 0,
        }
    }

    #[inline]
    pub const fn is_equal(&self) -> bool {
        matches!(self, Self::Equal { .. })
    }
}

/// How a diff should treat material the algorithm may legitimately ignore.
/// Internal to the kernel: the wire twin is the host API's `WireDiffPresentation`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiffOptions {
    /// Number of unchanged lines kept on each side of a change.
    pub context_lines: usize,
    /// Compare lines with trailing whitespace stripped.
    pub ignore_trailing_whitespace: bool,
    /// Compare lines with all whitespace runs collapsed to a single space.
    pub ignore_whitespace_runs: bool,
    /// Compare lines case-insensitively (ASCII case folding only).
    pub ignore_ascii_case: bool,
    /// Use the patience heuristic instead of plain Myers. Patience produces
    /// hunks a human recognizes when large blocks move; Myers produces the
    /// shortest script. Neither is "correct" — they answer different questions.
    pub patience: bool,
}

impl DiffOptions {
    pub const DEFAULT: Self = Self {
        context_lines: 3,
        ignore_trailing_whitespace: false,
        ignore_whitespace_runs: false,
        ignore_ascii_case: false,
        patience: false,
    };
}

impl Default for DiffOptions {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// The comparison key a diff uses for one line, derived from [`DiffOptions`].
///
/// Materializing the key once per line — rather than normalizing inside the
/// inner comparison loop — is what keeps an O(ND) diff from becoming O(ND·L).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LineKey(pub String);

impl LineKey {
    /// Builds the comparison key for `line` under `options`.
    pub fn build(line: &str, options: &DiffOptions) -> Self {
        let mut key = line.to_owned();
        if options.ignore_whitespace_runs {
            let mut collapsed = String::with_capacity(key.len());
            let mut in_space = false;
            for ch in key.chars() {
                if ch.is_whitespace() {
                    if !in_space {
                        collapsed.push(' ');
                        in_space = true;
                    }
                } else {
                    collapsed.push(ch);
                    in_space = false;
                }
            }
            key = collapsed;
        }
        if options.ignore_trailing_whitespace {
            key = key.trim_end().to_owned();
        }
        if options.ignore_ascii_case {
            key = key.to_ascii_lowercase();
        }
        Self(key)
    }

    /// Builds keys for a whole document in one pass.
    pub fn build_all(lines: &[&str], options: &DiffOptions) -> Vec<Self> {
        lines.iter().map(|line| Self::build(line, options)).collect()
    }
}

/// Summary counts for an edit script, used by receipts and status reporting.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffStats {
    pub equal_lines: usize,
    pub inserted_lines: usize,
    pub deleted_lines: usize,
    /// True when the differ hit its edit-distance budget and fell back to a
    /// whole-file replacement instead of a minimal script.
    pub degraded: bool,
}

impl DiffStats {
    pub fn from_ops(ops: &[DiffOp]) -> Self {
        let mut stats = Self::default();
        for op in ops {
            match op {
                DiffOp::Equal { count, .. } => stats.equal_lines += count,
                DiffOp::Insert { count, .. } => stats.inserted_lines += count,
                DiffOp::Delete { count, .. } => stats.deleted_lines += count,
            }
        }
        stats
    }

    #[inline]
    pub const fn changed_lines(&self) -> usize {
        self.inserted_lines + self.deleted_lines
    }

    #[inline]
    pub const fn is_identical(&self) -> bool {
        self.inserted_lines == 0 && self.deleted_lines == 0
    }
}

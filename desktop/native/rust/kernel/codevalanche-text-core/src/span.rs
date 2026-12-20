//! Addressing types shared by every module in the crate.
//!
//! Two coordinate systems exist and they are never mixed implicitly:
//!
//! * [`ByteSpan`] addresses raw UTF-8 byte offsets. It is what the mutation
//!   kernel applies and what hashes are taken over.
//! * [`LineSpan`] addresses whole lines by 0-based index. It is what diffs and
//!   hunks speak, because a diff that speaks bytes cannot be reviewed.
//!
//! [`Position`] carries a human coordinate (1-based line, 1-based UTF-8
//! character column) purely for reporting; nothing in this crate consumes it as
//! an input to a mutation.

use std::cmp::Ordering;
use std::fmt;

use serde::{Deserialize, Serialize};

/// A half-open range of byte offsets, `[start, end)`.
///
/// Both endpoints must land on UTF-8 character boundaries of the document the
/// span addresses; the constructors that build spans from a document enforce
/// that, and the mutation kernel re-checks before it writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteSpan {
    pub start: usize,
    pub end: usize,
}

impl ByteSpan {
    pub const EMPTY: Self = Self { start: 0, end: 0 };

    #[inline]
    pub const fn new(start: usize, end: usize) -> Self {
        Self { start, end }
    }

    /// An empty span positioned at `offset`, which is how an insertion is
    /// expressed: nothing is removed, something is put in its place.
    #[inline]
    pub const fn empty_at(offset: usize) -> Self {
        Self { start: offset, end: offset }
    }

    #[inline]
    pub const fn len(&self) -> usize {
        self.end.saturating_sub(self.start)
    }

    #[inline]
    pub const fn is_empty(&self) -> bool {
        self.end <= self.start
    }

    /// True when the two spans share at least one byte. Two empty spans at the
    /// same offset do NOT overlap: two insertions at one point are orderable,
    /// not conflicting.
    #[inline]
    pub const fn overlaps(&self, other: &Self) -> bool {
        self.start < other.end && other.start < self.end
    }

    /// True when `other` is entirely inside `self`.
    #[inline]
    pub const fn contains_span(&self, other: &Self) -> bool {
        other.start >= self.start && other.end <= self.end
    }

    #[inline]
    pub const fn contains_offset(&self, offset: usize) -> bool {
        offset >= self.start && offset < self.end
    }

    /// Shifts the span by a signed delta, saturating at zero.
    #[inline]
    pub fn shifted(&self, delta: isize) -> Self {
        let shift = |value: usize| -> usize {
            if delta >= 0 {
                value.saturating_add(delta as usize)
            } else {
                value.saturating_sub(delta.unsigned_abs())
            }
        };
        Self { start: shift(self.start), end: shift(self.end) }
    }

    /// Borrows the addressed slice, or `None` when the span is out of bounds or
    /// straddles a character boundary.
    pub fn slice<'a>(&self, text: &'a str) -> Option<&'a str> {
        if self.end > text.len() || self.start > self.end {
            return None;
        }
        if !text.is_char_boundary(self.start) || !text.is_char_boundary(self.end) {
            return None;
        }
        Some(&text[self.start..self.end])
    }
}

impl PartialOrd for ByteSpan {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for ByteSpan {
    fn cmp(&self, other: &Self) -> Ordering {
        self.start.cmp(&other.start).then(self.end.cmp(&other.end))
    }
}

impl fmt::Display for ByteSpan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}, {})", self.start, self.end)
    }
}

/// A half-open range of 0-based line indices, `[start, end)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineSpan {
    pub start: usize,
    pub end: usize,
}

impl LineSpan {
    #[inline]
    pub const fn new(start: usize, end: usize) -> Self {
        Self { start, end }
    }

    #[inline]
    pub const fn empty_at(line: usize) -> Self {
        Self { start: line, end: line }
    }

    #[inline]
    pub const fn len(&self) -> usize {
        self.end.saturating_sub(self.start)
    }

    #[inline]
    pub const fn is_empty(&self) -> bool {
        self.end <= self.start
    }

    #[inline]
    pub const fn overlaps(&self, other: &Self) -> bool {
        self.start < other.end && other.start < self.end
    }

    /// The 1-based inclusive range humans and unified diffs use.
    /// An empty span renders as `(line, 0)`, matching `diff`'s convention for
    /// a pure insertion.
    #[inline]
    pub const fn to_one_based(&self) -> (usize, usize) {
        if self.is_empty() {
            (self.start, 0)
        } else {
            (self.start + 1, self.len())
        }
    }
}

impl PartialOrd for LineSpan {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for LineSpan {
    fn cmp(&self, other: &Self) -> Ordering {
        self.start.cmp(&other.start).then(self.end.cmp(&other.end))
    }
}

impl fmt::Display for LineSpan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "L[{}, {})", self.start, self.end)
    }
}

/// A human coordinate: 1-based line, 1-based character column, plus the raw
/// byte offset it was derived from.
///
/// `column` counts Unicode scalar values, not bytes and not grapheme clusters.
/// That choice is pinned by tests because editors disagree, and a coordinate
/// whose definition drifts silently is worse than one that is merely
/// approximate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Position {
    pub line: usize,
    pub column: usize,
    pub offset: usize,
}

impl Position {
    #[inline]
    pub const fn new(line: usize, column: usize, offset: usize) -> Self {
        Self { line, column, offset }
    }

    pub const START: Self = Self { line: 1, column: 1, offset: 0 };
}

impl fmt::Display for Position {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.line, self.column)
    }
}

impl PartialOrd for Position {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Position {
    fn cmp(&self, other: &Self) -> Ordering {
        self.offset.cmp(&other.offset)
    }
}

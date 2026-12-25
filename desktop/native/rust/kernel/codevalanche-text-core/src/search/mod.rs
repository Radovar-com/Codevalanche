//! Bounded matching: literal needles, glob patterns, and a step-bounded regex
//! engine.
//!
//! Every matcher in this module answers the same question — "where does this
//! pattern occur in this text?" — under a step budget derived from
//! [`crate::TextLimits`]. The budget is the point. A workspace agent can be
//! induced to search for an adversarial pattern, and a matcher that can be made
//! to run for an hour on a 4 KiB file is a denial-of-service primitive handed
//! to whoever writes the prompt.
//!
//! * [`literal`] — exact byte-sequence search, plus ASCII-case-insensitive and
//!   whitespace-insensitive variants used by patch anchoring.
//! * [`glob`] — path globbing with `*`, `**`, `?`, and `[...]` classes,
//!   compiled to a linear matcher with no backtracking blowup.
//! * [`regex`] — a Thompson-construction NFA simulation. Linear in input
//!   length by construction; no capture-group backtracking, no lookaround.

pub use codevalanche_text_glob::glob;
pub mod literal;
pub mod regex;

use serde::{Deserialize, Serialize};

pub use glob::{compile_glob, Glob, GlobOptions};
pub use literal::{find_all, find_all_with, find_all_with_filter, find_first, find_last, MatchCase, SearchOptions};
pub use regex::{compile_regex, Regex, RegexOptions};

use crate::span::ByteSpan;

/// One match: where it is and, for regexes, what its groups captured.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Match {
    /// The matched region of the subject.
    pub span: ByteSpan,
    /// Capture groups by index; index 0 mirrors `span`. Absent groups are
    /// `None`. Literal and glob matchers always produce a single element.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub groups: Vec<Option<ByteSpan>>,
}

impl Match {
    #[inline]
    pub fn at(span: ByteSpan) -> Self {
        Self { span, groups: vec![Some(span)] }
    }

    /// Borrows the matched text out of the subject it was found in.
    pub fn text<'a>(&self, subject: &'a str) -> Option<&'a str> {
        self.span.slice(subject)
    }

    /// Borrows capture group `index`, where 0 is the whole match.
    pub fn group<'a>(&self, index: usize, subject: &'a str) -> Option<&'a str> {
        self.groups.get(index).copied().flatten().and_then(|span| span.slice(subject))
    }
}

/// Why a bounded matcher stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchTermination {
    /// The matcher examined the whole subject.
    Exhausted,
    /// The caller's match cap was reached; more matches may exist.
    MatchCapReached,
    /// The step budget was reached; the answer is incomplete.
    StepBudgetReached,
}

/// The result of a bounded scan: the matches found and why scanning stopped.
///
/// Callers must branch on [`MatchTermination`]. Treating a truncated scan as a
/// complete one is how "replace all occurrences" silently leaves some behind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scan {
    pub matches: Vec<Match>,
    pub termination: MatchTermination,
    /// Steps consumed, for budget accounting and tests that prove the bound.
    pub steps: usize,
}

impl Scan {
    #[inline]
    pub fn is_complete(&self) -> bool {
        matches!(self.termination, MatchTermination::Exhausted)
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.matches.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.matches.is_empty()
    }
}

//! Bounded-resource envelope for indexing.

use serde::{Deserialize, Serialize};

use crate::error::{IndexError, IndexResult};

/// Resource bounds for walking, cataloging, and querying.
///
/// A workspace is user-supplied and can contain a `node_modules` with a quarter
/// of a million files, a symlink loop, or a 2 GB log. Each bound below is the
/// answer to one of those, and reaching one is a typed refusal the caller can
/// render — never a hang.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexLimits {
    /// Largest number of entries a single walk will visit.
    pub max_entries: usize,
    /// Deepest directory nesting a walk will descend.
    pub max_depth: usize,
    /// Largest file, in bytes, that will be read for content indexing.
    /// Larger files are cataloged by identity but not by content.
    pub max_indexed_file_bytes: u64,
    /// Total bytes one indexing pass will read.
    pub max_pass_bytes: u64,
    /// Largest number of symbols extracted from one file.
    pub max_symbols_per_file: usize,
    /// Largest number of dependency edges from one file.
    pub max_edges_per_file: usize,
    /// Largest number of matches one multi-file search returns.
    pub max_search_matches: usize,
    /// Largest number of matches returned per file.
    pub max_matches_per_file: usize,
    /// Largest number of ignore rules in one rule set.
    pub max_ignore_rules: usize,
    /// Largest memo cache, in entries.
    pub max_cache_entries: usize,
    /// Largest memo cache payload, in bytes.
    pub max_cache_bytes: u64,
    /// Largest persisted index, in bytes.
    pub max_persisted_bytes: u64,
}

impl IndexLimits {
    /// The limits the product ships with.
    ///
    /// `max_search_matches` and `max_matches_per_file` mirror the incumbent
    /// TypeScript search deliberately, so a migrated search returns the same
    /// truncation behaviour rather than a subtly different one.
    pub const DEFAULT: Self = Self {
        max_entries: 500_000,
        max_depth: 64,
        max_indexed_file_bytes: 4 * 1024 * 1024,
        max_pass_bytes: 4 * 1024 * 1024 * 1024,
        max_symbols_per_file: 4096,
        max_edges_per_file: 2048,
        max_search_matches: 500,
        max_matches_per_file: 50,
        max_ignore_rules: 4096,
        max_cache_entries: 50_000,
        max_cache_bytes: 512 * 1024 * 1024,
        max_persisted_bytes: 512 * 1024 * 1024,
    };

    /// A tiny envelope so tests can prove a limit is enforced.
    pub const TINY: Self = Self {
        max_entries: 32,
        max_depth: 3,
        max_indexed_file_bytes: 4096,
        max_pass_bytes: 64 * 1024,
        max_symbols_per_file: 8,
        max_edges_per_file: 8,
        max_search_matches: 10,
        max_matches_per_file: 3,
        max_ignore_rules: 8,
        max_cache_entries: 4,
        max_cache_bytes: 4096,
        max_persisted_bytes: 16 * 1024,
    };

    pub fn check_entries(&self, entries: usize) -> IndexResult<()> {
        if entries > self.max_entries {
            return Err(IndexError::limit_exceeded(format!(
                "walk reached {entries} entries, limit is {}",
                self.max_entries
            )));
        }
        Ok(())
    }

    pub fn check_depth(&self, depth: usize) -> IndexResult<()> {
        if depth > self.max_depth {
            return Err(IndexError::limit_exceeded(format!(
                "walk reached depth {depth}, limit is {}",
                self.max_depth
            )));
        }
        Ok(())
    }

    pub fn check_pass_bytes(&self, bytes: u64) -> IndexResult<()> {
        if bytes > self.max_pass_bytes {
            return Err(IndexError::limit_exceeded(format!(
                "pass read {bytes} bytes, limit is {}",
                self.max_pass_bytes
            )));
        }
        Ok(())
    }

    /// True when a file is small enough to have its content indexed. A file
    /// over the bound is still cataloged: knowing it exists and changed is
    /// useful even when reading it is not affordable.
    #[inline]
    pub const fn indexes_content(&self, bytes: u64) -> bool {
        bytes <= self.max_indexed_file_bytes
    }
}

impl Default for IndexLimits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

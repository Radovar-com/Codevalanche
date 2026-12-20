//! Bounded-resource envelope for durable writes.

use serde::{Deserialize, Serialize};

use crate::error::{FsError, FsResult};

/// Resource bounds for a transaction and its journal.
///
/// These are not tuning knobs. Each one closes a specific way a caller — an
/// agent, a corrupted journal, or a hostile workspace — could turn a bounded
/// operation into an unbounded one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsLimits {
    /// Largest single file, in bytes, that may be staged or backed up.
    pub max_file_bytes: u64,
    /// Largest total payload across one transaction.
    pub max_transaction_bytes: u64,
    /// Largest number of operations in one transaction.
    pub max_transaction_ops: usize,
    /// Largest single journal record, in bytes.
    pub max_journal_record_bytes: usize,
    /// Size at which the journal rotates to a new segment.
    pub max_journal_segment_bytes: u64,
    /// Number of retained rotated segments before the oldest is pruned.
    pub max_journal_segments: usize,
    /// Deepest directory nesting a recursive walk will descend.
    pub max_directory_depth: usize,
    /// Largest number of entries a single recursive operation will touch.
    pub max_walk_entries: usize,
    /// Milliseconds a lock acquisition will wait before returning `LockBusy`.
    pub lock_wait_ms: u64,
    /// Age, in milliseconds, after which a lock held by a process that no
    /// longer exists is considered abandoned and may be reclaimed.
    pub lock_stale_ms: u64,
    /// Bytes of blob store retained before the oldest unreferenced pre-images
    /// are pruned.
    pub max_blob_store_bytes: u64,
}

impl FsLimits {
    /// The limits the product ships with.
    pub const DEFAULT: Self = Self {
        max_file_bytes: 256 * 1024 * 1024,
        max_transaction_bytes: 1024 * 1024 * 1024,
        max_transaction_ops: 4096,
        max_journal_record_bytes: 4 * 1024 * 1024,
        max_journal_segment_bytes: 64 * 1024 * 1024,
        max_journal_segments: 8,
        max_directory_depth: 64,
        max_walk_entries: 200_000,
        lock_wait_ms: 10_000,
        lock_stale_ms: 120_000,
        max_blob_store_bytes: 2 * 1024 * 1024 * 1024,
    };

    /// A tiny envelope so tests can prove a limit is enforced rather than
    /// merely declared.
    pub const TINY: Self = Self {
        max_file_bytes: 64 * 1024,
        max_transaction_bytes: 256 * 1024,
        max_transaction_ops: 8,
        max_journal_record_bytes: 4096,
        max_journal_segment_bytes: 16 * 1024,
        max_journal_segments: 2,
        max_directory_depth: 4,
        max_walk_entries: 64,
        lock_wait_ms: 250,
        lock_stale_ms: 1000,
        max_blob_store_bytes: 128 * 1024,
    };

    pub fn check_file_bytes(&self, bytes: u64) -> FsResult<()> {
        if bytes > self.max_file_bytes {
            return Err(FsError::limit_exceeded(format!(
                "file is {bytes} bytes, limit is {}",
                self.max_file_bytes
            )));
        }
        Ok(())
    }

    pub fn check_transaction_bytes(&self, bytes: u64) -> FsResult<()> {
        if bytes > self.max_transaction_bytes {
            return Err(FsError::limit_exceeded(format!(
                "transaction payload is {bytes} bytes, limit is {}",
                self.max_transaction_bytes
            )));
        }
        Ok(())
    }

    pub fn check_op_count(&self, ops: usize) -> FsResult<()> {
        if ops > self.max_transaction_ops {
            return Err(FsError::limit_exceeded(format!(
                "transaction has {ops} operations, limit is {}",
                self.max_transaction_ops
            )));
        }
        Ok(())
    }

    pub fn check_depth(&self, depth: usize) -> FsResult<()> {
        if depth > self.max_directory_depth {
            return Err(FsError::limit_exceeded(format!(
                "directory depth {depth} exceeds limit {}",
                self.max_directory_depth
            )));
        }
        Ok(())
    }
}

impl Default for FsLimits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

//! # codevalanche-fs-journal
//!
//! The durable-write kernel: the mechanism that lets Codevalanche change a set of
//! files and be able to say, afterwards and after a crash, exactly what
//! happened.
//!
//! ## The problem this exists for
//!
//! An agent edits eleven files. The process is killed after the seventh. What
//! is on disk? Without a journal the honest answer is "some prefix, maybe a
//! partial file, we cannot tell" — and the product's only recovery is to ask
//! the user to look. That is the failure mode this crate removes.
//!
//! ## The guarantee
//!
//! A [`txn::Transaction`] is all-or-nothing across a process crash, a power
//! loss, or an OS-level kill:
//!
//! * every replacement is staged in full and `fsync`ed before any visible name
//!   changes, so a torn write is never observable;
//! * the pre-image of every touched path is captured in a content-addressed
//!   [`blobs`] store before the first mutation, so undo never depends on the
//!   file it is undoing;
//! * the [`journal`] records intent before the act and completion after it, in
//!   CRC-framed append-only records, so [`recovery`] can always classify a
//!   transaction as never-started, complete, or in-flight;
//! * an in-flight transaction found at startup is rolled back from its blobs,
//!   and only a transaction whose commit record is durable is rolled forward.
//!
//! ## What this crate deliberately does not do
//!
//! It has no opinion about *whether* a write is allowed. Containment,
//! permission grants, and workspace policy live above it — this crate executes
//! a decision that was already made, and refuses only on physical and
//! integrity grounds. Mixing the two is how an authority check ends up
//! bypassable through a second code path.

#![forbid(unsafe_code)]

pub use codevalanche_fs_atomic::{
    atomic, error, io_scope, limits, lock, meta, paths, process_start, sweep,
};
use codevalanche_fs_atomic::journal_support as capability;

pub mod blobs;
pub mod journal;
pub mod ops;
pub mod recovery;
pub mod txn;
pub mod turn;
mod turn_tree;

pub use error::{FsError, FsErrorCode, FsResult};
pub use limits::FsLimits;
pub use meta::{FileKind, FileMeta};
pub use ops::{FileOp, OpOutcome, TransactionId, TransactionPlan};
pub use paths::{join_within, validate_within, SafeRelPath};
pub use txn::{Transaction, TransactionReceipt, TransactionState};

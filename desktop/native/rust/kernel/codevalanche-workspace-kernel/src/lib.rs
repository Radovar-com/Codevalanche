//! # codevalanche-workspace-kernel
//!
//! The workspace mutation authority: the mechanism that turns an approved edit
//! intent into a durable, reviewable, reversible change on disk.
//!
//! ## The boundary this crate defends
//!
//! TypeScript decides **what** should change and **whether the user allowed
//! it**. This crate decides nothing of the kind. It receives:
//!
//! * a [`policy::PathPolicy`] — the product's protected-path rules, expressed
//!   as versioned *data*, never as code compiled in here;
//! * an [`intent::MutationBatch`] — the edits, already authorized upstream;
//!
//! and it produces a plan, refuses it or executes it, and returns a receipt
//! that says exactly what happened. The rule is one sentence: **policy enters
//! Rust as versioned data; Rust executes the stable mechanism.** A kernel that
//! carries its own copy of the product's protected-path list is a kernel that
//! drifts from the product's actual policy the first time someone edits only
//! one of the two.
//!
//! ## What it guarantees
//!
//! * An edit whose anchor is not unique is **refused**, not guessed. The single
//!   most destructive thing an agent can do to a file it cannot see is replace
//!   the first of four identical fragments.
//! * A batch is all-or-nothing. Partial application is not an outcome; see
//!   [`codevalanche_fs_journal::txn`].
//! * Every applied batch produces a [`receipt::MutationReceipt`] carrying the
//!   before and after digests of every touched path, chained so a sequence of
//!   receipts cannot be silently reordered or have one removed.
//! * Every refusal is a typed code with the evidence attached, so the cockpit
//!   can render *why* rather than "patch failed".
//!
//! ## What this crate does NOT own
//!
//! Walking the tree and searching across files belong to [`codevalanche_index_core`],
//! which already does both under its own bounds. A second walker here would be
//! a second place to get ignore semantics wrong, and the two would drift.

#![forbid(unsafe_code)]

pub mod apply;
mod canonical;
pub mod error;
pub mod intent;
pub mod patch;
pub mod policy;
pub mod receipt;
pub mod relocate;

pub use error::{WorkspaceError, WorkspaceErrorCode, WorkspaceResult};
pub use intent::{EditIntent, MutationBatch, MutationPlan, PlannedEdit};
pub use policy::{PathPolicy, PolicyDecision, PolicyRule, PolicyVerdict};
pub use receipt::{MutationReceipt, PathReceipt};

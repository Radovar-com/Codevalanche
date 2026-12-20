//! # codevalanche-index-core
//!
//! Knowing what is in the workspace, cheaply and repeatedly.
//!
//! Every agent turn asks the same questions: which files exist, which of them
//! changed, where is this symbol defined, what imports what, where does this
//! string occur. Answering them by re-walking and re-reading the tree is what
//! makes a large workspace feel slow, and answering them from a cache that
//! cannot tell when it is stale is what makes a fast product wrong.
//!
//! This crate answers them from an incremental catalog: a walk bounded by
//! ignore rules, a per-file identity that distinguishes "same path" from "same
//! content", and derived indexes that are invalidated by the identity rather
//! than by a timer.
//!
//! ## The staleness rule
//!
//! A cached answer is served only when every input it was derived from still
//! has the identity it had when the answer was computed. Not "probably still",
//! not "within the TTL" — a timestamp-based cache in a coding agent produces an
//! edit applied to a file the agent believes has different content, and that is
//! the class of bug this crate exists to make impossible. When the inputs
//! cannot be verified, the answer is recomputed.
//!
//! ## What stays in TypeScript
//!
//! Which files matter to a feature, what a symbol means to the product, how a
//! result is ranked for a human, and every language-specific nicety that
//! changes with the ecosystem. This crate extracts structure with bounded,
//! language-agnostic rules supplied as data; it does not host a compiler.

#![forbid(unsafe_code)]

pub mod cache;
pub mod candidates;
pub mod catalog;
pub mod conversation;
pub mod credential_policy;
pub mod deps;
pub mod error;
pub mod fold;
pub mod generated_dir;
pub mod grep;
pub mod ignore;
pub mod limits;
pub mod persist;
pub mod symbols;
pub mod walk;

pub use catalog::{Catalog, CatalogDelta, FileEntry, FileIdentity};
pub use error::{IndexError, IndexErrorCode, IndexResult};
pub use ignore::{IgnoreRules, IgnoreVerdict};
pub use limits::IndexLimits;

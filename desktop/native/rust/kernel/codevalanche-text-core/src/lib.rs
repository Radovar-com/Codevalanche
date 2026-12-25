//! # codevalanche-text-core
//!
//! The text mechanism kernel for Codevalanche's workspace authority.
//!
//! This crate owns the deterministic, portable half of every text mutation the
//! product performs: decoding a file into a form that survives a round trip,
//! addressing it by line and column, diffing two revisions, emitting and
//! parsing unified patches, applying hunks with bounded fuzz, finding a needle
//! that must be unique, and relocating an edit whose anchor has drifted.
//!
//! ## Why the algorithms are first-party
//!
//! Adopting a third-party diff, regex, or Unicode crate is a supply-chain
//! decision reserved to the owner. Rather than stall the transfer of authority
//! on that decision, the algorithms live here, in first-party Rust, depending
//! only on `serde` for wire shapes. Every one of them is bounded: no unbounded
//! recursion, no backtracking blowup, no allocation proportional to anything
//! but the input the caller already holds in memory.
//!
//! ## Determinism contract
//!
//! Given identical inputs and identical [`TextLimits`], every function in this
//! crate returns byte-identical output on every platform. That is what lets a
//! TypeScript harness grade a release Rust binary against recorded goldens.
//! Nothing here reads the clock, the environment, the filesystem, or a random
//! source.

#![forbid(unsafe_code)]

pub mod diff;
pub mod encoding;
pub use codevalanche_text_glob::{error, limits};
pub mod lines;
pub mod normalize;
pub mod patch_target;
pub mod replace;
pub mod search;
pub mod similarity;
pub mod span;

pub use error::{TextError, TextErrorCode, TextResult};
pub use limits::TextLimits;
pub use span::{ByteSpan, LineSpan, Position};

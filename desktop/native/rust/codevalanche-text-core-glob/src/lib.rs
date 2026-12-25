//! Bounded path matching shared by workspace snapshots and text search.
#![forbid(unsafe_code)]

// Keep the reviewed kernel sources at their stable locations. Only this
// crate compiles these modules. Text search re-exports them for its callers.
#[path = "../../kernel/codevalanche-text-core/src/error.rs"]
pub mod error;
#[path = "../../kernel/codevalanche-text-core/src/search/glob.rs"]
pub mod glob;
#[path = "../../kernel/codevalanche-text-core/src/limits.rs"]
pub mod limits;

pub use error::{TextError, TextErrorCode, TextResult};
pub use glob::{compile_glob, Glob, GlobOptions};
pub use limits::TextLimits;

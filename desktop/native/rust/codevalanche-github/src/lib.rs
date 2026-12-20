//! GitHub contracts used by Studio. Callers own credentials and workspace authority.
#![forbid(unsafe_code)]
pub mod activity;
pub mod args;
pub mod client;
pub mod error;
pub mod model;
pub mod source;
pub mod task;
pub mod watch;
pub use error::{GithubError, Result};
#[cfg(feature = "probe-cli")]
mod probe;
#[cfg(feature = "probe-cli")]
pub fn dispatch(input: &serde_json::Value) -> serde_json::Value {
    probe::dispatch(input)
}

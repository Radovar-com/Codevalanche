//! # codevalanche-host-api
//!
//! The versioned request/response vocabulary the TypeScript cockpit speaks to
//! the Rust kernels.
//!
//! ## Why this is a separate crate with its own types
//!
//! Every type here is a **wire DTO**, deliberately independent of the internal
//! types in `codevalanche-text-core`, `codevalanche-workspace-kernel`, and the rest. The
//! temptation is to serialize the internal types directly and save the
//! conversion; the reason not to is that it makes every internal refactor a
//! protocol break. A field renamed inside a kernel for clarity would silently
//! change the wire shape and break a client that was never consulted.
//!
//! The conversions live in the dispatcher, in one place, where a mismatch is a
//! compile error rather than a runtime surprise.
//!
//! ## Envelope discipline
//!
//! Every request carries an `id` the response echoes. Every response is either
//! `Ok` with a typed result or `Err` with a typed refusal — never a bare
//! string, and never a partial result presented as a whole one. Requests that
//! can return an unbounded amount of data carry an explicit cap and their
//! responses report whether the cap was reached.

#![forbid(unsafe_code)]

pub mod capability;
pub mod request;
pub mod response;

pub use capability::{required_capability, KernelCapability};
pub use request::{HostRequest, HostRequestFrame, RequestId};
pub use response::{HostResponse, ResponseEnvelope, WireError};

/// The version of this vocabulary.
///
/// Separate from the transport's `PROTOCOL_VERSION`: the framing can stay
/// stable while the request set grows, and a client that knows the framing but
/// not a request kind gets a typed `unknown_request` refusal rather than a
/// dropped session.
pub const HOST_API_VERSION: u32 = 1;

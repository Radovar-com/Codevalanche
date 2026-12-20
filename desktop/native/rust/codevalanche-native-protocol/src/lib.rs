//! codevalanche-native-protocol — the versioned wire contract between the TypeScript
//! product plane and any Codevalanche native host.
//!
//! Transport: NDJSON over stdio — one JSON object per line, UTF-8, bounded.
//! Posture (fail-closed by construction):
//!   - a frame longer than `MAX_FRAME_BYTES` is a typed FATAL, never a truncation;
//!   - a protocol-version mismatch is a typed FATAL, never a best-effort continue;
//!   - an unknown message type is a typed per-message error (the session survives,
//!     the message is refused — unknown is DENIED, not ignored);
//!   - capabilities are granted by explicit name; the empty list grants nothing, and
//!     every message is routed through [`session::authorize`] BEFORE it is acted on.
//!
//! The session engine itself lives in [`session`] so that every one of those refusals
//! is reachable by an in-process test over an arbitrary reader/writer — an invariant
//! whose only enforcement is `std::process::exit` cannot be unit-tested, and an
//! invariant that cannot be tested is decoration.

#![cfg_attr(not(test), deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::todo,
    clippy::undocumented_unsafe_blocks
))]
#![warn(clippy::indexing_slicing, clippy::cast_possible_truncation)]

use serde::{Deserialize, Serialize};

pub mod bulk;
pub mod session;

pub use bulk::{
    plan_transfer, BulkAck, BulkErrorCode, BulkFrame, BulkLimits, BulkOutcome, BulkReceiver,
    TransferId, BULK_PROTOCOL_VERSION, MAX_CHUNK_PAYLOAD_BYTES,
};
pub use session::{
    authorize, message_kind, read_frame, serve, Capability, CapabilityPolicy, CapabilitySet,
    FrameRead, HostConfig, MessageKind, SessionOutcome,
};

/// Version of this wire contract. Bump on ANY change to message shapes.
pub const PROTOCOL_VERSION: u32 = 1;

/// Hard upper bound for a single NDJSON frame (bytes, including the newline).
/// Chosen so a handshake/health/control plane can never balloon host memory;
/// bulk data planes get their own dedicated framing in a later protocol version.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// Messages the client (TypeScript plane) sends to the host.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    /// MUST be the first frame on the wire. Anything else first is a fatal.
    Hello {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        client: String,
    },
    Ping {
        id: u64,
    },
    Health {
        id: u64,
    },
    Shutdown {
        id: u64,
    },
}

/// Messages the host sends to the client.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostMessage {
    HelloAck {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        host: String,
        #[serde(rename = "hostVersion")]
        host_version: String,
        /// Explicit grants only. Empty = nothing is available.
        capabilities: Vec<String>,
        pid: u32,
    },
    Pong {
        id: u64,
    },
    HealthReport {
        id: u64,
        status: HealthStatus,
        #[serde(rename = "uptimeMs")]
        uptime_ms: u64,
    },
    ShutdownAck {
        id: u64,
    },
    /// Per-message refusal: the message was denied, the session survives.
    Error {
        code: ErrorCode,
        id: Option<u64>,
    },
    /// Session-terminal refusal: the host exits non-zero right after emitting it.
    Fatal {
        code: FatalCode,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    UnknownMessageType,
    MalformedFrame,
    /// The message is known and well-formed, but the host was never granted the
    /// capability it needs. Deny-by-default: absence of a grant is a refusal.
    CapabilityNotGranted,
    /// A second `hello` arrived on an already-established session. The session is
    /// not re-negotiated mid-flight; the frame is refused and the session survives.
    HandshakeAlreadyComplete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FatalCode {
    ProtocolVersionUnsupported,
    HandshakeRequired,
    FrameTooLarge,
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "tests fail immediately when valid protocol fixtures do not deserialize"
)]
mod tests {
    use super::*;

    #[test]
    fn hello_round_trips_with_camel_case_version_field() {
        let json = r#"{"type":"hello","protocolVersion":1,"client":"codevalanche-desktop"}"#;
        let msg: ClientMessage = serde_json::from_str(json).unwrap();
        match msg {
            ClientMessage::Hello {
                protocol_version,
                ref client,
            } => {
                assert_eq!(protocol_version, PROTOCOL_VERSION);
                assert_eq!(client, "codevalanche-desktop");
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn unknown_type_fails_to_parse_rather_than_defaulting() {
        let json = r#"{"type":"launch_model","id":1}"#;
        assert!(serde_json::from_str::<ClientMessage>(json).is_err());
    }

    #[test]
    fn fatal_codes_serialize_snake_case() {
        let out = serde_json::to_string(&HostMessage::Fatal {
            code: FatalCode::ProtocolVersionUnsupported,
        })
        .unwrap();
        assert!(out.contains("protocol_version_unsupported"), "{out}");
    }
}

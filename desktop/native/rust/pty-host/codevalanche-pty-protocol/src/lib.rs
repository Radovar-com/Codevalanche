//! codevalanche-pty-protocol — the versioned wire contract for Codevalanche's Rust PTY
//! host (owner decision 2026-08-06, adoption ladder Level 3, "PTY lifecycle").
//!
//! Style and posture deliberately mirror `codevalanche-native-protocol`: NDJSON over
//! stdio, one JSON object per line, UTF-8, bounded. This is a SEPARATE version
//! line because the PTY plane is the "bulk data plane" the Level-1 protocol
//! explicitly deferred ("bulk data planes get their own dedicated framing in a
//! later protocol version").
//!
//! Fail-closed by construction:
//!   - a frame longer than `MAX_FRAME_BYTES` is a typed FATAL, never a truncation;
//!   - a protocol-version mismatch is a typed FATAL, never a best-effort continue;
//!   - the first frame MUST be `Hello`; anything else is a typed FATAL;
//!   - an unknown/dead session is a typed per-message ERROR — refusal before the
//!     side effect, never a panic and never a write into a recycled handle;
//!   - capabilities are granted by explicit name; the empty list grants nothing.

#![warn(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_possible_truncation
)]

pub mod base64;

use serde::{Deserialize, Serialize};

/// Version of this wire contract. Bump on ANY change to message shapes.
///
/// v3 (2026-09-03) added `terminate` / `terminated`: the escalation a Ctrl+C
/// needs when the foreground command has decided to ignore its own console.
/// The bump is safe to make rather than to skip because the handshake is an
/// EXACT match and the host binary is rebuilt from its own workspace before
/// every suite that speaks to it (`tests/helpers/rustBuildOrFail.mts` deletes
/// the artifact first, precisely so a stale protocol cannot be spoken).
pub const PTY_PROTOCOL_VERSION: u32 = 3;

/// Hard upper bound for a single NDJSON frame (bytes, including the newline).
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// Hard upper bound on the raw PTY bytes carried by one `Output` frame. Chosen
/// so that even worst-case base64 expansion (4/3) plus the JSON envelope stays
/// comfortably inside `MAX_FRAME_BYTES` — the host can never emit a frame its
/// own reader would have to refuse.
pub const MAX_OUTPUT_CHUNK_BYTES: usize = 32 * 1024;

/// Per-session ring capacity. Output beyond this is dropped oldest-first and
/// counted, so an infinitely chatty child costs bounded memory by construction.
/// Matches `DEFAULT_MAX_PENDING_BYTES` in the shipped TypeScript PTY runtime so
/// the two implementations are comparable under the same pressure.
pub const MAX_SESSION_BUFFER_BYTES: usize = 256 * 1024;

/// Concurrent live sessions per host. An unbounded registry is an unbounded
/// number of shells; refusing the 9th is cheaper than leaking it.
pub const MAX_LIVE_SESSIONS: usize = 8;

/// The capability name this host grants once the handshake succeeds. The host
/// advertises exactly this and nothing else — ungranted is denied.
pub const CAPABILITY_PTY_SESSION: &str = "pty.session.v1";
/// The correlated `opened` reply precedes output and exit for that session.
pub const CAPABILITY_PTY_STARTUP_ORDERING: &str = "pty.startup-ordering.v1";

/// Whether this input sends a line to the terminal. The next command, also one
/// inside a nested or remote shell, starts with such a line.
pub fn sends_a_line(bytes: &[u8]) -> bool {
    bytes.iter().any(|byte| matches!(byte, b'\r' | b'\n'))
}

/// Messages the client (TypeScript product plane) sends to the host.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    /// MUST be the first frame on the wire. Anything else first is a fatal.
    Hello {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        client: String,
    },
    /// Spawn a real ConPTY session. `cols`/`rows` are the initial viewport.
    Open {
        id: u64,
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        cwd: Option<String>,
        cols: u16,
        rows: u16,
        /// EXACTLY the environment the child receives, as `(NAME, VALUE)` pairs.
        ///
        /// Added additively in protocol v1 (`#[serde(default)]`, so an older
        /// client's `open` still parses). The default is the EMPTY list, and the
        /// empty list means an EMPTY child environment — NEVER "inherit the
        /// host's". Inheriting is the exact leak the TypeScript plane already
        /// closed (`pty-ipc.cjs` builds an allow-list precisely so an
        /// interactive shell cannot read `ANTHROPIC_API_KEY` out of Codevalanche's
        /// own process), and a Rust-backed session must not reopen it by
        /// passing `lpEnvironment = NULL`.
        #[serde(default)]
        env: Vec<(String, String)>,
    },
    /// Deliver keystrokes. Base64 because PTY input is bytes, not text.
    Write {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    Resize {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
        cols: u16,
        rows: u16,
    },
    /// Deliver Ctrl+C to the foreground console operation while retaining the
    /// shell. This is deliberately distinct from `Write`: callers need an
    /// acknowledgement or typed refusal for a control operation, not an
    /// unobservable byte accepted into an input queue.
    Interrupt {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    /// ESCALATION for an `Interrupt` the foreground command ignored: kill the
    /// running command's whole process tree and KEEP the shell.
    ///
    /// Bound to the command that `Interrupt` reached. If that command ended, if
    /// a line was sent since, or if the host cannot tell, nothing is killed:
    /// the frame acts as an `Interrupt` and `terminated` is zero.
    ///
    /// Deliberately not `Close`. A user who wants the command dead has not
    /// asked for the terminal to disappear with it, and a Stop control that
    /// takes the shell down is a control people learn not to press.
    Terminate {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    /// End the session and its entire process tree.
    Close {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    /// Lifecycle/bounding counters for a session — the evidence surface.
    Stats {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    Ping {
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
        capabilities: Vec<String>,
        pid: u32,
    },
    Opened {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
        /// PID of the spawned shell. Reported so a client (or a test) can make
        /// containment claims about a named process rather than about a guess.
        pid: u32,
    },
    /// Incremental PTY output. `seq` is monotonic per session so a client can
    /// detect gaps; `droppedBefore` states how many bytes the ring evicted
    /// before this chunk — loss is REPORTED, never silent.
    Output {
        #[serde(rename = "sessionId")]
        session_id: String,
        seq: u64,
        #[serde(rename = "dataBase64")]
        data_base64: String,
        #[serde(rename = "droppedBefore")]
        dropped_before: u64,
    },
    Exited {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "exitCode")]
        exit_code: Option<u32>,
    },
    Closed {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    /// Answer to `Terminate`. `terminated` is the COUNT of foreground processes
    /// actually killed, and zero is a real answer — "the interrupted command is
    /// no longer the one running" — not a failure. A plain `Ack` would have made those two indistinguishable,
    /// which is the one thing an escalation's caller needs to tell apart.
    Terminated {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
        terminated: u32,
    },
    Ack {
        id: u64,
    },
    Pong {
        id: u64,
    },
    StatsReport {
        id: u64,
        #[serde(rename = "sessionId")]
        session_id: String,
        alive: bool,
        #[serde(rename = "totalBytesFromChild")]
        total_bytes_from_child: u64,
        #[serde(rename = "deliveredBytes")]
        delivered_bytes: u64,
        #[serde(rename = "droppedBytes")]
        dropped_bytes: u64,
        /// Bytes accepted from the child that are neither delivered nor dropped
        /// yet. Reported so the accounting closes exactly:
        /// `delivered + dropped + buffered == totalBytesFromChild`.
        /// Without it a reader cannot tell a bounded backlog from lost bytes.
        #[serde(rename = "bufferedBytes")]
        buffered_bytes: u64,
        #[serde(rename = "peakBufferedBytes")]
        peak_buffered_bytes: u64,
        #[serde(rename = "bufferCapacityBytes")]
        buffer_capacity_bytes: u64,
    },
    /// Per-message refusal: the message was denied, the session survives.
    Error {
        code: ErrorCode,
        id: Option<u64>,
        #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
    /// Session-terminal refusal: the host exits non-zero right after emitting it.
    Fatal {
        code: FatalCode,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    UnknownMessageType,
    MalformedFrame,
    /// No session with that id was ever open, or it has already been closed.
    UnknownSession,
    /// The session exists but its child has exited — refuse before touching it.
    SessionNotAlive,
    /// cols/rows outside the sane console range.
    InvalidDimensions,
    /// The payload was not strict base64.
    PayloadNotBase64,
    /// ConPTY or CreateProcess refused; no session was registered.
    SpawnFailed,
    /// `MAX_LIVE_SESSIONS` already open.
    SessionLimitReached,
    /// The write reached a handle the OS refused (racing child exit).
    WriteFailed,
    /// Ctrl+C could not be delivered to the foreground console operation.
    InterruptFailed,
    /// The session job's membership could not be read, so the escalation does
    /// not know what it would have killed. Refused rather than reported as a
    /// termination of zero processes.
    TerminateFailed,
    /// An `open` carried an environment entry that cannot be represented in a
    /// `CreateProcessW` environment block (empty name, `=` in a name, or an
    /// embedded NUL). Refused BEFORE any spawn: silently dropping or mangling
    /// an entry would hand the child an environment nobody declared.
    InvalidEnvironment,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FatalCode {
    ProtocolVersionUnsupported,
    HandshakeRequired,
    FrameTooLarge,
    /// The host was built for a platform without ConPTY.
    PlatformUnsupported,
    /// Kernel-level containment could not be established at startup. The host
    /// refuses to run at all rather than serve PTYs it cannot guarantee to
    /// collect — fail closed, before any child exists.
    ContainmentUnavailable,
}

/// Console dimensions the host will accept. Zero is not a viewport, and a
/// ConPTY COORD is a signed 16-bit pair — anything past that would be silently
/// truncated by the OS, so it is refused here instead.
pub const MIN_COLS: u16 = 1;
pub const MIN_ROWS: u16 = 1;
pub const MAX_COLS: u16 = 1000;
pub const MAX_ROWS: u16 = 1000;

/// Single source of truth for dimension validation, shared by `Open` and
/// `Resize` so the two can never drift apart.
pub fn dimensions_are_valid(cols: u16, rows: u16) -> bool {
    (MIN_COLS..=MAX_COLS).contains(&cols) && (MIN_ROWS..=MAX_ROWS).contains(&rows)
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "fixed JSON fixtures must parse and protocol values must serialize; failure is a test assertion"
)]
mod tests {
    use super::*;

    #[test]
    fn hello_round_trips_with_camel_case_version_field() {
        let json = r#"{"type":"hello","protocolVersion":3,"client":"codevalanche-desktop"}"#;
        let msg: ClientMessage = serde_json::from_str(json).unwrap();
        match msg {
            ClientMessage::Hello {
                protocol_version,
                ref client,
            } => {
                assert_eq!(protocol_version, PTY_PROTOCOL_VERSION);
                assert_eq!(client, "codevalanche-desktop");
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn unknown_type_fails_to_parse_rather_than_defaulting() {
        let json = r#"{"type":"exec_shell","id":1}"#;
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

    #[test]
    fn output_chunk_plus_envelope_can_never_exceed_a_legal_frame() {
        // The bound must hold by arithmetic, not by hope: a full chunk of
        // worst-case bytes, base64-expanded, with the largest plausible
        // envelope, still has to fit inside MAX_FRAME_BYTES.
        let worst_case_payload = base64::encoded_len(MAX_OUTPUT_CHUNK_BYTES);
        let envelope = serde_json::to_string(&HostMessage::Output {
            session_id: "s".repeat(64),
            seq: u64::MAX,
            data_base64: String::new(),
            dropped_before: u64::MAX,
        })
        .unwrap()
        .len();
        assert!(
            worst_case_payload + envelope + 1 < MAX_FRAME_BYTES,
            "payload {worst_case_payload} + envelope {envelope} must fit in {MAX_FRAME_BYTES}"
        );
    }

    #[test]
    fn dimension_validation_refuses_zero_and_absurd_values() {
        assert!(dimensions_are_valid(80, 24));
        assert!(dimensions_are_valid(MIN_COLS, MIN_ROWS));
        assert!(dimensions_are_valid(MAX_COLS, MAX_ROWS));
        assert!(
            !dimensions_are_valid(0, 24),
            "zero columns is not a viewport"
        );
        assert!(!dimensions_are_valid(80, 0), "zero rows is not a viewport");
        assert!(!dimensions_are_valid(MAX_COLS + 1, 24));
        assert!(!dimensions_are_valid(80, MAX_ROWS + 1));
    }

    #[test]
    fn an_open_without_an_env_field_parses_to_the_empty_environment() {
        // Additive compatibility: an older client's `open` (no `env` key) must
        // still parse — and must resolve to the EMPTY environment, never to
        // "inherit", because absent-means-inherit is the leak this field closes.
        let json = r#"{"type":"open","id":1,"command":"cmd.exe","cols":80,"rows":25}"#;
        let msg: ClientMessage = serde_json::from_str(json).unwrap();
        match msg {
            ClientMessage::Open { env, .. } => assert!(env.is_empty()),
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn an_open_with_env_pairs_round_trips_them_exactly() {
        let json = r#"{"type":"open","id":1,"command":"cmd.exe","cols":80,"rows":25,
                       "env":[["PATH","C:\\bin"],["CODEVALANCHE_PTY_TEST","value"]]}"#;
        let msg: ClientMessage = serde_json::from_str(json).unwrap();
        match msg {
            ClientMessage::Open { env, .. } => {
                assert_eq!(
                    env,
                    vec![
                        ("PATH".to_string(), "C:\\bin".to_string()),
                        ("CODEVALANCHE_PTY_TEST".to_string(), "value".to_string()),
                    ]
                );
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn the_invalid_environment_refusal_serializes_snake_case() {
        let out = serde_json::to_string(&HostMessage::Error {
            code: ErrorCode::InvalidEnvironment,
            id: Some(1),
            session_id: None,
        })
        .unwrap();
        assert!(out.contains("invalid_environment"), "{out}");
    }

    #[test]
    fn error_frames_omit_session_id_when_there_is_none() {
        let out = serde_json::to_string(&HostMessage::Error {
            code: ErrorCode::MalformedFrame,
            id: None,
            session_id: None,
        })
        .unwrap();
        assert!(!out.contains("sessionId"), "{out}");
    }
}

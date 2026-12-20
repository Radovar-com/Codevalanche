//! The session engine: frame decoding, handshake negotiation, capability
//! authorization and message dispatch — all of it pure over a `BufRead`/`Write`
//! pair so that every refusal is reachable from an in-process test.
//!
//! Why this module exists at all: the beachhead host implemented these rules inline
//! in `main()` and enforced them with `std::process::exit`. That is untestable by
//! construction — no unit test can observe a refusal that terminates the process —
//! so the invariants could only be probed by spawning the real binary, and a
//! spawned-binary test cannot distinguish "refused" from "hung". Moving the engine
//! here is what lets the fuzz corpus and the version-negotiation tests exist.
//!
//! The wire bytes and the process exit codes are unchanged by that move.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, Write};
use std::time::Instant;

use crate::{
    ClientMessage, ErrorCode, FatalCode, HealthStatus, HostMessage, MAX_FRAME_BYTES,
    PROTOCOL_VERSION,
};

// ---------------------------------------------------------------------------
// Frame decoding
// ---------------------------------------------------------------------------

/// The outcome of pulling one NDJSON frame off the wire.
#[derive(Debug, PartialEq, Eq)]
pub enum FrameRead {
    Frame(String),
    /// Clean end of stream. The client is gone; the host must not outlive it.
    Eof,
    /// The frame's bytes are not valid UTF-8. NDJSON is UTF-8 by contract, and a
    /// lossy repair would silently mutate client data before it is authorized —
    /// so this is a refusal, never a substitution.
    NotUtf8,
    /// Session-terminal: the frame blew the byte budget.
    Fatal(FatalCode),
}

/// Read one bounded frame.
///
/// The byte budget is enforced DURING the read: the host never buffers an
/// unbounded line and then checks. Peak allocation for one frame is therefore
/// bounded by `MAX_FRAME_BYTES` plus the growth slack of a single `Vec` doubling,
/// regardless of what the client sends.
#[expect(
    clippy::indexing_slicing,
    reason = "take is either the length or one past a newline position within the same available buffer"
)]
pub fn read_frame<R: BufRead>(input: &mut R) -> FrameRead {
    let mut frame: Vec<u8> = Vec::new();
    loop {
        let available = match input.fill_buf() {
            Ok(buf) => buf,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return FrameRead::Eof,
        };
        if available.is_empty() {
            // EOF: a partial trailing frame is discarded, never half-parsed.
            return FrameRead::Eof;
        }
        let newline_at = available.iter().position(|byte| *byte == b'\n');
        let take = newline_at.map(|i| i + 1).unwrap_or(available.len());
        if frame.len() + take > MAX_FRAME_BYTES {
            return FrameRead::Fatal(FatalCode::FrameTooLarge);
        }
        frame.extend_from_slice(&available[..take]);
        input.consume(take);
        if newline_at.is_some() {
            return match String::from_utf8(frame) {
                Ok(text) => FrameRead::Frame(text.trim_end().to_string()),
                Err(_) => FrameRead::NotUtf8,
            };
        }
    }
}

// ---------------------------------------------------------------------------
// Capabilities — deny by default
// ---------------------------------------------------------------------------

/// A capability the host may be granted, addressed by explicit name.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Capability(String);

impl Capability {
    pub fn new(name: impl Into<String>) -> Self {
        Self(name.into())
    }
    pub fn name(&self) -> &str {
        &self.0
    }
}

/// The set of capabilities actually granted to this host instance.
///
/// There is no "all" constructor and no wildcard on purpose: a capability is
/// present because someone named it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CapabilitySet {
    granted: BTreeSet<Capability>,
}

impl CapabilitySet {
    /// The starting posture of every host: nothing is granted.
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn granting<I: IntoIterator<Item = Capability>>(names: I) -> Self {
        Self {
            granted: names.into_iter().collect(),
        }
    }

    pub fn grants(&self, capability: &Capability) -> bool {
        self.granted.contains(capability)
    }

    /// Wire form for the handshake ack.
    pub fn names(&self) -> Vec<String> {
        self.granted.iter().map(|c| c.0.clone()).collect()
    }

    pub fn is_empty(&self) -> bool {
        self.granted.is_empty()
    }
}

/// Which message is which, for capability purposes.
///
/// Deliberately a separate enum from [`ClientMessage`]: it is the key of the
/// capability policy, and it exists so that adding a wire message without deciding
/// its capability is a COMPILE error rather than a silent grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum MessageKind {
    Hello,
    Ping,
    Health,
    Shutdown,
}

impl MessageKind {
    /// Every kind on the wire. Adding a variant without listing it here is caught by
    /// `every_kind_is_listed_and_its_wire_name_matches_serde`.
    pub const ALL: [MessageKind; 4] = [
        MessageKind::Hello,
        MessageKind::Ping,
        MessageKind::Health,
        MessageKind::Shutdown,
    ];

    /// The `type` string this kind travels as.
    pub fn wire_name(self) -> &'static str {
        match self {
            MessageKind::Hello => "hello",
            MessageKind::Ping => "ping",
            MessageKind::Health => "health",
            MessageKind::Shutdown => "shutdown",
        }
    }

    pub fn from_wire_name(name: &str) -> Option<Self> {
        MessageKind::ALL
            .into_iter()
            .find(|kind| kind.wire_name() == name)
    }
}

/// Map a message to its kind.
///
/// LAW: this match is exhaustive and MUST NOT gain a `_ =>` arm. The compiler is
/// the pin — a new `ClientMessage` variant does not build until its author states
/// which capability class it belongs to. A wildcard here would silently place every
/// future satellite message in the "needs nothing" bucket, which is precisely the
/// "ungranted capability is assumed" failure this protocol claims to prevent.
/// `wildcard_arm_would_defeat_the_capability_policy` pins the law in source.
pub fn message_kind(message: &ClientMessage) -> MessageKind {
    match message {
        ClientMessage::Hello { .. } => MessageKind::Hello,
        ClientMessage::Ping { .. } => MessageKind::Ping,
        ClientMessage::Health { .. } => MessageKind::Health,
        ClientMessage::Shutdown { .. } => MessageKind::Shutdown,
    }
}

fn message_id(message: &ClientMessage) -> Option<u64> {
    match message {
        ClientMessage::Hello { .. } => None,
        ClientMessage::Ping { id }
        | ClientMessage::Health { id }
        | ClientMessage::Shutdown { id } => Some(*id),
    }
}

/// Which capability each message kind demands. An entry with no matching grant is
/// a refusal; a kind absent from the map demands nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CapabilityPolicy {
    required: BTreeMap<MessageKind, Capability>,
}

impl CapabilityPolicy {
    /// Protocol v1's control plane: handshake, liveness and shutdown are the
    /// transport itself and demand no grant. Every satellite responsibility added
    /// later declares its own requirement here.
    pub fn v1() -> Self {
        Self::default()
    }

    pub fn requiring(mut self, kind: MessageKind, capability: Capability) -> Self {
        self.required.insert(kind, capability);
        self
    }

    pub fn required_for(&self, kind: MessageKind) -> Option<&Capability> {
        self.required.get(&kind)
    }
}

/// The single door. Every message passes here BEFORE it is acted on.
///
/// Fail-closed: a required capability that is not in the granted set is denied.
pub fn authorize(
    policy: &CapabilityPolicy,
    granted: &CapabilitySet,
    kind: MessageKind,
) -> Result<(), ErrorCode> {
    match policy.required_for(kind) {
        None => Ok(()),
        Some(capability) if granted.grants(capability) => Ok(()),
        Some(_) => Err(ErrorCode::CapabilityNotGranted),
    }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/// Everything the engine needs to know about the host it is serving.
#[derive(Debug, Clone)]
pub struct HostConfig {
    /// The version THIS host speaks. Injectable so both mismatch directions
    /// (older client / newer host, and the reverse) are provable in-process.
    pub protocol_version: u32,
    pub host_name: String,
    pub host_version: String,
    pub capabilities: CapabilitySet,
    pub policy: CapabilityPolicy,
    pub pid: u32,
}

impl HostConfig {
    /// The Level-1 beachhead posture: current protocol, zero capabilities.
    pub fn beachhead(host_name: impl Into<String>, host_version: impl Into<String>) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            host_name: host_name.into(),
            host_version: host_version.into(),
            capabilities: CapabilitySet::empty(),
            policy: CapabilityPolicy::v1(),
            pid: std::process::id(),
        }
    }
}

/// How a session ended.
#[derive(Debug, PartialEq, Eq)]
pub enum SessionOutcome {
    /// The client asked to shut down and was acked.
    CleanShutdown,
    /// stdin reached EOF. The client is gone, so the host goes too.
    ClientDisconnected,
    /// A session-terminal protocol refusal; the Fatal frame was emitted first.
    Fatal(FatalCode),
    /// The host could not write to its client. It has no reason to live.
    TransportFailed,
}

impl SessionOutcome {
    /// 0 = the session ended for a legitimate reason; 2 = terminal refusal.
    pub fn exit_code(&self) -> i32 {
        match self {
            SessionOutcome::CleanShutdown | SessionOutcome::ClientDisconnected => 0,
            SessionOutcome::Fatal(_) | SessionOutcome::TransportFailed => 2,
        }
    }
}

fn emit<W: Write>(out: &mut W, message: &HostMessage) -> bool {
    let Ok(line) = serde_json::to_string(message) else {
        // Unreachable for these types, but a host must not panic on its own output.
        return false;
    };
    writeln!(out, "{line}").and_then(|_| out.flush()).is_ok()
}

macro_rules! emit_or_bail {
    ($out:expr, $message:expr) => {
        if !emit($out, $message) {
            return SessionOutcome::TransportFailed;
        }
    };
}

fn fatal<W: Write>(out: &mut W, code: FatalCode) -> SessionOutcome {
    if !emit(out, &HostMessage::Fatal { code }) {
        return SessionOutcome::TransportFailed;
    }
    SessionOutcome::Fatal(code)
}

/// Classify a frame that failed to deserialize into a `ClientMessage`.
///
/// The distinction is load-bearing for whoever is building on this protocol: a
/// refusal that names the wrong cause sends the author hunting the wrong bug.
///   - a `type` this host does not implement  => `unknown_message_type`
///   - a `type` it DOES implement, with a payload that will not validate (missing
///     field, wrong value type, duplicate key) => `malformed_frame`
///   - no usable `type` at all, or not JSON    => `malformed_frame`
///
/// Note what is NOT here: no path recovers a message from a frame that failed to
/// validate. Classification only names the refusal; it never softens it.
fn refusal_for_unparsed(frame: &str) -> (ErrorCode, Option<u64>) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(frame) else {
        return (ErrorCode::MalformedFrame, None);
    };
    let id = value.get("id").and_then(|id| id.as_u64());
    let code = match value.get("type").and_then(|kind| kind.as_str()) {
        Some(name) if MessageKind::from_wire_name(name).is_some() => ErrorCode::MalformedFrame,
        Some(_) => ErrorCode::UnknownMessageType,
        None => ErrorCode::MalformedFrame,
    };
    (code, id)
}

/// Run one session to completion.
///
/// Handshake first: the FIRST frame must be a version-matched `hello`. Anything
/// else — wrong type, unparseable, non-UTF-8, oversized — is a typed fatal. This
/// host never guesses what it is talking to.
pub fn serve<R: BufRead, W: Write>(
    input: &mut R,
    out: &mut W,
    config: &HostConfig,
) -> SessionOutcome {
    let started = Instant::now();

    let first = match read_frame(input) {
        FrameRead::Frame(frame) => frame,
        FrameRead::Eof => return SessionOutcome::ClientDisconnected,
        FrameRead::Fatal(code) => return fatal(out, code),
        // Undecodable bytes are not a handshake, and we will not guess.
        FrameRead::NotUtf8 => return fatal(out, FatalCode::HandshakeRequired),
    };

    match serde_json::from_str::<ClientMessage>(&first) {
        Ok(ClientMessage::Hello {
            protocol_version,
            client: _,
        }) => {
            // Fail-closed in BOTH directions: this is `!=`, never `<` or `>=`.
            // An older client against a newer host and a newer client against an
            // older host both land here and both refuse.
            if protocol_version != config.protocol_version {
                return fatal(out, FatalCode::ProtocolVersionUnsupported);
            }
            emit_or_bail!(
                out,
                &HostMessage::HelloAck {
                    protocol_version: config.protocol_version,
                    host: config.host_name.clone(),
                    host_version: config.host_version.clone(),
                    capabilities: config.capabilities.names(),
                    pid: config.pid,
                }
            );
        }
        _ => return fatal(out, FatalCode::HandshakeRequired),
    }

    loop {
        let frame = match read_frame(input) {
            FrameRead::Frame(frame) => frame,
            FrameRead::Eof => return SessionOutcome::ClientDisconnected,
            FrameRead::Fatal(code) => return fatal(out, code),
            FrameRead::NotUtf8 => {
                emit_or_bail!(
                    out,
                    &HostMessage::Error {
                        code: ErrorCode::MalformedFrame,
                        id: None,
                    }
                );
                continue;
            }
        };
        if frame.is_empty() {
            continue;
        }

        let message = match serde_json::from_str::<ClientMessage>(&frame) {
            Ok(message) => message,
            Err(_) => {
                let (code, id) = refusal_for_unparsed(&frame);
                emit_or_bail!(out, &HostMessage::Error { code, id });
                continue;
            }
        };

        // THE DOOR. Authorization happens before the side effect, always.
        if let Err(code) = authorize(&config.policy, &config.capabilities, message_kind(&message)) {
            emit_or_bail!(
                out,
                &HostMessage::Error {
                    code,
                    id: message_id(&message),
                }
            );
            continue;
        }

        match message {
            ClientMessage::Ping { id } => emit_or_bail!(out, &HostMessage::Pong { id }),
            ClientMessage::Health { id } => emit_or_bail!(
                out,
                &HostMessage::HealthReport {
                    id,
                    status: HealthStatus::Ready,
                    uptime_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                }
            ),
            ClientMessage::Shutdown { id } => {
                emit_or_bail!(out, &HostMessage::ShutdownAck { id });
                return SessionOutcome::CleanShutdown;
            }
            // A session is negotiated once. A second hello is refused by name, not
            // mislabelled as an unknown type: the client must be able to tell
            // "you sent garbage" from "you tried to re-handshake".
            ClientMessage::Hello { .. } => emit_or_bail!(
                out,
                &HostMessage::Error {
                    code: ErrorCode::HandshakeAlreadyComplete,
                    id: None,
                }
            ),
        }
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "test fixtures assert serialization of expected messages"
)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn run(script: &str, config: &HostConfig) -> (String, SessionOutcome) {
        let mut input = Cursor::new(script.as_bytes().to_vec());
        let mut out: Vec<u8> = Vec::new();
        let outcome = serve(&mut input, &mut out, config);
        (String::from_utf8_lossy(&out).into_owned(), outcome)
    }

    fn beachhead() -> HostConfig {
        HostConfig {
            pid: 4242,
            ..HostConfig::beachhead("codevalanche-native-host", "0.1.0")
        }
    }

    fn hello(version: u32) -> String {
        format!(r#"{{"type":"hello","protocolVersion":{version},"client":"t"}}"#)
    }

    // -- capability gate ---------------------------------------------------

    #[test]
    fn an_ungranted_capability_is_denied_before_the_side_effect() {
        let config = HostConfig {
            policy: CapabilityPolicy::v1()
                .requiring(MessageKind::Health, Capability::new("engine.inspect")),
            ..beachhead()
        };
        let script = format!("{}\n{}\n", hello(1), r#"{"type":"health","id":5}"#);
        let (out, _) = run(&script, &config);
        assert!(out.contains("capability_not_granted"), "{out}");
        assert!(
            !out.contains("health_report"),
            "the side effect must not happen: {out}"
        );
    }

    #[test]
    fn a_granted_capability_lets_the_same_message_through() {
        let config = HostConfig {
            capabilities: CapabilitySet::granting([Capability::new("engine.inspect")]),
            policy: CapabilityPolicy::v1()
                .requiring(MessageKind::Health, Capability::new("engine.inspect")),
            ..beachhead()
        };
        let script = format!("{}\n{}\n", hello(1), r#"{"type":"health","id":5}"#);
        let (out, _) = run(&script, &config);
        assert!(out.contains("health_report"), "{out}");
        assert!(!out.contains("capability_not_granted"), "{out}");
    }

    #[test]
    fn a_grant_for_a_different_name_does_not_open_the_door() {
        let config = HostConfig {
            capabilities: CapabilitySet::granting([Capability::new("engine.launch")]),
            policy: CapabilityPolicy::v1()
                .requiring(MessageKind::Health, Capability::new("engine.inspect")),
            ..beachhead()
        };
        let script = format!("{}\n{}\n", hello(1), r#"{"type":"health","id":5}"#);
        let (out, _) = run(&script, &config);
        assert!(out.contains("capability_not_granted"), "{out}");
    }

    #[test]
    fn the_beachhead_grants_nothing() {
        assert!(CapabilitySet::empty().is_empty());
        let (out, _) = run(&format!("{}\n", hello(1)), &beachhead());
        assert!(out.contains(r#""capabilities":[]"#), "{out}");
    }

    #[test]
    fn a_denied_message_does_not_kill_the_session() {
        let config = HostConfig {
            policy: CapabilityPolicy::v1()
                .requiring(MessageKind::Health, Capability::new("engine.inspect")),
            ..beachhead()
        };
        let script = format!(
            "{}\n{}\n{}\n",
            hello(1),
            r#"{"type":"health","id":5}"#,
            r#"{"type":"ping","id":6}"#
        );
        let (out, outcome) = run(&script, &config);
        assert!(out.contains("capability_not_granted"), "{out}");
        assert!(
            out.contains(r#""type":"pong""#),
            "session must survive: {out}"
        );
        assert_eq!(outcome, SessionOutcome::ClientDisconnected);
    }

    /// Source pin for the law stated on `message_kind`: a wildcard arm there would
    /// silently file every future satellite message under "needs no capability".
    #[test]
    fn wildcard_arm_would_defeat_the_capability_policy() {
        let source = include_str!("session.rs");
        let start = source
            .find("pub fn message_kind")
            .expect("message_kind must exist");
        let body = &source[start..];
        let end = body.find("\n}").expect("function must terminate");
        assert!(
            !body[..end].contains("_ =>"),
            "message_kind must stay exhaustive; a wildcard arm defeats the policy"
        );
    }

    // -- version negotiation, both directions ------------------------------

    #[test]
    fn an_older_client_against_a_newer_host_refuses() {
        let config = HostConfig {
            protocol_version: 2,
            ..beachhead()
        };
        let (out, outcome) = run(&format!("{}\n", hello(1)), &config);
        assert!(out.contains("protocol_version_unsupported"), "{out}");
        assert!(
            !out.contains("hello_ack"),
            "must not proceed on a guess: {out}"
        );
        assert_eq!(
            outcome,
            SessionOutcome::Fatal(FatalCode::ProtocolVersionUnsupported)
        );
        assert_eq!(outcome.exit_code(), 2);
    }

    #[test]
    fn a_newer_client_against_an_older_host_refuses() {
        let config = HostConfig {
            protocol_version: 1,
            ..beachhead()
        };
        let (out, outcome) = run(&format!("{}\n", hello(2)), &config);
        assert!(out.contains("protocol_version_unsupported"), "{out}");
        assert!(
            !out.contains("hello_ack"),
            "must not proceed on a guess: {out}"
        );
        assert_eq!(
            outcome,
            SessionOutcome::Fatal(FatalCode::ProtocolVersionUnsupported)
        );
        assert_eq!(outcome.exit_code(), 2);
    }

    #[test]
    fn version_zero_and_max_are_refused_too() {
        for offered in [0u32, u32::MAX] {
            let (out, outcome) = run(&format!("{}\n", hello(offered)), &beachhead());
            assert!(
                out.contains("protocol_version_unsupported"),
                "{offered}: {out}"
            );
            assert_eq!(outcome.exit_code(), 2);
        }
    }

    // -- handshake ordering ------------------------------------------------

    #[test]
    fn a_frame_before_the_handshake_is_fatal() {
        let (out, outcome) = run("{\"type\":\"ping\",\"id\":1}\n", &beachhead());
        assert!(out.contains("handshake_required"), "{out}");
        assert_eq!(outcome, SessionOutcome::Fatal(FatalCode::HandshakeRequired));
    }

    #[test]
    fn a_second_handshake_is_refused_by_name_and_the_session_survives() {
        let script = format!(
            "{}\n{}\n{}\n",
            hello(1),
            hello(1),
            r#"{"type":"ping","id":9}"#
        );
        let (out, outcome) = run(&script, &beachhead());
        assert!(out.contains("handshake_already_complete"), "{out}");
        assert_eq!(
            out.matches("hello_ack").count(),
            1,
            "the session is negotiated exactly once: {out}"
        );
        assert!(out.contains(r#""type":"pong""#), "{out}");
        assert_eq!(outcome, SessionOutcome::ClientDisconnected);
    }

    // -- transport ---------------------------------------------------------

    #[test]
    fn eof_ends_the_session_rather_than_blocking() {
        let (_, outcome) = run("", &beachhead());
        assert_eq!(outcome, SessionOutcome::ClientDisconnected);
        assert_eq!(outcome.exit_code(), 0);
    }

    #[test]
    fn shutdown_is_acked_and_ends_the_session() {
        let script = format!("{}\n{}\n", hello(1), r#"{"type":"shutdown","id":3}"#);
        let (out, outcome) = run(&script, &beachhead());
        assert!(out.contains("shutdown_ack"), "{out}");
        assert_eq!(outcome, SessionOutcome::CleanShutdown);
        assert_eq!(outcome.exit_code(), 0);
    }

    #[test]
    fn an_oversized_frame_is_fatal_and_never_buffered_whole() {
        let mut script = String::from("{\"type\":\"hello\",\"protocolVersion\":1,\"client\":\"");
        script.push_str(&"x".repeat(MAX_FRAME_BYTES + 64));
        script.push_str("\"}\n");
        let (out, outcome) = run(&script, &beachhead());
        assert!(out.contains("frame_too_large"), "{out}");
        assert_eq!(outcome, SessionOutcome::Fatal(FatalCode::FrameTooLarge));
    }

    #[test]
    fn invalid_utf8_is_refused_rather_than_lossily_repaired() {
        // A `hello` whose client name carries a lone 0xFF byte. Lossy decoding
        // would turn this into a VALID handshake with silently mutated data.
        let mut bytes = br#"{"type":"hello","protocolVersion":1,"client":"a"#.to_vec();
        bytes.push(0xFF);
        bytes.extend_from_slice(br#"b"}"#);
        bytes.push(b'\n');
        let mut input = Cursor::new(bytes);
        let mut out: Vec<u8> = Vec::new();
        let outcome = serve(&mut input, &mut out, &beachhead());
        let text = String::from_utf8_lossy(&out).into_owned();
        assert!(
            !text.contains("hello_ack"),
            "lossy repair let it through: {text}"
        );
        assert!(text.contains("handshake_required"), "{text}");
        assert_eq!(outcome, SessionOutcome::Fatal(FatalCode::HandshakeRequired));
    }

    #[test]
    fn a_write_failure_ends_the_session_instead_of_panicking() {
        struct DeadPipe;
        impl Write for DeadPipe {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "gone"))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "gone"))
            }
        }
        let mut input = Cursor::new(format!("{}\n", hello(1)).into_bytes());
        let outcome = serve(&mut input, &mut DeadPipe, &beachhead());
        assert_eq!(outcome, SessionOutcome::TransportFailed);
        assert_eq!(outcome.exit_code(), 2);
    }

    #[test]
    fn a_partial_trailing_frame_is_discarded_never_half_parsed() {
        let script = format!("{}\n{{\"type\":\"ping\",\"id\":", hello(1));
        let (out, outcome) = run(&script, &beachhead());
        assert!(!out.contains("pong"), "a half frame must not act: {out}");
        assert_eq!(outcome, SessionOutcome::ClientDisconnected);
    }

    // -- refusal classification -------------------------------------------

    fn reply_to(body: &str) -> String {
        let script = format!("{}\n{}\n", hello(1), body);
        let (out, _) = run(&script, &beachhead());
        out.lines().nth(1).unwrap_or("<no reply>").to_string()
    }

    #[test]
    fn every_kind_is_listed_and_its_wire_name_matches_serde() {
        // Pins MessageKind::ALL and wire_name() against what serde actually emits,
        // so a renamed variant cannot drift away from the string on the wire.
        let samples = [
            (
                MessageKind::Hello,
                ClientMessage::Hello {
                    protocol_version: 1,
                    client: "x".to_string(),
                },
            ),
            (MessageKind::Ping, ClientMessage::Ping { id: 1 }),
            (MessageKind::Health, ClientMessage::Health { id: 1 }),
            (MessageKind::Shutdown, ClientMessage::Shutdown { id: 1 }),
        ];
        assert_eq!(samples.len(), MessageKind::ALL.len());
        for (kind, message) in samples {
            assert_eq!(message_kind(&message), kind);
            let encoded = serde_json::to_value(&message).expect("serializes");
            assert_eq!(
                encoded.get("type").and_then(|t| t.as_str()),
                Some(kind.wire_name()),
                "wire name drifted for {kind:?}"
            );
            assert_eq!(MessageKind::from_wire_name(kind.wire_name()), Some(kind));
        }
    }

    #[test]
    fn a_known_type_with_a_bad_payload_is_malformed_not_unknown() {
        // The type IS implemented; only the payload is wrong. Reporting these as
        // "unknown message type" tells a satellite author to go fix the wrong thing.
        for body in [
            r#"{"type":"ping"}"#,                                     // missing id
            r#"{"type":"ping","id":-1}"#,                             // id out of domain
            r#"{"type":"ping","id":"1"}"#,                            // id wrong JSON type
            r#"{"type":"shutdown","id":1.5}"#,                        // id not an integer
            r#"{"type":"hello","protocolVersion":1}"#,                // missing client
            r#"{"type":"hello","protocolVersion":"1","client":"x"}"#, // version wrong type
        ] {
            let reply = reply_to(body);
            assert!(
                reply.contains("malformed_frame"),
                "{body} should be malformed_frame, got {reply}"
            );
        }
    }

    #[test]
    fn a_type_this_host_does_not_implement_is_unknown() {
        for body in [
            r#"{"type":"launch_model","id":7}"#,
            r#"{"type":"","id":1}"#,
            r#"{"type":"PING","id":1}"#, // case matters: this is not `ping`
        ] {
            let reply = reply_to(body);
            assert!(
                reply.contains("unknown_message_type"),
                "{body} should be unknown_message_type, got {reply}"
            );
        }
    }

    #[test]
    fn a_frame_with_no_usable_type_is_malformed() {
        for body in [
            r#"{"id":1}"#,
            r#"{"type":1,"id":1}"#,
            r#"{"type":null,"id":1}"#,
            r#"{"type":["ping"],"id":1}"#,
            "garbage",
            "[1,2,3]",
        ] {
            let reply = reply_to(body);
            assert!(
                reply.contains("malformed_frame"),
                "{body} should be malformed_frame, got {reply}"
            );
        }
    }

    /// Parser-differential guard. JavaScript's `JSON.parse` resolves duplicate keys
    /// LAST-wins, so `{"type":"ping",...,"type":"shutdown"}` reads as a *shutdown* to
    /// the TypeScript plane. serde refuses the frame outright, which is the
    /// fail-closed direction — but it is refused by accident of serde's behaviour,
    /// not by anything this crate wrote, so it is pinned here. If a future
    /// deserializer configuration starts tolerating duplicates, this goes red before
    /// the two planes can be made to disagree about what a frame said.
    #[test]
    fn duplicate_keys_are_refused_rather_than_resolved() {
        for body in [
            r#"{"type":"ping","id":1,"type":"shutdown"}"#,
            r#"{"type":"shutdown","id":1,"type":"ping"}"#,
            r#"{"type":"ping","id":1,"id":2}"#,
            r#"{"type":"hello","protocolVersion":1,"protocolVersion":99,"client":"x"}"#,
        ] {
            let reply = reply_to(body);
            assert!(
                reply.contains(r#""type":"error""#),
                "{body} must be refused, got {reply}"
            );
            for acted in ["pong", "shutdown_ack", "health_report", "hello_ack"] {
                assert!(
                    !reply.contains(acted),
                    "{body} must not be ACTED on ({acted}): {reply}"
                );
            }
        }
    }

    #[test]
    fn deep_nesting_is_refused_without_exhausting_the_stack() {
        // serde_json's recursion limit turns this into an ordinary parse error.
        // If that ever changes, the host would take a stack overflow -- an abort,
        // not a refusal -- so the depth is pinned rather than assumed.
        let body = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
        let reply = reply_to(&body);
        assert!(reply.contains("malformed_frame"), "{reply}");
    }

    #[test]
    fn crlf_framing_is_accepted() {
        let script = format!("{}\r\n{}\r\n", hello(1), r#"{"type":"ping","id":1}"#);
        let (out, _) = run(&script, &beachhead());
        assert!(out.contains(r#""type":"pong""#), "{out}");
    }
}

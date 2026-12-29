//! The kernel session: the loop that turns a client's NDJSON frames into
//! authorized, dispatched, answered requests.
//!
//! ## Why this is not `codevalanche_native_protocol::serve`
//!
//! That engine serves the Level 1 beachhead message set — hello, ping, health,
//! shutdown — and it is graded by a TypeScript contract reader that resolves
//! its shapes by name. Growing it a request vocabulary would make every future
//! kernel request an edit to a file whose job is to stay still. So this module
//! reimplements the loop over the same primitives: `read_frame` for the bounded
//! read, the same fail-closed classification, the same "unknown is denied"
//! posture.
//!
//! ## Ordering that matters
//!
//! For every frame: read bounded → parse → **authorize** → dispatch → answer.
//! Authorization happens before dispatch and outside the handler, in one place.
//! A handler that checks its own capability is a handler that can be added
//! without one.
//!
//! ## The dispatch seam
//!
//! [`Dispatch`] is a trait so the loop can be tested without any kernel behind
//! it. That is not abstraction for its own sake: every refusal in this file —
//! oversize frame, malformed JSON, unknown request, missing capability, handler
//! panic — has to be provable in-process, and a loop welded to real kernels can
//! only be tested by building a workspace on disk first.

use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};

use codevalanche_host_api::{
    required_capability, KernelCapability, HostRequestFrame, RequestId, ResponseEnvelope, WireError,
    HOST_API_VERSION,
};
use codevalanche_host_runtime::{Dispatch, HostRuntime};
use codevalanche_native_protocol::{
    read_frame, BulkFrame, BulkLimits, BulkOutcome, BulkReceiver, FrameRead, BULK_PROTOCOL_VERSION,
    PROTOCOL_VERSION,
};
use serde::Serialize;

/// The capabilities this process was launched with.
#[derive(Debug, Clone, Default)]
pub struct GrantedCapabilities {
    granted: Vec<KernelCapability>,
}

impl GrantedCapabilities {
    /// The starting posture: nothing.
    pub fn empty() -> Self {
        Self::default()
    }

    /// Parses `--capability <name>` pairs.
    ///
    /// An unknown name is an error, not a skipped grant. A launcher that
    /// misspells a capability must fail at startup rather than produce a host
    /// that refuses everything for no visible reason — that failure mode costs
    /// an hour every time it happens.
    pub fn parse(args: &[String]) -> Result<Self, String> {
        let mut granted: Vec<KernelCapability> = Vec::new();
        let mut index = 0;
        while index < args.len() {
            let arg = &args[index];
            if arg == "--capability" {
                let Some(name) = args.get(index + 1) else {
                    return Err("--capability requires a value".to_owned());
                };
                let Some(capability) = KernelCapability::parse(name) else {
                    return Err(format!("unknown capability {name:?}"));
                };
                if !granted.contains(&capability) {
                    granted.push(capability);
                }
                index += 2;
                continue;
            }
            if let Some(name) = arg.strip_prefix("--capability=") {
                let Some(capability) = KernelCapability::parse(name) else {
                    return Err(format!("unknown capability {name:?}"));
                };
                if !granted.contains(&capability) {
                    granted.push(capability);
                }
                index += 1;
                continue;
            }
            return Err(format!("unrecognized argument {arg:?}"));
        }
        granted.sort_unstable();
        Ok(Self { granted })
    }

    pub fn grants(&self, capability: KernelCapability) -> bool {
        self.granted.contains(&capability)
    }

    pub fn names(&self) -> Vec<&'static str> {
        self.granted
            .iter()
            .map(|capability| capability.as_str())
            .collect()
    }

    /// True when this process could change something outside itself. Printed in
    /// the handshake so an operator reading a log can see at a glance whether
    /// this host could have written anything.
    pub fn is_mutating(&self) -> bool {
        self.granted
            .iter()
            .any(|capability| capability.is_mutating())
    }
}

/// How a kernel session ended.
#[derive(Debug, PartialEq, Eq)]
pub enum KernelSessionOutcome {
    /// The client asked to shut down.
    CleanShutdown,
    /// stdin reached EOF. The client is gone, so the host goes too.
    ClientDisconnected,
    /// A session-terminal refusal. The fatal frame was emitted first.
    Fatal(&'static str),
    /// The host could not write to its client.
    TransportFailed,
}

impl KernelSessionOutcome {
    /// 0 when the session ended legitimately, 2 for a terminal refusal.
    pub const fn exit_code(&self) -> i32 {
        match self {
            Self::CleanShutdown | Self::ClientDisconnected => 0,
            Self::Fatal(_) | Self::TransportFailed => 2,
        }
    }
}

/// Identity of this host, sent in the handshake.
#[derive(Debug, Clone)]
pub struct KernelHostConfig {
    pub host_name: String,
    pub host_version: String,
    pub capabilities: GrantedCapabilities,
    pub pid: u32,
}

impl KernelHostConfig {
    pub fn new(host_name: impl Into<String>, host_version: impl Into<String>) -> Self {
        Self {
            host_name: host_name.into(),
            host_version: host_version.into(),
            capabilities: GrantedCapabilities::empty(),
            pid: std::process::id(),
        }
    }

    pub fn with_capabilities(mut self, capabilities: GrantedCapabilities) -> Self {
        self.capabilities = capabilities;
        self
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum HandshakeFrame<'a> {
    HelloAck {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        #[serde(rename = "apiVersion")]
        api_version: u32,
        #[serde(rename = "bulkProtocolVersion")]
        bulk_protocol_version: u32,
        #[serde(rename = "concurrentWorkers")]
        concurrent_workers: usize,
        host: &'a str,
        #[serde(rename = "hostVersion")]
        host_version: &'a str,
        capabilities: Vec<&'static str>,
        /// True when any granted capability permits an effect outside this
        /// process. Surfaced in the handshake so an operator reading a log can
        /// tell at a glance whether this host could have written anything.
        mutating: bool,
        pid: u32,
    },
    Fatal {
        code: &'static str,
    },
}

fn emit<W: Write, T: Serialize>(out: &mut W, value: &T) -> bool {
    let Ok(line) = serde_json::to_string(value) else {
        // Unreachable for these types, but a host must never panic on its own
        // output: a panic here would be a crash the client reads as a hang.
        return false;
    };
    writeln!(out, "{line}").and_then(|()| out.flush()).is_ok()
}

/// Serves one kernel session over `input`/`out`.
///
/// The handshake is mandatory and must be first. A client that opens with
/// anything else is refused rather than tolerated — a session whose version was
/// never agreed is a session where every later disagreement is a mystery.
pub fn serve_kernel<R: BufRead, W: Write + Send, D: Dispatch>(
    input: &mut R,
    out: &mut W,
    config: &KernelHostConfig,
    dispatch: D,
) -> KernelSessionOutcome {
    // --- handshake ---------------------------------------------------------
    let frame = match read_frame(input) {
        FrameRead::Frame(frame) => frame,
        FrameRead::Eof => return KernelSessionOutcome::ClientDisconnected,
        FrameRead::NotUtf8 => return fatal(out, "not_utf8"),
        FrameRead::Fatal(_) => return fatal(out, "frame_too_large"),
    };
    let Ok(hello) = serde_json::from_str::<serde_json::Value>(&frame) else {
        return fatal(out, "malformed_frame");
    };
    if hello.get("type").and_then(serde_json::Value::as_str) != Some("hello") {
        return fatal(out, "handshake_required");
    }
    if hello
        .get("protocolVersion")
        .and_then(serde_json::Value::as_u64)
        != Some(u64::from(PROTOCOL_VERSION))
    {
        return fatal(out, "protocol_version_mismatch");
    }
    // An absent apiVersion is treated as a mismatch rather than defaulting to
    // this host's version: a client that does not state what it speaks has not
    // agreed to anything.
    if hello.get("apiVersion").and_then(serde_json::Value::as_u64)
        != Some(u64::from(HOST_API_VERSION))
    {
        return fatal(out, "api_version_mismatch");
    }
    if hello
        .get("bulkProtocolVersion")
        .and_then(serde_json::Value::as_u64)
        != Some(u64::from(BULK_PROTOCOL_VERSION))
    {
        return fatal(out, "bulk_protocol_version_mismatch");
    }
    // Two is the semantic floor: even on a single-core machine the second
    // worker permits an IO-bound request to complete while another is blocked.
    let concurrent_workers = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(2)
        .clamp(2, 8);
    let ack = HandshakeFrame::HelloAck {
        protocol_version: PROTOCOL_VERSION,
        api_version: HOST_API_VERSION,
        bulk_protocol_version: BULK_PROTOCOL_VERSION,
        concurrent_workers,
        host: &config.host_name,
        host_version: &config.host_version,
        capabilities: config.capabilities.names(),
        mutating: config.capabilities.is_mutating(),
        pid: config.pid,
    };
    if !emit(out, &ack) {
        return KernelSessionOutcome::TransportFailed;
    }

    // Responses are serialized through one writer, while dispatch happens on
    // independent workers. This is the seam that makes completion-order replies
    // safe on one NDJSON stream: bytes never interleave, request ids may.
    let queue_capacity = concurrent_workers * 4;
    let (response_tx, response_rx) = mpsc::sync_channel(queue_capacity);
    let runtime = HostRuntime::start(dispatch, concurrent_workers, queue_capacity, response_tx);
    let (outbound_tx, outbound_rx) = mpsc::sync_channel::<String>(queue_capacity * 2);
    let writer_failed = Arc::new(AtomicBool::new(false));
    let failed_for_writer = Arc::clone(&writer_failed);

    std::thread::scope(|scope| {
        let writer = scope.spawn(move || {
            for line in outbound_rx {
                if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
                    failed_for_writer.store(true, Ordering::Release);
                    break;
                }
                let release = crate::memory_return::is_rare_large_response(&line);
                drop(line);
                if release {
                    crate::memory_return::release_freed_memory();
                }
            }
        });
        let response_out = outbound_tx.clone();
        let relay = scope.spawn(move || {
            for response in response_rx {
                let Ok(line) = crate::http_response_frame::serialize(&response) else {
                    continue;
                };
                // Free the response before the writer sees its line, so the
                // writer's memory release after a large notices line finds it.
                drop(response);
                if response_out.send(line).is_err() {
                    break;
                }
            }
        });

        let outcome = request_loop(input, config, &runtime, &outbound_tx);
        let workers_ok = runtime.finish();
        let _ = relay.join();
        drop(outbound_tx);
        let writer_ok = writer.join().is_ok();
        if !workers_ok || !writer_ok || writer_failed.load(Ordering::Acquire) {
            KernelSessionOutcome::TransportFailed
        } else {
            outcome
        }
    })
}

fn queue<T: Serialize>(out: &mpsc::SyncSender<String>, value: &T) -> bool {
    serde_json::to_string(value)
        .ok()
        .is_some_and(|line| out.send(line).is_ok())
}

fn request_loop<R: BufRead, D: Dispatch>(
    input: &mut R,
    config: &KernelHostConfig,
    runtime: &HostRuntime<D>,
    out: &mpsc::SyncSender<String>,
) -> KernelSessionOutcome {
    let mut bulk = BulkReceiver::new(BulkLimits::DEFAULT);
    loop {
        let frame = match read_frame(input) {
            FrameRead::Frame(frame) => frame,
            FrameRead::Eof => return KernelSessionOutcome::ClientDisconnected,
            FrameRead::NotUtf8 => return queued_fatal(out, "not_utf8"),
            FrameRead::Fatal(_) => return queued_fatal(out, "frame_too_large"),
        };
        if frame.trim().is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&frame) else {
            return queued_fatal(out, "malformed_frame");
        };

        let label = value.get("type").and_then(serde_json::Value::as_str);
        if matches!(
            label,
            Some("bulk_begin" | "bulk_chunk" | "bulk_end" | "bulk_abort")
        ) {
            let bulk_frame: BulkFrame = match serde_json::from_value(value) {
                Ok(frame) => frame,
                Err(_) => return queued_fatal(out, "malformed_bulk_frame"),
            };
            let outcome = bulk.accept(bulk_frame);
            if !queue(out, outcome.ack()) {
                return KernelSessionOutcome::TransportFailed;
            }
            match outcome {
                BulkOutcome::Completed {
                    transfer,
                    kind,
                    bytes,
                    ..
                } => {
                    if kind != "kernel-request" {
                        return queued_fatal(out, "unknown_bulk_kind");
                    }
                    let value: serde_json::Value = match serde_json::from_slice(&bytes) {
                        Ok(value) => value,
                        Err(_) => return queued_fatal(out, "malformed_bulk_payload"),
                    };
                    let expected = value
                        .get("id")
                        .and_then(serde_json::Value::as_u64)
                        .map(|id| format!("request-{id}"));
                    if expected.as_deref() != Some(transfer.as_str()) {
                        return queued_fatal(out, "bulk_request_id_mismatch");
                    }
                    if let Err(outcome) = admit_request(value, config, runtime, out) {
                        return outcome;
                    }
                }
                BulkOutcome::Fatal { .. } => {
                    return KernelSessionOutcome::Fatal("bulk_protocol_violation")
                }
                BulkOutcome::Ack(_) => {}
            }
            continue;
        }

        let id = value
            .get("id")
            .and_then(serde_json::Value::as_u64)
            .map(RequestId);

        if value.get("type").and_then(serde_json::Value::as_str) == Some("shutdown") {
            return KernelSessionOutcome::CleanShutdown;
        }

        if id.is_none() {
            return queued_fatal(out, "missing_request_id");
        }
        if let Err(outcome) = admit_request(value, config, runtime, out) {
            return outcome;
        }
    }
}

fn admit_request<D: Dispatch>(
    value: serde_json::Value,
    config: &KernelHostConfig,
    runtime: &HostRuntime<D>,
    out: &mpsc::SyncSender<String>,
) -> Result<(), KernelSessionOutcome> {
    let Some(id) = value
        .get("id")
        .and_then(serde_json::Value::as_u64)
        .map(RequestId)
    else {
        return Err(queued_fatal(out, "missing_request_id"));
    };

    let envelope: HostRequestFrame = match serde_json::from_value(value.clone()) {
        Ok(envelope) => envelope,
        Err(error) => {
            let label = value
                .get("type")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("<missing type>");
            let refusal = if label == "<missing type>" {
                WireError::malformed_payload("type", "the frame has no request type")
            } else if is_known_label(label) {
                WireError::malformed_payload(label, error.to_string())
            } else {
                WireError::unknown_request(label)
            };
            if !queue(out, &ResponseEnvelope::err(id, refusal)) {
                return Err(KernelSessionOutcome::TransportFailed);
            }
            return Ok(());
        }
    };

    let needed = required_capability(&envelope.request);
    if !config.capabilities.grants(needed) {
        let refusal = WireError::capability_not_granted(needed.as_str(), envelope.request.label());
        if !queue(out, &ResponseEnvelope::err(id, refusal)) {
            return Err(KernelSessionOutcome::TransportFailed);
        }
        return Ok(());
    }

    runtime
        .submit(id, envelope.request)
        .map_err(|_| KernelSessionOutcome::TransportFailed)
}

fn queued_fatal(out: &mpsc::SyncSender<String>, code: &'static str) -> KernelSessionOutcome {
    if !queue(out, &HandshakeFrame::Fatal { code }) {
        return KernelSessionOutcome::TransportFailed;
    }
    KernelSessionOutcome::Fatal(code)
}

/// True when `label` is a request type this build implements.
///
/// Used only to tell a malformed known request from an unknown one, because
/// those send the author hunting different bugs: one is a payload to fix, the
/// other is a host to upgrade.
fn is_known_label(label: &str) -> bool {
    const LABELS: &[&str] = &[
        "textDiff",
        "textFormatPatch",
        "textApplyPatch",
        "textSearch",
        "textApplyEdits",
        "textReplace",
        "desktopFeatureFlagsRead",
        "desktopFeatureFlagsWrite",
        "desktopThirdPartyNoticesRead",
        "desktopArchiveConversations",
        "desktopTerminalShellsRead",
        "desktopBootTimeline",
        "desktopDiskCleanup",
        "desktopDiagnosticPack",
        "studioAppUiStateRead",
        "studioAppUiStateWrite",
        "workspaceRead",
        "workspaceStat",
        "workspacePlan",
        "workspaceEvaluatePolicy",
        "workspaceApply",
        "workspaceRecover",
        "fsWriteAtomic",
        "fsSweepAtomicTemps",
        "fsLockTryAcquire",
        "fsLockHeartbeat",
        "fsLockRelease",
        "indexWalk",
        "indexRefresh",
        "indexGrep",
        "indexConversationSearch",
        "indexSymbols",
    ];
    LABELS.contains(&label)
}

fn fatal<W: Write>(out: &mut W, code: &'static str) -> KernelSessionOutcome {
    if !emit(out, &HandshakeFrame::Fatal { code }) {
        return KernelSessionOutcome::TransportFailed;
    }
    KernelSessionOutcome::Fatal(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_host_api::{HostRequest, HostResponse};
    use std::io::Cursor;
    use std::sync::Mutex;
    use std::time::Duration;

    /// A dispatcher that records what it was asked and answers trivially.
    #[derive(Clone, Default)]
    struct RecordingDispatch {
        seen: Arc<Mutex<Vec<String>>>,
    }

    impl Dispatch for RecordingDispatch {
        fn dispatch(&mut self, id: RequestId, request: HostRequest) -> ResponseEnvelope {
            self.seen
                .lock()
                .expect("seen")
                .push(request.label().to_owned());
            ResponseEnvelope::ok(
                id,
                HostResponse::Patch {
                    diff: String::new(),
                    hunks: 0,
                },
            )
        }
    }

    fn config(capabilities: &[KernelCapability]) -> KernelHostConfig {
        let args: Vec<String> = capabilities
            .iter()
            .flat_map(|capability| vec!["--capability".to_owned(), capability.as_str().to_owned()])
            .collect();
        KernelHostConfig::new("test-host", "0.0.0")
            .with_capabilities(GrantedCapabilities::parse(&args).expect("parse"))
    }

    /// Drives a session over `input`.
    ///
    /// The trailing newline is added when missing: NDJSON frames are
    /// newline-terminated, and a reader that hits EOF mid-frame discards it --
    /// so a test written without the newline would silently exercise the
    /// disconnect path instead of the frame it meant to send.
    fn run(input: &str, capabilities: &[KernelCapability]) -> (KernelSessionOutcome, Vec<String>) {
        let terminated = if input.ends_with('\n') {
            input.to_owned()
        } else {
            format!("{input}\n")
        };
        let mut reader = Cursor::new(terminated.into_bytes());
        let mut out: Vec<u8> = Vec::new();
        let dispatch = RecordingDispatch::default();
        let outcome = serve_kernel(&mut reader, &mut out, &config(capabilities), dispatch);
        let text = String::from_utf8(out).expect("utf8");
        let lines = text.lines().map(str::to_owned).collect();
        (outcome, lines)
    }

    const HELLO: &str = r#"{"type":"hello","protocolVersion":1,"apiVersion":1,"bulkProtocolVersion":2,"client":"t"}"#;

    #[test]
    fn capability_parsing_accepts_both_spellings_and_deduplicates() {
        let args = vec![
            "--capability".to_owned(),
            "text_compute".to_owned(),
            "--capability=workspace_read".to_owned(),
            "--capability".to_owned(),
            "text_compute".to_owned(),
        ];
        let granted = GrantedCapabilities::parse(&args).expect("parse");
        assert_eq!(granted.names(), vec!["text_compute", "workspace_read"]);
        assert!(!granted.is_mutating());
    }

    #[test]
    fn an_unknown_capability_name_fails_startup_rather_than_being_skipped() {
        let args = vec!["--capability".to_owned(), "root".to_owned()];
        let error = GrantedCapabilities::parse(&args).expect_err("must refuse");
        assert!(error.contains("root"), "{error}");
        let dangling = vec!["--capability".to_owned()];
        assert!(GrantedCapabilities::parse(&dangling).is_err());
        let junk = vec!["--yolo".to_owned()];
        assert!(GrantedCapabilities::parse(&junk).is_err());
    }

    #[test]
    fn a_mutating_grant_is_reported_as_such() {
        let args = vec!["--capability".to_owned(), "workspace_write".to_owned()];
        assert!(GrantedCapabilities::parse(&args)
            .expect("parse")
            .is_mutating());
    }

    #[test]
    fn the_handshake_is_acked_with_the_granted_capability_list() {
        let (outcome, lines) = run(HELLO, &[KernelCapability::TextCompute]);
        assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
        assert_eq!(lines.len(), 1);
        let ack: serde_json::Value = serde_json::from_str(&lines[0]).expect("json");
        assert_eq!(ack["type"], "hello_ack");
        assert_eq!(ack["protocolVersion"], 1);
        assert_eq!(ack["apiVersion"], 1);
        assert_eq!(ack["bulkProtocolVersion"], 2);
        assert!(ack["concurrentWorkers"].as_u64().unwrap_or(0) >= 2);
        assert_eq!(ack["capabilities"][0], "text_compute");
        assert_eq!(ack["mutating"], false);
        assert!(ack["pid"].as_u64().unwrap_or(0) >= 1);
    }

    #[test]
    fn anything_before_the_handshake_is_fatal() {
        let input = format!("{}\n", r#"{"id":1,"type":"textDiff","old":"a","new":"b"}"#);
        let (outcome, lines) = run(&input, &[KernelCapability::TextCompute]);
        assert_eq!(outcome, KernelSessionOutcome::Fatal("handshake_required"));
        assert!(lines[0].contains("handshake_required"), "{lines:?}");
    }

    #[test]
    fn a_protocol_or_api_version_mismatch_is_fatal_in_both_directions() {
        let older = r#"{"type":"hello","protocolVersion":0,"apiVersion":1,"client":"t"}"#;
        assert_eq!(
            run(older, &[]).0,
            KernelSessionOutcome::Fatal("protocol_version_mismatch")
        );
        let newer = r#"{"type":"hello","protocolVersion":9,"apiVersion":1,"client":"t"}"#;
        assert_eq!(
            run(newer, &[]).0,
            KernelSessionOutcome::Fatal("protocol_version_mismatch")
        );
        let no_api = r#"{"type":"hello","protocolVersion":1,"client":"t"}"#;
        assert_eq!(
            run(no_api, &[]).0,
            KernelSessionOutcome::Fatal("api_version_mismatch")
        );
        let wrong_api = r#"{"type":"hello","protocolVersion":1,"apiVersion":7,"client":"t"}"#;
        assert_eq!(
            run(wrong_api, &[]).0,
            KernelSessionOutcome::Fatal("api_version_mismatch")
        );
    }

    fn desktop_migration_requests() -> Vec<(serde_json::Value, KernelCapability)> {
        vec![
            (serde_json::json!({ "id": 124, "type": "desktopFeatureFlagsRead", "flagsPath": null, "environmentOverride": null, "remotelyDisabled": false }), KernelCapability::WorkspaceRead),
            (serde_json::json!({ "id": 124, "type": "desktopFeatureFlagsWrite", "flagsPath": "/must/not/be/written", "environmentOverride": null, "remotelyDisabled": false, "body": "{}" }), KernelCapability::WorkspaceWrite),
            (serde_json::json!({ "id": 124, "type": "desktopThirdPartyNoticesRead", "cwd": "/must/not/be/read", "packagedResourcesPath": null }), KernelCapability::WorkspaceRead),
            (serde_json::json!({ "id": 124, "type": "desktopArchiveConversations", "input": {} }), KernelCapability::WorkspaceRead),
        ]
    }

    #[test]
    fn desktop_migration_requests_require_their_effect_grant_before_dispatch() {
        for (frame, required) in desktop_migration_requests() {
            let wrong = if required == KernelCapability::WorkspaceRead { KernelCapability::WorkspaceWrite } else { KernelCapability::WorkspaceRead };
            let (outcome, lines) = run(&format!("{HELLO}\n{frame}\n"), &[wrong]);
            assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
            let reply: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
            assert_eq!(reply["id"], 124);
            assert_eq!(reply["error"]["code"], "capability_not_granted", "{frame}");
            assert!(reply["error"]["detail"].as_str().unwrap().contains(required.as_str()));
        }
    }

    #[test]
    fn desktop_migration_requests_reach_dispatch_with_their_effect_grant() {
        for (frame, required) in desktop_migration_requests() {
            let (outcome, lines) = run(&format!("{HELLO}\n{frame}\n"), &[required]);
            assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
            let reply: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
            assert_eq!(reply["id"], 124);
            assert_eq!(reply["status"], "ok", "{frame}: {reply}");
        }
    }

    #[test]
    fn malformed_desktop_migration_requests_are_known_payload_refusals() {
        for kind in ["desktopFeatureFlagsRead", "desktopFeatureFlagsWrite", "desktopThirdPartyNoticesRead"] {
            let frame = serde_json::json!({ "id": 124, "type": kind });
            let (_, lines) = run(&format!("{HELLO}\n{frame}\n"), &[KernelCapability::WorkspaceRead, KernelCapability::WorkspaceWrite]);
            let reply: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
            assert_eq!(reply["error"]["code"], "malformed_payload", "{kind}");
        }
    }

    #[test]
    fn malformed_studio_app_ui_state_requests_are_known_payload_refusals() {
        for kind in ["studioAppUiStateRead", "studioAppUiStateWrite"] {
            let frame = serde_json::json!({ "id": 20, "type": kind });
            let (_, lines) = run(&format!("{HELLO}\n{frame}\n"), &[KernelCapability::WorkspaceRead, KernelCapability::WorkspaceWrite]);
            let reply: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
            assert_eq!(reply["error"]["code"], "malformed_payload");
        }
    }

    #[test]
    fn studio_app_ui_state_requests_are_denied_under_wrong_effect_grants() {
        for (kind, granted, required) in [
            ("studioAppUiStateRead", KernelCapability::WorkspaceWrite, "workspace_read"),
            ("studioAppUiStateWrite", KernelCapability::WorkspaceRead, "workspace_write"),
        ] {
            let frame = serde_json::json!({
                "id": 19, "type": kind, "tenantRoot": "/must/not/be/read",
                "tenantIdUnits": [116], "userIdUnits": [117], "now": "now", "body": "{}"
            });
            let (outcome, lines) = run(&format!("{HELLO}\n{frame}\n"), &[granted]);
            assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
            let reply: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
            assert_eq!(reply["id"], 19);
            assert_eq!(reply["status"], "err");
            assert_eq!(reply["error"]["code"], "capability_not_granted");
            assert!(reply["error"]["detail"].as_str().unwrap().contains(required));
        }
    }

    #[test]
    fn a_granted_request_reaches_the_dispatcher_and_is_answered() {
        let input = format!(
            "{HELLO}\n{}\n",
            r#"{"id":5,"type":"textDiff","old":"a","new":"b"}"#
        );
        let (outcome, lines) = run(&input, &[KernelCapability::TextCompute]);
        assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
        assert_eq!(lines.len(), 2);
        let reply: serde_json::Value = serde_json::from_str(&lines[1]).expect("json");
        assert_eq!(reply["id"], 5);
        assert_eq!(reply["status"], "ok");
    }

    #[test]
    fn a_bulk_v2_request_larger_than_the_control_frame_is_verified_and_dispatched() {
        let payload = serde_json::to_vec(&serde_json::json!({
            "id": 41,
            "type": "textDiff",
            "old": "a".repeat(codevalanche_native_protocol::MAX_FRAME_BYTES + 100),
            "new": "b"
        }))
        .expect("payload");
        let transfer = codevalanche_native_protocol::TransferId::parse("request-41").expect("id");
        let frames = codevalanche_native_protocol::plan_transfer(
            transfer,
            "kernel-request",
            &payload,
            codevalanche_native_protocol::MAX_CHUNK_PAYLOAD_BYTES,
        );
        let mut input = String::from(HELLO);
        input.push('\n');
        for frame in frames {
            input.push_str(&serde_json::to_string(&frame).expect("frame"));
            input.push('\n');
        }
        let (outcome, lines) = run(&input, &[KernelCapability::TextCompute]);
        assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
        let values: Vec<serde_json::Value> = lines
            .iter()
            .map(|line| serde_json::from_str(line).expect("json"))
            .collect();
        assert!(values.iter().any(|value| value["type"] == "bulk_completed"));
        assert!(values
            .iter()
            .any(|value| value["id"] == 41 && value["status"] == "ok"));
    }

    #[derive(Clone)]
    struct RawStudioDispatch;

    impl Dispatch for RawStudioDispatch {
        fn dispatch(&mut self, id: RequestId, _request: HostRequest) -> ResponseEnvelope {
            ResponseEnvelope::ok(id, HostResponse::StudioAppUiState {
                response: serde_json::json!({ "status": 200, "noStore": true, "rawBody": true,
                    "bodyJson": "{\"ok\":true,\"document\":{\"text\":\"© 🧊\\n\\ud800\"}}" }),
            })
        }
    }

    #[test]
    fn raw_studio_response_is_serialized_without_escaping_its_json_body() {
        let input = format!("{HELLO}\n{{\"id\":124,\"type\":\"textDiff\",\"old\":\"a\",\"new\":\"b\"}}\n");
        let mut reader = Cursor::new(input.into_bytes());
        let mut out = Vec::new();
        assert_eq!(serve_kernel(&mut reader, &mut out, &config(&[KernelCapability::TextCompute]), RawStudioDispatch), KernelSessionOutcome::ClientDisconnected);
        let text = String::from_utf8(out).unwrap();
        // Lone UTF-16 surrogates are valid JavaScript JSON, so compare the
        // exact wire without Serde's narrower Unicode scalar representation.
        let body = "{\"ok\":true,\"document\":{\"text\":\"© 🧊\\n\\ud800\"}}";
        assert_eq!(text.lines().nth(1).unwrap(), format!("{{\"id\":124,\"status\":\"ok\",\"result\":\"studioAppUiStateRaw\",\"bodyBytes\":{},\"body\":{body}}}", body.len()));
    }

    #[derive(Clone)]
    struct OrderedDispatch;

    impl Dispatch for OrderedDispatch {
        fn dispatch(&mut self, id: RequestId, _request: HostRequest) -> ResponseEnvelope {
            if id.0 == 1 {
                std::thread::sleep(Duration::from_millis(100));
            }
            ResponseEnvelope::ok(
                id,
                HostResponse::Patch {
                    diff: String::new(),
                    hunks: 0,
                },
            )
        }
    }

    #[test]
    fn the_real_session_emits_independent_requests_in_completion_order() {
        let input = format!(
            "{HELLO}\n{}\n{}\n",
            r#"{"id":1,"type":"textDiff","old":"a","new":"b"}"#,
            r#"{"id":2,"type":"textDiff","old":"c","new":"d"}"#,
        );
        let mut reader = Cursor::new(input.into_bytes());
        let mut out = Vec::new();
        let outcome = serve_kernel(
            &mut reader,
            &mut out,
            &config(&[KernelCapability::TextCompute]),
            OrderedDispatch,
        );
        assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
        let ids: Vec<u64> = String::from_utf8(out)
            .expect("utf8")
            .lines()
            .skip(1)
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .filter_map(|value| value["id"].as_u64())
            .collect();
        assert_eq!(ids, vec![2, 1]);
    }

    #[test]
    fn an_ungranted_request_is_refused_without_reaching_the_dispatcher() {
        let input = format!(
            "{HELLO}\n{}\n",
            r#"{"id":6,"type":"textDiff","old":"a","new":"b"}"#
        );
        let mut reader = Cursor::new(input.into_bytes());
        let mut out: Vec<u8> = Vec::new();
        let dispatch = RecordingDispatch::default();
        let seen = Arc::clone(&dispatch.seen);
        // Granted workspace_read, which does NOT authorize a text request.
        let outcome = serve_kernel(
            &mut reader,
            &mut out,
            &config(&[KernelCapability::WorkspaceRead]),
            dispatch,
        );
        assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
        assert!(
            seen.lock().expect("seen").is_empty(),
            "the dispatcher must never have seen it"
        );
        let text = String::from_utf8(out).expect("utf8");
        let reply: serde_json::Value =
            serde_json::from_str(text.lines().nth(1).expect("reply")).expect("json");
        assert_eq!(reply["status"], "err");
        assert_eq!(reply["error"]["code"], "capability_not_granted");
        assert_eq!(reply["error"]["callerFixable"], false);
    }

    #[test]
    fn an_unknown_request_type_is_refused_per_message_not_per_session() {
        let input = format!(
            "{HELLO}\n{}\n{}\n",
            r#"{"id":1,"type":"workspaceObliterate","root":"/w"}"#,
            r#"{"id":2,"type":"textDiff","old":"a","new":"b"}"#
        );
        let (outcome, lines) = run(&input, &[KernelCapability::TextCompute]);
        assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
        let first: serde_json::Value = serde_json::from_str(&lines[1]).expect("json");
        assert_eq!(first["error"]["code"], "unknown_request");
        // The session survived: the next request was still served.
        let second: serde_json::Value = serde_json::from_str(&lines[2]).expect("json");
        assert_eq!(second["id"], 2);
        assert_eq!(second["status"], "ok");
    }

    #[test]
    fn a_known_request_with_a_bad_payload_is_malformed_not_unknown() {
        let input = format!("{HELLO}\n{}\n", r#"{"id":3,"type":"textDiff","old":"a"}"#);
        let (_, lines) = run(&input, &[KernelCapability::TextCompute]);
        let reply: serde_json::Value = serde_json::from_str(&lines[1]).expect("json");
        assert_eq!(reply["error"]["code"], "malformed_payload");
        assert_eq!(reply["error"]["callerFixable"], true);
    }

    #[test]
    fn a_malformed_text_apply_edits_request_is_known_and_caller_fixable() {
        let input = format!(
            "{HELLO}\n{}\n",
            r#"{"id":4,"type":"textApplyEdits","subject":"abc","edits":[{"start":0}]}"#
        );
        let (_, lines) = run(&input, &[KernelCapability::TextCompute]);
        let reply: serde_json::Value = serde_json::from_str(&lines[1]).expect("json");
        assert_eq!(reply["error"]["code"], "malformed_payload");
        assert_eq!(reply["error"]["callerFixable"], true);
    }

    #[test]
    fn a_request_without_an_id_is_fatal_because_nobody_can_be_answered() {
        let input = format!(
            "{HELLO}\n{}\n",
            r#"{"type":"textDiff","old":"a","new":"b"}"#
        );
        let (outcome, _) = run(&input, &[KernelCapability::TextCompute]);
        assert_eq!(outcome, KernelSessionOutcome::Fatal("missing_request_id"));
    }

    #[test]
    fn shutdown_ends_the_session_cleanly() {
        let input = format!("{HELLO}\n{}\n", r#"{"id":9,"type":"shutdown"}"#);
        let (outcome, _) = run(&input, &[]);
        assert_eq!(outcome, KernelSessionOutcome::CleanShutdown);
        assert_eq!(outcome.exit_code(), 0);
    }

    #[test]
    fn an_oversize_frame_is_fatal_and_never_buffered_whole() {
        let giant = format!(
            "{HELLO}\n{{\"id\":1,\"type\":\"textDiff\",\"old\":\"{}\"}}\n",
            "a".repeat(codevalanche_native_protocol::MAX_FRAME_BYTES + 10)
        );
        let (outcome, lines) = run(&giant, &[KernelCapability::TextCompute]);
        assert_eq!(outcome, KernelSessionOutcome::Fatal("frame_too_large"));
        assert!(lines
            .last()
            .expect("fatal frame")
            .contains("frame_too_large"));
        assert_eq!(outcome.exit_code(), 2);
    }

    #[test]
    fn blank_lines_between_frames_are_ignored_rather_than_refused() {
        let input = format!(
            "{HELLO}\n\n   \n{}\n",
            r#"{"id":4,"type":"textDiff","old":"a","new":"b"}"#
        );
        let (outcome, lines) = run(&input, &[KernelCapability::TextCompute]);
        assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
        assert_eq!(lines.len(), 2, "{lines:?}");
    }

    #[test]
    fn eof_without_shutdown_ends_the_session_with_exit_zero() {
        let (outcome, _) = run(HELLO, &[]);
        assert_eq!(outcome, KernelSessionOutcome::ClientDisconnected);
        assert_eq!(outcome.exit_code(), 0);
    }
}
